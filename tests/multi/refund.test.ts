import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { refundGift } from "@/lib/multi/refund";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { staffCart } from "@/lib/multi/staff-view";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow } from "@/lib/multi/types";
import { handleStripeEvent } from "@/lib/multi/webhook";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/** Refunding one piñata of a cart that went to Paper Next. */

let db: Db;
let pg: PGlite;
let f: Fakes;
beforeAll(async () => {
  ({ db, pg } = await freshDb());
});
beforeEach(async () => {
  await wipe(pg);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  f = await install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder.pinatagrams.com";
// flat store: 3499 + 1000; Texas tax 289 + 83 → 4871; Oklahoma → 4499
const TOTAL = 4871 + 4499;

/** A paid two-piñata cart, delivered to Paper. */
async function paidCart(opts: { codes?: string[]; total?: number } = {}) {
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    phone: "512-555-0100",
    clientKey: clientKey(),
    expectedTotalCents: opts.total ?? TOTAL,
    discountCodes: opts.codes,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  let cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  await settleCart(db, cart.id);
  cart = (await cartById(db, cart.id))!;
  return { cart, gifts: await giftsOf(db, cart.id) };
}
const who = { actor: "Kelsey", reason: "arrived crushed" };

describe("refunding one piñata", () => {
  it("cancels it at Paper, refunds exactly its total through Stripe, reverses its tax, tells the buyer — and touches nothing else", async () => {
    const { cart, gifts } = await paidCart();
    expect(await refundGift(db, gifts[0].id, who)).toEqual({ ok: true, done: true, message: "Refunded $48.71 for MA-1001-1." });

    expect(f.paper.cancelCalls).toEqual(["MA-1001-1"]);
    expect(f.paper.unit("MA-1001", "MA-1001-1").status).toBe("cancelled");
    expect(f.paper.unit("MA-1001", "MA-1001-2").status).toBe("scheduled");
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.stripe.refunds[0]).toMatchObject({ amount: 4871, metadata: { cart_ref: "MA-1001", gift_ref: "MA-1001-1", by: "Kelsey" } });
    expect(f.stripe.reversals).toEqual([{ id: expect.any(String), original: gifts[0].tax_txn_id, reference: "MA-1001-1-refund" }]);
    // no Shopify anywhere in a refund
    expect(f.shopify.orders).toHaveLength(0);
    expect(f.hub.shopifyCalls).toHaveLength(0);

    const [after, other] = await giftsOf(db, cart.id);
    expect(after).toMatchObject({
      refund_status: "refunded", refund_cents: 4871, refund_by: "Kelsey", refund_reason: "arrived crushed",
      stripe_refund_id: f.stripe.refunds[0].id, refund_error: null, order_status: "canceled",
    });
    expect(other).toMatchObject({ refund_status: "none", order_status: "created" });

    // the buyer hears once (after the receipt)
    expect(f.mail.sent).toHaveLength(2);
    expect(f.mail.sent[1].mail.text).toContain("We've refunded $48.71 for the piñata for Sam Rivera");

    // who did what is on the log
    const log = await db.query<{ actor: string; action: string }>("select actor, action from builder_multi_log where gift_id = $1 order by id", [gifts[0].id]);
    expect(log.rows.filter((l) => l.actor === "Kelsey").map((l) => l.action)).toEqual(["refund_started", "cancelled_at_paper", "refund_money", "refunded"]);
    // and the cart is still "finished" for the sweep and the staff list
    expect((await staffCart(db, cart.id))!.attention).toBe("");
  });

  it("pressing refund again, or twice at once, moves no more money", async () => {
    const { gifts } = await paidCart();
    await Promise.all([refundGift(db, gifts[0].id, who), refundGift(db, gifts[0].id, who)]);
    expect(await refundGift(db, gifts[0].id, who)).toEqual({ ok: true, done: true, message: "This piñata was already refunded." });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.stripe.reversals).toHaveLength(1);
    expect(f.mail.sent).toHaveLength(2);
  });

  it("needs a name and a reason; refuses an unpaid cart", async () => {
    const { gifts } = await paidCart();
    expect(await refundGift(db, gifts[0].id, { actor: " ", reason: "x" })).toMatchObject({ ok: false, code: "actor" });
    expect(await refundGift(db, gifts[0].id, { actor: "K", reason: "" })).toMatchObject({ ok: false, code: "reason" });
    expect(await refundGift(db, "mg_nope", who)).toMatchObject({ ok: false, code: "missing" });
    await db.query("update builder_multi_carts set status = 'awaiting_payment'");
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "not_paid" });
    expect(f.stripe.refunds).toHaveLength(0);
    expect(f.paper.cancelCalls).toHaveLength(0);
  });

  it("Paper has already labelled or shipped it (409): NO money moves and nothing is left half-done; refunding anyway is a deliberate tick", async () => {
    const { cart, gifts } = await paidCart();
    f.paper.ship("MA-1001", "MA-1001-1");
    const r = await refundGift(db, gifts[0].id, who);
    expect(r).toMatchObject({ ok: false, code: "shipped" });
    if (r.ok) throw new Error();
    expect(r.error).toMatch(/already labelled or shipped/);
    expect(f.stripe.refunds).toHaveLength(0);
    // given back untouched: not "refund started", no name or reason left behind
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ refund_status: "none", refund_step: null, refund_by: null, refund_cents: null, order_status: "created" });
    expect((await staffCart(db, cart.id))!.attention).toBe("");

    expect(await refundGift(db, gifts[0].id, { ...who, evenIfShipped: true })).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds.map((x) => x.amount)).toEqual([4871]);
    // still shipped at Paper: a refund doesn't pretend it was cancelled
    expect(f.paper.unit("MA-1001", "MA-1001-1").status).toBe("shipped");
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ refund_status: "refunded", order_status: "created" });
  });

  it("Paper can't be reached: NO money moves; the same button carries on later", async () => {
    const { gifts } = await paidCart();
    f.paper.cancelDown = true;
    const r = await refundGift(db, gifts[0].id, who);
    expect(r).toMatchObject({ ok: false, code: "stopped" });
    expect(f.stripe.refunds).toHaveLength(0);
    let g = (await giftsOf(db, gifts[0].cart_id))[0];
    expect(g).toMatchObject({ refund_status: "started", refund_step: "claimed" });
    expect(g.refund_error).toMatch(/Paper didn't cancel the piñata/);
    expect((await staffCart(db, g.cart_id))!.attention).toMatch(/1 refund not finished/);
    f.paper.cancelDown = false;
    expect(await refundGift(db, gifts[0].id, { actor: "Dana", reason: "second try" })).toMatchObject({ ok: true, done: true });
    g = (await giftsOf(db, gifts[0].cart_id))[0];
    // the first request's name and reason stand
    expect(g).toMatchObject({ refund_status: "refunded", refund_by: "Kelsey", refund_reason: "arrived crushed" });
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("Stripe down before anything: nothing starts (the payment's refunds can't be checked); later it refunds once", async () => {
    const { gifts } = await paidCart();
    const listRefunds = f.stripe.listRefunds.bind(f.stripe);
    f.stripe.listRefunds = async () => {
      throw new Error("Stripe unreachable");
    };
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "stripe_unreachable" });
    expect((await giftsOf(db, gifts[0].cart_id))[0]).toMatchObject({ refund_status: "none" });
    expect(f.paper.unit("MA-1001", "MA-1001-1").status).not.toBe("cancelled");
    f.stripe.listRefunds = listRefunds;
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.paper.cancelCalls).toEqual(["MA-1001-1"]);
  });

  it("Stripe down mid-way: the piñata is cancelled at Paper, the refund waits, and finishing it later refunds once", async () => {
    const { gifts } = await paidCart();
    f.stripe.failRefund = true;
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "stopped" });
    expect((await giftsOf(db, gifts[0].cart_id))[0]).toMatchObject({ refund_status: "started", refund_step: "canceled" });
    expect(f.paper.unit("MA-1001", "MA-1001-1").status).toBe("cancelled");
    f.stripe.failRefund = false;
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.paper.cancelCalls).toEqual(["MA-1001-1"]); // not cancelled twice
  });

  it("Stripe refunded but we never heard (a crash): the retry finds that refund instead of making another", async () => {
    const { cart, gifts } = await paidCart();
    // the refund exists at Stripe, made by an earlier try whose answer was lost — days ago, so no idempotency key helps
    f.stripe.refunds.push({ id: "re_lost", status: "succeeded", amount: 4871, metadata: { gift_ref: "MA-1001-1" }, payment_intent: cart.stripe_payment_intent } as never);
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect((await giftsOf(db, cart.id))[0].stripe_refund_id).toBe("re_lost");
  });

  it("a discounted piñata is refunded what was actually paid for it — never the undiscounted price", async () => {
    f = await install({ discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    // 10% of 6998 = 700 → 350 each; Texas taxes 3149 + 1000 → 260 + 83
    const { cart, gifts } = await paidCart({ codes: ["SAVE10"], total: 3149 + 1000 + 343 + 3149 + 1000 });
    expect(gifts.map((g) => g.total_cents)).toEqual([4492, 4149]);
    await refundGift(db, gifts[0].id, who);
    await refundGift(db, gifts[1].id, who);
    expect(f.stripe.refunds.map((r) => r.amount)).toEqual([4492, 4149]);
    // both refunded = the whole payment, to the cent
    expect(f.stripe.refunds.reduce((s, r) => s + r.amount, 0)).toBe(cart.paid_cents);
  });

  it("refunds made on the staff page don't raise the 'refunded in Stripe directly' flag; a failed one does", async () => {
    const { cart, gifts } = await paidCart();
    await refundGift(db, gifts[0].id, who);
    const evt = (type: string, object: Record<string, unknown>) => ({ id: `evt_${type}_${Math.random()}`, type, created: 0, livemode: false, data: { object } });
    expect(await handleStripeEvent(db, evt("charge.refunded", { payment_intent: cart.stripe_payment_intent, amount_refunded: 4871 }))).toEqual({ status: 200, outcome: "refund matches" });
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
    expect(await handleStripeEvent(db, evt("refund.failed", { id: f.stripe.refunds[0].id, status: "failed" }))).toEqual({ status: 200, outcome: "refund failed" });
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/buyer has NOT been paid back/);
  });

  it("a cart that is being sent to Paper this very minute can't be refunded until that settles", async () => {
    const { gifts } = await paidCart();
    await db.query(`update builder_multi_gifts set order_status = 'creating', order_claimed_at = $2 where id = $1`, [gifts[0].id, new Date().toISOString()]);
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "busy" });
    expect(f.stripe.refunds).toHaveLength(0);
  });
});
