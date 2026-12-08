import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { paperIntakeBody } from "@/lib/multi/deliver";
import { refundGift } from "@/lib/multi/refund";
import {
  cartProgress,
  MAX_AUTO_ATTEMPTS,
  MAX_PAPER_ATTEMPTS,
  recordPayment,
  RETRY_GAP_MS,
  settleCart,
} from "@/lib/multi/settle";
import { staffRetry } from "@/lib/multi/staff";
import { staffCart, staffCarts } from "@/lib/multi/staff-view";
import { cartStatus } from "@/lib/multi/status";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { StripeEvent } from "@/lib/multi/stripe";
import { sweep } from "@/lib/multi/sweep";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { handleStripeEvent } from "@/lib/multi/webhook";
import { ADDRESS_A, ADDRESS_B, LIBRARY_GRAPHIC, NOW, USPS_DATE } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * After the money is in: the cart goes STRAIGHT to Paper Next as one order
 * with a unit per piñata. No Shopify order is made, ever.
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
  f = await install({ variant: "version-b" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder2.pinatagrams.com";
const FIVE: GiftInput[] = [
  gift({ id: "g1", carrier: "fedex" }), // Texas: 4699 + 388
  gift({ id: "g2", carrier: "usps", deliveryDate: USPS_DATE, address: ADDRESS_B }), // Oklahoma: 4349
  gift({ id: "g3", carrier: "fedex", address: { ...ADDRESS_A, name: "Pat Lee" }, addons: ["double-candy"] }), // 5198 + 429
  gift({ id: "g4", carrier: "fedex", address: ADDRESS_B }), // 4699
  gift({ id: "g5", carrier: "fedex" }), // 4699 + 388
];
const FIVE_TOTAL = 5087 + 4349 + 5627 + 4699 + 5087;

/** A cart at Stripe's payment page. */
async function atStripe(gifts = FIVE, total = FIVE_TOTAL, extra: { discountCodes?: string[] } = {}) {
  const r = await startMultiCheckout(db, {
    gifts,
    email: "buyer@example.com",
    phone: "512-555-0100",
    clientKey: clientKey(),
    expectedTotalCents: total,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    analytics: { phDistinctId: "ph-1", phSessionId: "sess-1" },
    ...extra,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  return { cart, sessionId: cart.stripe_session_id!, token: r.token };
}

let evtN = 0;
const event = (type: string, object: Record<string, unknown>): StripeEvent => ({
  id: `evt_${++evtN}`,
  type,
  created: Math.floor(Date.now() / 1000),
  livemode: false,
  data: { object },
});
const completed = (sessionId: string, cartId: string) =>
  event("checkout.session.completed", { id: sessionId, client_reference_id: cartId, payment_status: "paid" });

const statuses = async (cartId: string) => (await giftsOf(db, cartId)).map((g) => g.order_status);
const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

describe("payment → the cart goes to Paper Next", () => {
  it("nothing is sent while the cart is unpaid, whoever asks", async () => {
    const { cart, sessionId, token } = await atStripe();
    expect(await settleCart(db, cart.id)).toEqual({ complete: false, retryLater: false, created: 0 });
    // a "completed" event for a session Stripe says is NOT paid (e.g. a bank debit still pending)
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "not paid yet" });
    await cartStatus(db, token, { nudge: true });
    await sweep(db);
    await staffRetry(db, cart.id, "Kelsey");
    expect(f.paper.intakeCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
    expect(f.paidEvents).toHaveLength(0);
    expect((await cartById(db, cart.id))!.status).toBe("awaiting_payment");
  });

  it("paid: ONE order at Paper with five units, one receipt, tax recorded per piñata, no Shopify order", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "complete" });

    const paid = (await cartById(db, cart.id))!;
    expect(paid).toMatchObject({ status: "paid", paid_cents: FIVE_TOTAL, buyer_name: "Alex Buyer", livemode: false, receipt_status: "sent", paper_order_id: "bulk:00000001" });
    expect(f.paper.intakeCalls).toHaveLength(1);
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(f.hub.shopifyCalls).toHaveLength(0);

    const { body, key } = f.paper.intakeCalls[0];
    expect(key).toBe(cart.id); // the cart id is the Idempotency-Key
    expect(body).toMatchObject({
      channel: "builder-multi",
      reference: "MA-1001",
      placedAt: NOW.toISOString(),
      buyer: { name: "Alex Buyer", email: "buyer@example.com" },
      payment: { provider: "stripe", paymentIntentId: paid.stripe_payment_intent, paidCents: FIVE_TOTAL, currency: "usd" },
      discount: null,
    });
    expect(body.units.map((u) => u.unitRef)).toEqual(["MA-1001-1", "MA-1001-2", "MA-1001-3", "MA-1001-4", "MA-1001-5"]);
    expect(body.units[2]).toMatchObject({
      sku: "CUSTOM-GOOGLY",
      bodyStyle: "Googly", // the hub's name for the style
      fillings: ["Candy"],
      addOns: ["Double Candy"],
      art: { frontUrl: LIBRARY_GRAPHIC.art },
      message: "Happy birthday!\nFrom: Alex",
      recipient: { name: "Pat Lee", address1: "100 Example St", city: "Austin", state: "TX", zip: "78701", country: "US" },
      requestedDate: "2026-12-15",
      carrier: "fedex",
      priceCents: 4198,
      shippingCents: 1000,
      taxCents: 429,
      discountCents: 0,
    });
    // the units are the payment, to the cent (the fake refuses a body that doesn't add up)
    expect(body.units.reduce((s, u) => s + u.priceCents + u.shippingCents + u.taxCents - u.discountCents, 0)).toBe(FIVE_TOTAL);

    // what Paper answered is saved on each piñata
    const gifts = await giftsOf(db, cart.id);
    expect(gifts.map((g) => g.order_status)).toEqual(Array(5).fill("created"));
    expect(gifts.map((g) => g.order_id)).toEqual(f.paper.orders.get("MA-1001")!.units.map((u) => u.paperUnitId));
    expect(gifts[0].ship_day).toBe("2026-12-13");

    // one receipt, to the buyer, listing every recipient and the total
    expect(f.mail.sent).toHaveLength(1);
    expect(f.mail.sent[0].to).toBe("buyer@example.com");
    const text = f.mail.sent[0].mail.text;
    for (const name of ["Sam Rivera", "Grandma", "Pat Lee"]) expect(text).toContain(name);
    expect(text).toContain("Total paid: $248.49");
    expect(text).toContain("Sales tax: $12.05");
    expect(f.mail.sent[0].mail.subject).toBe("Your Piñatagrams order MA-1001 — 5 piñatas on the way");

    // tax recorded once per piñata, by its own reference, zero-tax ones included
    expect(f.stripe.taxTxns.map((t) => t.reference)).toEqual(["MA-1001-1", "MA-1001-2", "MA-1001-3", "MA-1001-4", "MA-1001-5"]);
    expect(gifts.every((g) => g.tax_txn_status === "recorded")).toBe(true);
  });

  it("reports the paid cart to analytics once, as Shopify-paid orders are (order_paid), with nothing personal", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    await handleStripeEvent(db, completed(sessionId, cart.id));
    await settleCart(db, cart.id);
    await sweep(db);
    expect(f.paidEvents).toHaveLength(1);
    const e = f.paidEvents[0] as { event: string; distinct_id: string; uuid: string; properties: Record<string, unknown> };
    expect(e.event).toBe("order_paid");
    expect(e.distinct_id).toBe("ph-1");
    expect(e.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(e.properties).toMatchObject({
      revenue: 248.49,
      currency: "USD",
      units: 5,
      recipients: 5,
      library_units: 5,
      addon_lines: 1,
      channel: "builder-multi",
      has_discount_code: false,
      store_host: HOST,
      flow_version: "v2",
      variant: "version-b",
      $session_id: "sess-1",
      lead_time_days: 7,
    });
    const flat = JSON.stringify(e);
    for (const secret of ["buyer@example.com", "Sam Rivera", "Grandma", "100 Example St", "Happy birthday"]) {
      expect(flat).not.toContain(secret);
    }
    expect((await cartById(db, cart.id))!.paid_event).toBe("sent");
  });

  it("the same news again (Stripe re-sends, the buyer's page, the sweep, all at once) changes nothing", async () => {
    const { cart, sessionId, token } = await atStripe();
    f.stripe.pay(sessionId);
    const e = completed(sessionId, cart.id);
    await Promise.all([
      handleStripeEvent(db, e),
      handleStripeEvent(db, e),
      handleStripeEvent(db, completed(sessionId, cart.id)),
      cartStatus(db, token, { nudge: true }),
      settleCart(db, cart.id),
      sweep(db),
    ]);
    await handleStripeEvent(db, event("checkout.session.async_payment_succeeded", { id: sessionId, client_reference_id: cart.id }));
    expect(f.paper.orders.size).toBe(1);
    expect(f.paper.intakeCalls).toHaveLength(1);
    expect(f.mail.sent).toHaveLength(1);
    expect(f.stripe.taxTxns).toHaveLength(5);
    expect(f.paidEvents).toHaveLength(1);
  });

  it("Paper is down: the cart is PAID, NOT DELIVERED — kept, shown to staff, retried, and delivered once Paper is back", async () => {
    const { cart, sessionId, token } = await atStripe();
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    // Stripe is asked to call again
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(await statuses(cart.id)).toEqual(Array(5).fill("failed"));
    expect(f.mail.sent).toHaveLength(1); // the buyer has the receipt regardless
    // on the staff list, first, in plain words
    const list = await staffCarts(db);
    expect(list[0]).toMatchObject({ made: 0, gifts: 5 });
    expect(list[0].attention).toMatch(/PAID, NOT DELIVERED/);
    expect((await staffCart(db, cart.id))!.gifts[0].order_error).toMatch(/no answer from Paper/);
    // the buyer's page keeps asking every few seconds: that does NOT use up the automatic tries
    for (let i = 0; i < 10; i++) await cartStatus(db, token, { nudge: true });
    expect(f.paper.intakeCalls).toHaveLength(1);
    expect((await cartStatus(db, token, { nudge: false }))!.gifts.every((g) => !g.placed)).toBe(true);

    // hours of Paper being down: every redelivery tries once, none gives up
    for (let i = 0; i < 8; i++) {
      later(60 * 60_000);
      expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    }
    expect(f.paper.intakeCalls).toHaveLength(9);
    expect(MAX_PAPER_ATTEMPTS).toBeGreaterThan(MAX_AUTO_ATTEMPTS);

    // Paper is back: the daily sweep delivers it — the same order, sent the same way
    f.paper.mode = "ok";
    later(60 * 60_000);
    expect(await sweep(db)).toMatchObject({ settled: 1, incomplete: 0 });
    expect(await statuses(cart.id)).toEqual(Array(5).fill("created"));
    expect(f.paper.orders.size).toBe(1);
    expect(new Set(f.paper.intakeCalls.map((c) => JSON.stringify(c.body))).size).toBe(1);
    expect(new Set(f.paper.intakeCalls.map((c) => c.key)).size).toBe(1);
    expect(f.mail.sent).toHaveLength(1);
    expect((await staffCarts(db))[0].attention).toBe("");
  });

  it("Paper took the order but its answer was lost: the retry gets the SAME order back — never a second one", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.paper.mode = "lost";
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(f.paper.orders.size).toBe(1); // Paper has it; we don't know yet
    expect(await statuses(cart.id)).toEqual(Array(5).fill("failed"));
    f.paper.mode = "ok";
    later(RETRY_GAP_MS + 1000);
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "complete" });
    expect(f.paper.orders.size).toBe(1);
    expect((await giftsOf(db, cart.id)).map((g) => g.order_id)).toEqual(f.paper.orders.get("MA-1001")!.units.map((u) => u.paperUnitId));
  });

  it("a server that died mid-send is picked up after two minutes, and two servers never send at the same moment", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await recordPayment(db, await f.stripe.retrieveSession(sessionId), "test");
    await db.query(`update builder_multi_gifts set order_status = 'creating', order_attempts = 1, order_claimed_at = $2 where cart_id = $1`, [cart.id, new Date().toISOString()]);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: false, retryLater: true, created: 0 });
    expect(f.paper.intakeCalls).toHaveLength(0);
    later(2 * 60_000 + 1000);
    await Promise.all([settleCart(db, cart.id), settleCart(db, cart.id), settleCart(db, cart.id)]);
    expect(f.paper.intakeCalls).toHaveLength(1);
    expect(await statuses(cart.id)).toEqual(["created"]);
  });

  it("Paper REFUSES the order: automatic tries stop at once, staff see Paper's reason, and a staff retry still works", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.paper.mode = "refuse";
    // refused = sending the same thing again can't help: Stripe is told "done", a person takes over
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "incomplete, needs staff" });
    later(24 * 60 * 60_000);
    expect(await sweep(db)).toMatchObject({ settled: 0, incomplete: 1 });
    expect(f.paper.intakeCalls).toHaveLength(1);
    const seen = (await staffCart(db, cart.id))!;
    expect(seen.attention).toMatch(/PAID, NOT DELIVERED/);
    expect(seen.gifts[0].order_error).toBe("A ZIP is five digits, or ZIP+4. (units[1].recipient.zip)");
    expect(seen.log.map((l) => l.action)).toContain("paper_refused");
    // …and it tells nobody but staff: no second receipt, the money is safe at Stripe
    expect(f.mail.sent).toHaveLength(1);

    f.paper.mode = "ok";
    expect(await staffRetry(db, cart.id, "Kelsey")).toMatchObject({ complete: true, created: 5 });
    expect(f.paper.orders.size).toBe(1);
  });

  it("with MULTI_ALERT_EMAIL set, the daily sweep emails a person about stuck paid carts — references and reasons only", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.paper.mode = "refuse";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    later(2 * 60 * 60_000);
    expect(await sweep(db)).toMatchObject({ alerted: 0 }); // not asked for: nothing is sent
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    expect(await sweep(db)).toMatchObject({ alerted: 1 });
    await sweep(db); // the same list on the same day isn't sent twice
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.subject).toBe("1 group order needs attention");
    expect(alerts[0].mail.text).toContain("MA-1001: PAID, NOT DELIVERED");
    expect(alerts[0].mail.text).toContain(`https://${HOST}/staff/multi/${cart.id}`);
    for (const secret of ["buyer@example.com", "Sam Rivera", "100 Example St", "Happy birthday"]) {
      expect(alerts[0].mail.text + alerts[0].mail.html).not.toContain(secret);
    }
    // once it is delivered there is nothing to say
    f.paper.mode = "ok";
    await staffRetry(db, cart.id, "Kelsey");
    later(24 * 60 * 60_000);
    expect(await sweep(db)).toMatchObject({ alerted: 0 });
  });

  it("what is sent is what was saved at payment — a retry days later, after the catalog changed, sends the same bytes", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const first = JSON.stringify(f.paper.intakeCalls[0].body);
    // prices and the storefront's variant change; days pass
    f.hub.variant = "default";
    later(3 * 24 * 60 * 60_000);
    f.paper.mode = "ok";
    await settleCart(db, cart.id);
    expect(JSON.stringify(f.paper.intakeCalls[1].body)).toBe(first);
    const paid = (await cartById(db, cart.id))!;
    expect(JSON.stringify(paperIntakeBody(paid, await giftsOf(db, cart.id)))).toBe(first);
  });

  it("a discounted cart tells Paper the code and each unit's share, and still adds up to the payment", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    const total = 3329 + 1000 + 358 + 3329 + 650;
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], total, { discountCodes: ["SAVE10"] });
    f.stripe.pay(sessionId);
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "complete" });
    const { body } = f.paper.intakeCalls[0];
    expect(body.discount).toEqual({ code: "SAVE10", cents: 740 });
    expect(body.units.map((u) => [u.priceCents, u.discountCents, u.taxCents])).toEqual([[3699, 370, 358], [3699, 370, 0]]);
    expect(body.payment.paidCents).toBe(total);
    // the code is now counted in our own ledger
    expect((await db.query("select code, cents, status from builder_multi_redemptions")).rows).toEqual([{ code: "SAVE10", cents: 740, status: "used" }]);
    expect(f.mail.sent[0].mail.text).toContain("Discount (SAVE10): -$7.40");
    expect(f.paidEvents[0]).toMatchObject({ properties: { has_discount_code: true, discounts: 7.4, revenue: total / 100 } });
  });

  it("a piñata refunded BEFORE the cart reached Paper is still sent (the order must not change) and cancelled there at once", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const [, second] = await giftsOf(db, cart.id);
    later(RETRY_GAP_MS + 1000);
    expect(await refundGift(db, second.id, { actor: "Kelsey", reason: "buyer changed their mind" })).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds.map((r) => r.amount)).toEqual([4349]);
    expect(f.paper.cancelCalls).toEqual([]); // nothing at Paper to cancel yet

    f.paper.mode = "ok";
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.paper.intakeCalls.at(-1)!.body.units).toHaveLength(2);
    expect(f.paper.cancelCalls).toEqual(["MA-1001-2"]);
    expect(f.paper.unit("MA-1001", "MA-1001-2").status).toBe("cancelled");
    expect(f.paper.unit("MA-1001", "MA-1001-1").status).toBe("scheduled");
    expect(await statuses(cart.id)).toEqual(["created", "canceled"]);
  });

  it("…if Paper can't cancel it just then, it is tried again automatically; a person is asked only after five failed tries", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const [, second] = await giftsOf(db, cart.id);
    later(RETRY_GAP_MS + 1000);
    await refundGift(db, second.id, { actor: "Kelsey", reason: "buyer changed their mind" });
    f.paper.mode = "ok";
    f.paper.cancelDown = true;
    for (let i = 0; i < 4; i++) {
      expect(await settleCart(db, cart.id)).toMatchObject({ complete: false, retryLater: true });
      expect((await cartById(db, cart.id))!.needs_review).toBeNull();
    }
    await settleCart(db, cart.id);
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/MA-1001-2 was refunded before the order reached Paper, and Paper could not cancel it/);
    expect(f.paper.unit("MA-1001", "MA-1001-2").status).toBe("scheduled");
  });

  it("…and a passing failure heals itself: the next pass cancels it, nobody is bothered", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const [, second] = await giftsOf(db, cart.id);
    later(RETRY_GAP_MS + 1000);
    await refundGift(db, second.id, { actor: "Kelsey", reason: "buyer changed their mind" });
    f.paper.mode = "ok";
    f.paper.cancelDown = true;
    await settleCart(db, cart.id);
    f.paper.cancelDown = false;
    later(24 * 60 * 60_000);
    await sweep(db);
    expect(f.paper.unit("MA-1001", "MA-1001-2").status).toBe("cancelled");
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
  });

  it("a CARD payment that is only recorded late (its webhook failed; the sweep finds it next day) goes straight through", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    later(20 * 60 * 60_000);
    expect(await sweep(db)).toMatchObject({ checked: 1, settled: 1 });
    const after = (await cartById(db, cart.id))!;
    expect(after).toMatchObject({ status: "paid", needs_review: null });
    expect(f.paper.orders.size).toBe(1);
  });

  it("a refund whose answer from Stripe was lost does not raise the 'refunded in Stripe directly' flag", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const [first] = await giftsOf(db, cart.id);
    // Stripe makes the refund, but its answer never reaches us
    const refund = f.stripe.refund.bind(f.stripe);
    f.stripe.refund = async (input) => {
      await refund(input);
      throw new Error("timeout");
    };
    await refundGift(db, first.id, { actor: "Kelsey", reason: "arrived crushed" });
    const pi = (await cartById(db, cart.id))!.stripe_payment_intent;
    expect(await handleStripeEvent(db, event("charge.refunded", { id: "ch_1", payment_intent: pi, amount_refunded: 5087 }))).toEqual({ status: 200, outcome: "refund matches" });
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
  });

  it("every piñata refunded before the cart was EVER sent to Paper: nothing is sent at all", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await recordPayment(db, await f.stripe.retrieveSession(sessionId), "test"); // paid; not yet sent anywhere
    await refundGift(db, (await giftsOf(db, cart.id))[0].id, { actor: "Kelsey", reason: "duplicate order" });
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.paper.intakeCalls).toHaveLength(0);
    expect(f.paper.orders.size).toBe(0);
    expect(await statuses(cart.id)).toEqual(["canceled"]);
  });

  it("every piñata refunded after a send whose answer was LOST: Paper has the order, so it is fetched again and every unit cancelled", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    f.paper.mode = "lost"; // Paper made the order; we never heard
    await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(f.paper.orders.size).toBe(1);
    later(RETRY_GAP_MS + 1000);
    for (const g of await giftsOf(db, cart.id)) {
      expect(await refundGift(db, g.id, { actor: "Kelsey", reason: "buyer cancelled" })).toMatchObject({ ok: true });
    }
    expect(f.paper.cancelCalls).toEqual([]); // as far as we knew, nothing was at Paper
    f.paper.mode = "ok";
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.paper.orders.size).toBe(1); // the same order came back, not a second one
    expect(f.paper.cancelCalls.sort()).toEqual(["MA-1001-1", "MA-1001-2"]);
    expect(f.paper.orders.get("MA-1001")!.units.map((u) => u.status)).toEqual(["cancelled", "cancelled"]);
    expect(await statuses(cart.id)).toEqual(["canceled", "canceled"]);
    expect((await staffCart(db, cart.id))!.attention).toBe("");
  });

  it("a server that stopped between delivering the cart and cancelling its refunded piñata is caught up on the next pass", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    f.stripe.pay(sessionId);
    f.paper.mode = "down";
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const [, second] = await giftsOf(db, cart.id);
    later(RETRY_GAP_MS + 1000);
    await refundGift(db, second.id, { actor: "Kelsey", reason: "buyer changed their mind" });
    // delivered, and then the cancel never happened (the server died)
    f.paper.mode = "ok";
    f.paper.cancelDown = true;
    const { paper } = await import("@/lib/multi/paper");
    await paper().intake(paperIntakeBody((await cartById(db, cart.id))!, await giftsOf(db, cart.id)), cart.id);
    const units = f.paper.orders.get("MA-1001")!.units;
    for (const u of units) {
      await db.query(`update builder_multi_gifts set order_status = 'created', order_id = $2 where ref = $1`, [u.unitRef, u.paperUnitId]);
    }
    expect(cartProgress((await cartById(db, cart.id))!, await giftsOf(db, cart.id))).toMatchObject({ complete: false, retryLater: true });
    expect((await staffCart(db, cart.id))!.attention).toMatch(/refunded piñata is still in Paper/);
    f.paper.cancelDown = false;
    await sweep(db);
    expect(f.paper.unit("MA-1001", "MA-1001-2").status).toBe("cancelled");
    expect(await statuses(cart.id)).toEqual(["created", "canceled"]);
  });

  it("a payment that doesn't match the cart's total is marked paid, flagged, and sends NOTHING", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId, { amount_total: FIVE_TOTAL - 500 });
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "paid, needs review" });
    const after = (await cartById(db, cart.id))!;
    expect(after.status).toBe("paid");
    expect(after.needs_review).toMatch(/took 24349 cents but the cart total is 24849/);
    await settleCart(db, cart.id, { force: true });
    await sweep(db);
    expect(f.paper.intakeCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
    expect(f.paidEvents).toHaveLength(0);
  });

  it("events that aren't about our carts are acknowledged and ignored", async () => {
    const { cart } = await atStripe();
    // another app's Checkout on the same Stripe account
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: "cs_other", client_reference_id: "org_123", payment_status: "paid" }))).toEqual({ status: 200, outcome: "not ours" });
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: "cs_other", client_reference_id: null }))).toEqual({ status: 200, outcome: "not ours" });
    expect(await handleStripeEvent(db, event("invoice.paid", { id: "in_1" }))).toEqual({ status: 200, outcome: "ignored" });
    // someone else's PAID session pointing at our cart's id: not the cart's own session → nothing
    const other = await f.stripe.createSession({ cartId: "mc_other", ref: "x", email: "x@example.com", successUrl: "", cancelUrl: "", expiresAt: 0, items: [{ name: "x", cents: 100 }] });
    f.stripe.pay(other.id, { client_reference_id: cart.id });
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: other.id, client_reference_id: cart.id }))).toEqual({ status: 200, outcome: "not ours" });
    expect((await cartById(db, cart.id))!.status).toBe("awaiting_payment");
    expect(f.paper.intakeCalls).toHaveLength(0);
  });

  it("the page expiring closes the cart; if money ever arrives on a cart we had marked expired, it is honoured", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    expect(await handleStripeEvent(db, event("checkout.session.expired", { id: sessionId, client_reference_id: cart.id }))).toEqual({ status: 200, outcome: "expired" });
    expect((await cartById(db, cart.id))!.status).toBe("expired");
    f.stripe.pay(sessionId);
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "complete" });
    expect(f.paper.orders.size).toBe(1);
  });

  it("no webhook at all: the buyer's confirmation page finds the payment and finishes the cart", async () => {
    const { sessionId, token } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    expect((await cartStatus(db, token, { nudge: true }))!.status).toBe("awaiting_payment");
    f.stripe.pay(sessionId);
    // a plain read doesn't act
    expect((await cartStatus(db, token, { nudge: false }))!.status).toBe("awaiting_payment");
    const seen = (await cartStatus(db, token, { nudge: true }))!;
    expect(seen.status).toBe("paid");
    expect(seen.gifts.map((g) => [g.placed, g.shipDay, g.trackingNumber])).toEqual([[true, "2026-12-13", null], [true, "2026-12-15", null]]);
    expect(seen.gifts[0]).toMatchObject({ name: "Sam Rivera", where: "Austin, TX", taxCents: 388, totalCents: 5087, carrier: "FedEx" });
    expect(seen.totalCents).toBe(9436);
    expect(seen.payUrl).toBeNull();
    // what the buyer's page is given holds no street address and nothing internal
    expect(JSON.stringify(seen)).not.toMatch(/100 Example St|paper_|pi_test|mc_/);
    expect(await cartStatus(db, "x".repeat(32), { nudge: true })).toBeNull();
    expect(await cartStatus(db, "bad token", { nudge: true })).toBeNull();
  });

  it("no webhook and no visit: the sweep finds the payment", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    expect(await sweep(db)).toMatchObject({ checked: 0 }); // too fresh to bother Stripe
    later(11 * 60_000);
    expect(await sweep(db)).toMatchObject({ checked: 1, settled: 1 });
    expect((await cartById(db, cart.id))!.status).toBe("paid");
    expect(f.paper.orders.size).toBe(1);
  });

  it("the sweep deletes week-old unpaid carts (and only those), with their recipients and held codes", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    const paid = await atStripe([FIVE[0]], 5087);
    const abandoned = await atStripe([FIVE[1]], 3699 - 370 + 650, { discountCodes: ["SAVE10"] });
    f.stripe.pay(paid.sessionId);
    await handleStripeEvent(db, completed(paid.sessionId, paid.cart.id));
    later(8 * 24 * 60 * 60_000);
    // Stripe closed the abandoned page long ago: the sweep asks, hears "expired", and only then deletes
    f.stripe.sessions.get(abandoned.sessionId)!.status = "expired";
    expect(await sweep(db)).toMatchObject({ purged: 1 });
    expect(await cartById(db, abandoned.cart.id)).toBeNull();
    expect((await db.query("select 1 from builder_multi_gifts where cart_id = $1", [abandoned.cart.id])).rows).toHaveLength(0);
    expect((await db.query("select 1 from builder_multi_redemptions")).rows).toHaveLength(0);
    expect((await cartById(db, paid.cart.id))!.status).toBe("paid");
    expect(await giftsOf(db, paid.cart.id)).toHaveLength(1);
  });

  it("an unpaid cart is NEVER deleted on age alone: not while Stripe can't be asked, and not while a slow payment is still pending", async () => {
    const unreachable = await atStripe([FIVE[0]], 5087);
    const pending = await atStripe([FIVE[1]], 4349);
    // a bank debit: the page is complete, the money hasn't arrived
    Object.assign(f.stripe.sessions.get(pending.sessionId)!, { status: "complete", payment_status: "unpaid" });
    later(8 * 24 * 60 * 60_000);
    const retrieve = f.stripe.retrieveSession.bind(f.stripe);
    f.stripe.retrieveSession = async (id) => {
      if (id === unreachable.sessionId) throw new Error("Stripe unreachable");
      return retrieve(id);
    };
    expect(await sweep(db)).toMatchObject({ checked: 2, purged: 0 });
    expect((await cartById(db, unreachable.cart.id))!.status).toBe("awaiting_payment");
    expect((await cartById(db, pending.cart.id))!.status).toBe("awaiting_payment");
    // the slow payment lands nine days after checkout: the cart is still there, is marked paid,
    // and is put in front of a person (the dates chosen may have passed) instead of being sent blindly
    later(24 * 60 * 60_000);
    f.stripe.pay(pending.sessionId);
    expect(await handleStripeEvent(db, event("checkout.session.async_payment_succeeded", { id: pending.sessionId, client_reference_id: pending.cart.id }))).toEqual({ status: 200, outcome: "paid, needs review" });
    const late = (await cartById(db, pending.cart.id))!;
    expect(late.status).toBe("paid");
    expect(late.needs_review).toMatch(/payment arrived 216 hours after checkout/);
    expect(f.paper.intakeCalls).toHaveLength(0);
  });

  it("a Stripe TEST payment on the live site is never sent to the workshop", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId); // the fake's payments are test-mode
    vi.stubEnv("VERCEL_ENV", "production");
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toMatchObject({ status: 200 });
    expect(f.paper.intakeCalls).toHaveLength(0);
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/TEST payment on the live site/);
    expect(f.paidEvents).toHaveLength(0);
  });

  it("the receipt: a refusal is retried with a new key, a lost send with the same key; never two receipts", async () => {
    const { cart, sessionId, token } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    f.mail.fail = "refuse";
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(f.paper.orders.size).toBe(1); // the order doesn't wait on the email
    expect((await cartById(db, cart.id))!.receipt_status).toBe("failed");
    f.mail.fail = null;
    // the buyer's page polling right away doesn't burn the tries…
    for (let i = 0; i < 8; i++) await cartStatus(db, token, { nudge: true });
    expect((await cartById(db, cart.id))!.receipt_attempts).toBe(1);
    later(RETRY_GAP_MS + 1000);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.mail.sent.map((s) => s.key)).toEqual([`ma-receipt-${cart.id}-r2`]);
    await settleCart(db, cart.id);
    expect(f.mail.sent).toHaveLength(1);
  });

  it("the tax record failing never blocks the order; it is retried and reported", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    f.stripe.failTaxTxn = true;
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(f.paper.orders.size).toBe(1);
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tax_txn_status: "failed", tax_txn_error: "tax down" });
    expect((await staffCart(db, cart.id))!.attention).toBe("tax record missing");
    f.stripe.failTaxTxn = false;
    later(RETRY_GAP_MS + 1000);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.stripe.taxTxns).toHaveLength(1);
  });

  it("progress is judged the same way everywhere", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const c = (await cartById(db, cart.id))!;
    const g = await giftsOf(db, cart.id);
    expect(cartProgress(c, g)).toEqual({ complete: true, retryLater: false });
    expect(cartProgress({ ...c, receipt_status: "failed", receipt_attempts: MAX_AUTO_ATTEMPTS }, g)).toEqual({ complete: false, retryLater: false });
    expect(cartProgress(c, [{ ...g[0], order_status: "failed", order_attempts: 3 }])).toEqual({ complete: false, retryLater: true });
    expect(cartProgress(c, [{ ...g[0], order_status: "failed", order_attempts: MAX_PAPER_ATTEMPTS }])).toEqual({ complete: false, retryLater: false });
  });

  it("a dispute, and a refund made in Stripe's own dashboard, put the cart in front of a person", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const pi = (await cartById(db, cart.id))!.stripe_payment_intent;
    expect(await handleStripeEvent(db, event("charge.refunded", { id: "ch_1", payment_intent: pi, amount_refunded: 1000 }))).toEqual({ status: 200, outcome: "refund outside staff page" });
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/refund was made in Stripe directly; Paper was not told/);
    expect(await handleStripeEvent(db, event("charge.dispute.created", { id: "dp_1", payment_intent: pi }))).toEqual({ status: 200, outcome: "dispute" });
    expect(await handleStripeEvent(db, event("charge.refunded", { id: "ch_9", payment_intent: "pi_someone_else", amount_refunded: 5 }))).toEqual({ status: 200, outcome: "not ours" });
  });
});
