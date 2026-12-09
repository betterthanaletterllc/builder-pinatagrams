import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { refundGift } from "@/lib/multi/refund";
import { recordPayment, settleCart, UNKNOWN_WAIT_MS } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow } from "@/lib/multi/types";
import { handleStripeEvent } from "@/lib/multi/webhook";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * THE SHOPIFY ROUTE — NOT WIRED IN (see shopify-after-payment.test.ts).
 * Refunds on the route the app actually uses are in refund.test.ts.
 */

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

/** A paid two-piñata cart; `settle` false leaves the orders uncreated. */
async function paidCart(settle = true) {
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: TOTAL,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
  }, { fulfillment: "shopify" });
  if (!r.ok) throw new Error(r.error);
  let cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  if (settle) await settleCart(db, cart.id);
  cart = (await cartById(db, cart.id))!;
  return { cart, gifts: await giftsOf(db, cart.id) };
}
const who = { actor: "Kelsey", reason: "arrived crushed" };

describe("(unwired Shopify route) refunding one piñata", () => {
  it("cancels its order, refunds exactly its total through Stripe, records it in Shopify, reverses its tax, tells the buyer", async () => {
    const { cart, gifts } = await paidCart();
    const r = await refundGift(db, gifts[0].id, who);
    expect(r).toEqual({ ok: true, done: true, message: "Refunded $48.71 for MA-1001-1." });

    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.stripe.refunds[0]).toMatchObject({ amount: 4871, metadata: { cart_ref: "MA-1001", gift_ref: "MA-1001-1", by: "Kelsey" } });
    const order = f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!;
    expect(order).toMatchObject({ cancelled: true, refundedCents: 4871 });
    expect(f.stripe.reversals).toEqual([{ id: expect.any(String), original: gifts[0].tax_txn_id, reference: "MA-1001-1-refund" }]);

    const after = (await giftsOf(db, cart.id))[0];
    expect(after).toMatchObject({
      refund_status: "refunded", refund_cents: 4871, refund_by: "Kelsey", refund_reason: "arrived crushed",
      stripe_refund_id: f.stripe.refunds[0].id, refund_error: null,
    });
    // the other piñata is untouched
    const other = f.shopify.orders.find((o) => o.tags.includes("MA-1001-2"))!;
    expect(other).toMatchObject({ cancelled: false, refundedCents: 0 });
    expect((await giftsOf(db, cart.id))[1].refund_status).toBe("none");

    // the buyer hears once (after the receipt)
    expect(f.mail.sent).toHaveLength(2);
    expect(f.mail.sent[1].mail.text).toContain("We've refunded $48.71 for the piñata for Sam Rivera");

    // who did what is on the log
    const log = await db.query<{ actor: string; action: string }>("select actor, action from builder_multi_log where gift_id = $1 order by id", [gifts[0].id]);
    expect(log.rows.filter((l) => l.actor === "Kelsey").map((l) => l.action)).toEqual(["refund_started", "refund_money", "refunded"]);
  });

  it("pressing refund again, or twice at once, moves no more money", async () => {
    const { gifts } = await paidCart();
    await Promise.all([refundGift(db, gifts[0].id, who), refundGift(db, gifts[0].id, who)]);
    expect(await refundGift(db, gifts[0].id, who)).toEqual({ ok: true, done: true, message: "This piñata was already refunded." });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!.refundedCents).toBe(4871);
    expect(f.stripe.reversals).toHaveLength(1);
  });

  it("needs a name and a reason; refuses an unpaid cart", async () => {
    const { gifts } = await paidCart();
    expect(await refundGift(db, gifts[0].id, { actor: " ", reason: "x" })).toMatchObject({ ok: false, code: "actor" });
    expect(await refundGift(db, gifts[0].id, { actor: "K", reason: "" })).toMatchObject({ ok: false, code: "reason" });
    expect(await refundGift(db, "mg_nope", who)).toMatchObject({ ok: false, code: "missing" });
    await db.query("update builder_multi_carts set status = 'awaiting_payment'");
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "not_paid" });
    expect(f.stripe.refunds).toHaveLength(0);
  });

  it("a piñata that already shipped is refunded only on purpose — and then not cancelled", async () => {
    const { gifts } = await paidCart();
    const order = f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!;
    order.shipped = true;
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "shipped" });
    expect(f.stripe.refunds).toHaveLength(0);
    expect(await refundGift(db, gifts[0].id, { ...who, evenIfShipped: true })).toMatchObject({ ok: true, done: true });
    expect(order).toMatchObject({ cancelled: false, refundedCents: 4871 });
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("Shopify won't cancel: NO money moves; the same button carries on later", async () => {
    const { gifts } = await paidCart();
    f.shopify.failCancel = true;
    const r = await refundGift(db, gifts[0].id, who);
    expect(r).toMatchObject({ ok: false, code: "stopped" });
    expect(f.stripe.refunds).toHaveLength(0);
    let g = (await giftsOf(db, gifts[0].cart_id))[0];
    expect(g).toMatchObject({ refund_status: "started", refund_step: "claimed" });
    expect(g.refund_error).toMatch(/wouldn't cancel/);
    f.shopify.failCancel = false;
    expect(await refundGift(db, gifts[0].id, { actor: "Dana", reason: "second try" })).toMatchObject({ ok: true, done: true });
    g = (await giftsOf(db, gifts[0].cart_id))[0];
    // the first request's name and reason stand
    expect(g).toMatchObject({ refund_status: "refunded", refund_by: "Kelsey", refund_reason: "arrived crushed" });
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("money refunded but Shopify didn't record it: says so, and finishes later without refunding twice", async () => {
    const { gifts } = await paidCart();
    f.shopify.failRecord = true;
    const r = await refundGift(db, gifts[0].id, who);
    expect(r).toMatchObject({ ok: false, code: "stopped" });
    if (r.ok) throw new Error();
    expect(r.error).toMatch(/money is refunded, but Shopify didn't record it/);
    expect(f.stripe.refunds).toHaveLength(1);
    f.shopify.failRecord = false;
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!.refundedCents).toBe(4871);
  });

  it("Stripe refunded but we never heard (a crash): the retry finds that refund instead of making another", async () => {
    const { cart, gifts } = await paidCart();
    // the refund exists at Stripe, made by an earlier try whose answer was lost — days ago, so no idempotency key helps
    f.stripe.refunds.push({ id: "re_lost", status: "succeeded", amount: 4871, metadata: { gift_ref: "MA-1001-1" }, payment_intent: cart.stripe_payment_intent } as never);
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect((await giftsOf(db, cart.id))[0].stripe_refund_id).toBe("re_lost");
  });

  it("Stripe down: the order is cancelled, the refund waits, nothing is lost", async () => {
    const { gifts } = await paidCart();
    f.stripe.failRefund = true;
    f.stripe.listRefunds = async () => {
      throw new Error("Stripe unreachable");
    };
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "stopped" });
    const g = (await giftsOf(db, gifts[0].cart_id))[0];
    expect(g).toMatchObject({ refund_status: "started", refund_step: "canceled" });
    expect(f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!.cancelled).toBe(true);
  });

  it("a piñata whose order was never created is refunded and never gets an order afterwards", async () => {
    const { cart, gifts } = await paidCart(false);
    expect(await refundGift(db, gifts[1].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds[0].amount).toBe(4499);
    expect(await settleCart(db, cart.id, { force: true })).toMatchObject({ complete: true, created: 1 });
    expect(f.shopify.orders).toHaveLength(1);
    expect(f.shopify.orders[0].tags).toContain("MA-1001-1");
    const after = await giftsOf(db, cart.id);
    expect(after[1]).toMatchObject({ order_status: "canceled", refund_status: "refunded", order_id: null });
    // no tax record was made for it, so there is none to reverse
    expect(f.stripe.taxTxns.map((t) => t.reference)).toEqual(["MA-1001-1"]);
    expect(f.stripe.reversals).toHaveLength(0);
  });

  it("an order whose creation is still unknown: refund waits; later it finds the order and cancels that one", async () => {
    const { cart, gifts } = await paidCart(false);
    f.shopify.script("MA-1001-1", "lost-made");
    await settleCart(db, cart.id);
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: false, code: "busy" });
    expect(f.stripe.refunds).toHaveLength(0);
    vi.setSystemTime(new Date(Date.now() + UNKNOWN_WAIT_MS + 1000));
    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    const order = f.shopify.orders.find((o) => o.tags.includes("MA-1001-1"))!;
    expect(order).toMatchObject({ cancelled: true, refundedCents: 4871 });
    expect(f.shopify.orders.filter((o) => o.tags.includes("MA-1001-1"))).toHaveLength(1);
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

  it("both piñatas refunded = the whole payment, to the cent", async () => {
    const { cart, gifts } = await paidCart();
    await refundGift(db, gifts[0].id, who);
    await refundGift(db, gifts[1].id, who);
    expect(f.stripe.refunds.reduce((s, r) => s + r.amount, 0)).toBe(cart.paid_cents);
  });
});
