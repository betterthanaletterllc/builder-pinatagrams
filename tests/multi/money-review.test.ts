import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import type { PaperNotice } from "@/lib/multi/paper";
import { handlePaperNotice } from "@/lib/multi/paper-notice";
import { APPROVAL_OVER_CENTS, refundGift } from "@/lib/multi/refund";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { handleStripeEvent } from "@/lib/multi/webhook";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * The money review of round 2 (parent session, 2026-12-09): four refund
 * bugs, each first shown by a test that passed on the bug. These expect
 * the fixed behaviour.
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
async function paidCart(gifts: GiftInput[] = [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], total = 4871 + 4499) {
  const r = await startMultiCheckout(db, {
    gifts, email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: total,
    reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  await settleCart(db, cart.id);
  return (await cartById(db, cart.id))!;
}
const req = (over: Partial<PaperNotice> = {}): PaperNotice => ({
  event: "unit.refund_requested", eventId: "evt-1", reference: "MA-1001", unitRef: "MA-1001-1",
  carrier: "", trackingNumber: "", trackingUrl: "", shippedAt: "",
  amountCents: 4871, includesShipping: true, reason: "x", requestedBy: "staff@example.com", ...over,
});
const sum = () => f.stripe.refunds.reduce((s, r) => s + r.amount, 0);

describe("1. a refund made in Stripe's dashboard", () => {
  async function dashboardRefund(cart: CartRow, cents = 2000) {
    const pi = cart.stripe_payment_intent!;
    f.stripe.refunds.push({ id: "re_dash", status: "succeeded", amount: cents, metadata: {}, payment_intent: pi } as never);
    const ev = { id: "evt_cr", type: "charge.refunded", data: { object: { payment_intent: pi, amount_refunded: cents } } } as never;
    expect((await handleStripeEvent(db, ev)).outcome).toBe("refund outside staff page");
  }

  it("stops Paper's request (422, check Stripe): the same piñata is never paid back twice", async () => {
    const cart = await paidCart();
    await dashboardRefund(cart);
    const ans = await handlePaperNotice(db, req());
    expect(ans.status).toBe(422);
    expect(String(ans.body?.error)).toMatch(/outside the staff page/);
    expect(sum()).toBe(2000);
  });

  it("stops Paper's request even once the flag is cleared, while Stripe still shows money nobody accounts for", async () => {
    const cart = await paidCart();
    await dashboardRefund(cart);
    await db.query(`update builder_multi_carts set needs_review = null where id = $1`, [cart.id]);
    expect((await handlePaperNotice(db, req())).status).toBe(422);
    expect(sum()).toBe(2000);
  });

  it("stops the staff page too, with 'check Stripe'", async () => {
    const cart = await paidCart();
    await dashboardRefund(cart);
    const [a] = await giftsOf(db, cart.id);
    const r = await refundGift(db, a.id, { actor: "Sam", reason: "asked" });
    expect(r).toMatchObject({ ok: false, code: "check_stripe" });
    expect(sum()).toBe(2000);
  });

  it("other flags (a passed date whose fix IS a refund) don't stop a staff refund", async () => {
    const cart = await paidCart();
    await db.query(`update builder_multi_carts set needs_review = 'Refund that piñata: the rest of the order is then sent without it' where id = $1`, [cart.id]);
    const [a] = await giftsOf(db, cart.id);
    expect(await refundGift(db, a.id, { actor: "Sam", reason: "date passed" })).toMatchObject({ ok: true });
  });
});

describe("2. big refunds need a second person", () => {
  // eleven piñatas of $48.71: ten refunded come to $487.10; the eleventh passes $500
  const eleven = () => Array.from({ length: 11 }, (_, n) => gift({ id: `g${n}` }));
  async function tenRefunded() {
    const cart = await paidCart(eleven(), 11 * 4871);
    const gifts = await giftsOf(db, cart.id);
    for (const g of gifts.slice(0, 10)) expect((await refundGift(db, g.id, { actor: "Sam", reason: "asked" })).ok).toBe(true);
    return { cart, last: gifts[10] };
  }

  it(`over $${APPROVAL_OVER_CENTS / 100} on one order (counting the new one), a second named person must approve`, async () => {
    const { cart, last } = await tenRefunded();
    const no = await refundGift(db, last.id, { actor: "Sam", reason: "asked" });
    expect(no).toMatchObject({ ok: false, code: "approval" });
    expect((no as { error: string }).error).toMatch(/\$535\.81.*second person/);
    expect(await refundGift(db, last.id, { actor: "Sam", reason: "asked", approver: " sam " })).toMatchObject({ ok: false, code: "approval" });
    expect(await refundGift(db, last.id, { actor: "Sam", reason: "asked", approver: "Kelsey" })).toMatchObject({ ok: true });
    expect((await giftsOf(db, cart.id))[10].refund_reason).toBe("asked (approved by Kelsey)");
  });

  it("Paper's own requests are never asked for a second person here (Paper applies the same rule before it asks)", async () => {
    await tenRefunded();
    expect(await handlePaperNotice(db, req({ unitRef: "MA-1001-11", eventId: "evt-big" }))).toMatchObject({ status: 200, body: { result: "refunded" } });
  });
});

describe("3. a staff-page refund of a labelled piñata", () => {
  it("Paper's later request for the whole piñata hears already_refunded with that refund (so the hub learns of it)", async () => {
    const cart = await paidCart();
    const [a] = await giftsOf(db, cart.id);
    f.paper.label("MA-1001", a.ref);
    expect((await refundGift(db, a.id, { actor: "Sam", reason: "goodwill", evenIfShipped: true })).ok).toBe(true);
    const [a2] = await giftsOf(db, cart.id);
    expect(a2).toMatchObject({ refund_status: "refunded", paper_cancel: "too_late" });
    const p = await handlePaperNotice(db, req());
    expect(p).toMatchObject({ status: 200, body: { result: "already_refunded", refundId: a2.stripe_refund_id, amountCents: 4871 } });
    expect(f.stripe.refunds).toHaveLength(1);
  });
});

describe("4. a refund still pending at Stripe", () => {
  it("is not 'refunded': Paper hears 503; once Stripe says succeeded, the same request is done (no second refund)", async () => {
    const cart = await paidCart();
    const orig = f.stripe.refund.bind(f.stripe);
    f.stripe.refund = async (i) => Object.assign(await orig(i), { status: "pending" });
    const ans = await handlePaperNotice(db, req());
    expect(ans.status).toBe(503);
    const [a] = await giftsOf(db, cart.id);
    expect(a).toMatchObject({ refund_status: "started", stripe_refund_id: null });
    f.stripe.refunds[0].status = "succeeded";
    vi.setSystemTime(NOW.getTime() + 3 * 60_000);
    expect(await handlePaperNotice(db, req())).toMatchObject({ status: 200, body: { result: "refunded", amountCents: 4871 } });
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("refund.failed puts the piñata back to unrefunded; the next refund uses a new Stripe key", async () => {
    const cart = await paidCart();
    const [a] = await giftsOf(db, cart.id);
    expect((await refundGift(db, a.id, { actor: "Sam", reason: "asked" })).ok).toBe(true);
    const [a2] = await giftsOf(db, cart.id);
    f.stripe.refunds[0].status = "failed";
    const ev = { id: "evt_rf", type: "refund.failed", data: { object: { id: a2.stripe_refund_id, status: "failed" } } } as never;
    expect((await handleStripeEvent(db, ev)).outcome).toBe("refund failed");
    const [a3] = await giftsOf(db, cart.id);
    expect(a3).toMatchObject({ refund_status: "none", stripe_refund_id: null, refund_attempts: 1 });
    expect(a3.refund_error).toMatch(/NOT been paid back/);
    // held for a person; once cleared, the refund goes again with a new key
    expect((await refundGift(db, a.id, { actor: "Sam", reason: "again" })).ok).toBe(false);
    await db.query(`update builder_multi_carts set needs_review = null where id = $1`, [cart.id]);
    expect(await refundGift(db, a.id, { actor: "Sam", reason: "again" })).toMatchObject({ ok: true });
    expect(f.stripe.refundKeys.has(`ma-refund-${a.id}-1`)).toBe(true);
    expect(f.stripe.refunds.filter((r) => r.status === "succeeded")).toHaveLength(1);
  });
});
