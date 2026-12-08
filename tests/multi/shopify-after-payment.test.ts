import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { cartProgress, MAX_AUTO_ATTEMPTS, recordPayment, RETRY_GAP_MS, settleCart, UNKNOWN_WAIT_MS } from "@/lib/multi/settle";
import { cartStatus } from "@/lib/multi/status";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { StripeEvent } from "@/lib/multi/stripe";
import { sweep } from "@/lib/multi/sweep";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { handleStripeEvent } from "@/lib/multi/webhook";
import { ADDRESS_A, ADDRESS_B, NOW, USPS_DATE } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * THE SHOPIFY ROUTE — NOT WIRED IN. One paid Shopify order per piñata was
 * the first design; the owner chose Paper Next instead (2026-12-08). The
 * code stays as an unused second implementation behind deliverPaidCart,
 * and these tests keep it honest. Nothing in the app can start a cart on
 * this route: only `startMultiCheckout(..., { fulfillment: "shopify" })`,
 * which only these tests call.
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
async function atStripe(gifts = FIVE, total = FIVE_TOTAL) {
  const r = await startMultiCheckout(db, {
    gifts,
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: total,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    analytics: { phDistinctId: "ph-1" },
  }, { fulfillment: "shopify" });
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

describe("(unwired Shopify route) payment → one Shopify order per piñata", () => {
  it("nothing is created while the cart is unpaid, whoever asks", async () => {
    const { cart, sessionId, token } = await atStripe();
    expect(await settleCart(db, cart.id)).toEqual({ complete: false, retryLater: false, created: 0 });
    // a "completed" event for a session Stripe says is NOT paid (e.g. a bank debit still pending)
    const r = await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(r).toEqual({ status: 200, outcome: "not paid yet" });
    await cartStatus(db, token, { nudge: true });
    await sweep(db);
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
    expect((await cartById(db, cart.id))!.status).toBe("awaiting_payment");
  });

  it("paid: five orders, each paid, tagged, taxed, for its own recipient; one receipt; tax recorded", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    const r = await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(r).toEqual({ status: 200, outcome: "complete" });

    const paid = (await cartById(db, cart.id))!;
    expect(paid).toMatchObject({ status: "paid", paid_cents: FIVE_TOTAL, buyer_name: "Alex Buyer", livemode: false, receipt_status: "sent" });
    expect(f.shopify.orders).toHaveLength(5);
    const gifts = await giftsOf(db, cart.id);
    expect(gifts.map((g) => g.order_status)).toEqual(Array(5).fill("created"));
    expect(new Set(gifts.map((g) => g.order_id)).size).toBe(5);

    const third = f.shopify.orders[2].vars;
    expect(third.options).toEqual({ sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: "DECREMENT_IGNORING_POLICY" });
    expect(third.order).toMatchObject({
      currency: "USD",
      email: "buyer@example.com",
      customer: { toUpsert: { email: "buyer@example.com", firstName: "Alex", lastName: "Buyer" } },
      financialStatus: "PAID",
      test: true, // a Stripe TEST payment makes a Shopify TEST order
      tags: ["builder", "variant-version-b", "multi-address", "MA-1001", "MA-1001-3", "multi-test"],
      shippingAddress: { firstName: "Pat", lastName: "Lee", provinceCode: "TX" },
      transactions: [
        {
          kind: "SALE",
          status: "SUCCESS",
          gateway: "Stripe (builder group order)",
          authorizationCode: paid.stripe_payment_intent,
          amountSet: { shopMoney: { amount: "56.27", currencyCode: "USD" } },
          test: true,
        },
      ],
    });
    expect(third.order.customAttributes).toContainEqual({ key: "_groupRef", value: "MA-1001" });
    expect(third.order.customAttributes).toContainEqual({ key: "_groupPiece", value: "3 of 5" });
    expect(third.order.customAttributes).toContainEqual({ key: "_phDistinctId", value: "ph-1" });
    expect(third.order.customAttributes).toContainEqual({ key: "_stripePaymentIntent", value: paid.stripe_payment_intent });
    expect(third.order).not.toHaveProperty("note");
    expect(third.order.lineItems).toHaveLength(2);
    expect(third.order.lineItems[0]).toMatchObject({
      variantId: "gid://shopify/ProductVariant/1001",
      quantity: 1,
      requiresShipping: true,
      priceSet: { shopMoney: { amount: "36.99", currencyCode: "USD" } },
      taxLines: [{ title: "Texas Sales Tax", rate: "0.0825", priceSet: { shopMoney: { amount: "3.05", currencyCode: "USD" } } }],
    });
    expect(third.order.lineItems[0].properties).toContainEqual({ name: "_carrier", value: "fedex" });
    expect(third.order.lineItems[0].properties).toContainEqual({ name: "_requestedDate", value: "2026-12-15" });
    expect(third.order.lineItems[0].properties).toContainEqual({ name: "_addons", value: "Double Candy" });
    expect(third.order.lineItems[1]).toMatchObject({ variantId: "gid://shopify/ProductVariant/2001", requiresShipping: false });
    expect(third.order.shippingLines).toEqual([
      {
        title: "Guaranteed delivery on your selected dates",
        priceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
        taxLines: [{ title: "Texas Sales Tax", rate: "0.0825", priceSet: { shopMoney: { amount: "0.83", currencyCode: "USD" } } }],
      },
    ]);
    // a recipient where no tax is collected: no tax lines at all
    const second = f.shopify.orders[1].vars.order;
    expect(second.shippingLines[0]).toEqual({
      title: "USPS First Class — arrives around your selected dates",
      priceSet: { shopMoney: { amount: "6.50", currencyCode: "USD" } },
    });
    expect(second.lineItems[0]).not.toHaveProperty("taxLines");
    expect(second.lineItems[0].properties).toContainEqual({ name: "_carrier", value: "usps" });

    // the orders' totals are the payment, to the cent
    const cents = (s: string) => Math.round(Number(s) * 100);
    expect(f.shopify.orders.reduce((s, o) => s + cents(o.vars.order.transactions[0].amountSet.shopMoney.amount), 0)).toBe(FIVE_TOTAL);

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
    expect(f.shopify.orders).toHaveLength(5);
    expect(f.shopify.createCalls).toHaveLength(5);
    expect(f.mail.sent).toHaveLength(1);
    expect(f.stripe.taxTxns).toHaveLength(5);
  });

  it("order 3 of 5 fails: the others are made, the answer asks Stripe to call again, and the retry makes only the missing one", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.shopify.script("MA-1001-3", "refuse");
    const first = await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(first).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(await statuses(cart.id)).toEqual(["created", "created", "failed", "created", "created"]);
    expect(f.shopify.orders).toHaveLength(4);
    expect(f.mail.sent).toHaveLength(1); // the buyer has the receipt regardless
    const before = f.shopify.createCalls.length;

    // a retry seconds later leaves it alone (a short outage mustn't burn every try)…
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: false, retryLater: true, created: 0 });
    expect(f.shopify.createCalls.length).toBe(before);
    later(RETRY_GAP_MS + 1000);
    const again = await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(again).toEqual({ status: 200, outcome: "complete" });
    expect(f.shopify.createCalls.length - before).toBe(1);
    expect(f.shopify.orders).toHaveLength(5);
    expect(f.shopify.orders[4].tags).toContain("MA-1001-3");
    expect(f.mail.sent).toHaveLength(1);
  });

  it("no answer from Shopify, but the order WAS made: the retry waits, then finds it — never a second order", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.shopify.script("MA-1001-2", "lost-made");
    await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(await statuses(cart.id)).toEqual(["created", "unknown", "created", "created", "created"]);
    expect(f.shopify.orders).toHaveLength(5); // Shopify holds it; we don't know yet

    // retries inside ten minutes leave it alone (Shopify's search may not show it yet)
    later(UNKNOWN_WAIT_MS - 1000);
    const calls = f.shopify.createCalls.length;
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: false, retryLater: true, created: 0 });
    expect(await settleCart(db, cart.id, { force: true })).toMatchObject({ complete: false, created: 0 });
    expect(f.shopify.createCalls.length).toBe(calls);

    later(2000);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true, created: 1 });
    expect(f.shopify.createCalls.length).toBe(calls); // found, not created
    expect(f.shopify.orders).toHaveLength(5);
    const g2 = (await giftsOf(db, cart.id))[1];
    expect(g2.order_id).toBe(f.shopify.orders.find((o) => o.tags.includes("MA-1001-2"))!.id);
  });

  it("no answer and nothing made: after the wait the retry looks, finds nothing, and creates it once", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId);
    f.shopify.script("MA-1001-4", "lost-not-made");
    await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(f.shopify.orders).toHaveLength(4);
    later(UNKNOWN_WAIT_MS + 1000);
    await Promise.all([settleCart(db, cart.id), settleCart(db, cart.id), settleCart(db, cart.id)]);
    expect(f.shopify.orders).toHaveLength(5);
    expect(f.shopify.orders.filter((o) => o.tags.includes("MA-1001-4"))).toHaveLength(1);
  });

  it("a server that died mid-create is picked up after the wait, by looking first", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await recordPayment(db, await f.stripe.retrieveSession(sessionId), "test");
    // the order exists in Shopify, but our row never heard: it still says "creating"
    const row = (await giftsOf(db, cart.id))[0];
    if (row.order_input.kind !== "shopify") throw new Error("expected the Shopify route");
    const { orderCreateVariables } = await import("@/lib/multi/shopify-orders");
    await f.shopify.createOrder(orderCreateVariables(row.order_input.order, { email: "buyer@example.com", name: null }, { paymentIntent: "pi", livemode: false }));
    await db.query(`update builder_multi_gifts set order_status = 'creating', order_attempts = 1, order_claimed_at = $2 where id = $1`, [row.id, new Date().toISOString()]);
    expect(await settleCart(db, cart.id)).toMatchObject({ created: 0 });
    later(UNKNOWN_WAIT_MS + 1000);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true, created: 1 });
    expect(f.shopify.orders).toHaveLength(1);
  });

  it("Shopify down for good: stops after a fixed number of tries, stays on the staff list, and a staff retry still works", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    f.shopify.script("MA-1001-1", ...Array(MAX_AUTO_ATTEMPTS).fill("refuse"));
    let last = await handleStripeEvent(db, completed(sessionId, cart.id));
    for (let i = 1; i < MAX_AUTO_ATTEMPTS; i++) {
      later(RETRY_GAP_MS + 1000);
      last = await handleStripeEvent(db, completed(sessionId, cart.id));
    }
    // out of automatic tries: Stripe is told "done" (no endless redelivery); a person takes over
    expect(last).toEqual({ status: 200, outcome: "incomplete, needs staff" });
    expect(await settleCart(db, cart.id)).toEqual({ complete: false, retryLater: false, created: 0 });
    expect(f.shopify.createCalls).toHaveLength(MAX_AUTO_ATTEMPTS);
    expect(await settleCart(db, cart.id, { force: true })).toMatchObject({ complete: true, created: 1 });
    expect(f.shopify.orders).toHaveLength(1);
  });

  it("a payment that doesn't match the cart's total is marked paid, flagged, and makes NO orders", async () => {
    const { cart, sessionId } = await atStripe();
    f.stripe.pay(sessionId, { amount_total: FIVE_TOTAL - 500 });
    const r = await handleStripeEvent(db, completed(sessionId, cart.id));
    expect(r).toEqual({ status: 200, outcome: "paid, needs review" });
    const after = (await cartById(db, cart.id))!;
    expect(after.status).toBe("paid");
    expect(after.needs_review).toMatch(/took 24349 cents but the cart total is 24849/);
    await settleCart(db, cart.id, { force: true });
    await sweep(db);
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
  });

  it("events that aren't about our carts are acknowledged and ignored", async () => {
    const { cart, sessionId } = await atStripe();
    // another app's Checkout on the same Stripe account
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: "cs_other", client_reference_id: "org_123", payment_status: "paid" }))).toEqual({ status: 200, outcome: "not ours" });
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: "cs_other", client_reference_id: null }))).toEqual({ status: 200, outcome: "not ours" });
    expect(await handleStripeEvent(db, event("invoice.paid", { id: "in_1" }))).toEqual({ status: 200, outcome: "ignored" });
    // someone else's PAID session pointing at our cart's id: not the cart's own session → nothing
    const other = await f.stripe.createSession({ cartId: "mc_other", ref: "x", email: "x@example.com", successUrl: "", cancelUrl: "", expiresAt: 0, items: [{ name: "x", cents: 100 }] });
    f.stripe.pay(other.id, { client_reference_id: cart.id });
    expect(await handleStripeEvent(db, event("checkout.session.completed", { id: other.id, client_reference_id: cart.id }))).toEqual({ status: 200, outcome: "not ours" });
    expect((await cartById(db, cart.id))!.status).toBe("awaiting_payment");
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(sessionId).toBeTruthy();
  });

  it("the page expiring closes the cart; paying a cart we had marked expired still gets its orders", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    expect(await handleStripeEvent(db, event("checkout.session.expired", { id: sessionId, client_reference_id: cart.id }))).toEqual({ status: 200, outcome: "expired" });
    expect((await cartById(db, cart.id))!.status).toBe("expired");
    // (can't happen at Stripe once expired — but if money ever arrives, it is honoured)
    f.stripe.pay(sessionId);
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 200, outcome: "complete" });
    expect(f.shopify.orders).toHaveLength(1);
  });

  it("no webhook at all: the buyer's confirmation page finds the payment and finishes the cart", async () => {
    const { cart, sessionId, token } = await atStripe([FIVE[0], FIVE[1]], 5087 + 4349);
    expect((await cartStatus(db, token, { nudge: true }))!.status).toBe("awaiting_payment");
    f.stripe.pay(sessionId);
    // a plain read doesn't act
    expect((await cartStatus(db, token, { nudge: false }))!.status).toBe("awaiting_payment");
    const seen = (await cartStatus(db, token, { nudge: true }))!;
    expect(seen.status).toBe("paid");
    expect(seen.gifts.map((g) => g.placed)).toEqual([true, true]);
    expect(seen.gifts[0]).toMatchObject({ name: "Sam Rivera", where: "Austin, TX", taxCents: 388, totalCents: 5087, carrier: "FedEx" });
    expect(seen.totalCents).toBe(9436);
    expect(seen.payUrl).toBeNull();
    expect(await cartStatus(db, "x".repeat(32), { nudge: true })).toBeNull();
    expect(await cartStatus(db, "bad token", { nudge: true })).toBeNull();
    expect(cart.id).toBeTruthy();
  });

  it("no webhook and no visit: the sweep finds the payment", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    expect(await sweep(db)).toMatchObject({ checked: 0 }); // too fresh to bother Stripe
    later(11 * 60_000);
    expect(await sweep(db)).toMatchObject({ checked: 1, settled: 1 });
    expect((await cartById(db, cart.id))!.status).toBe("paid");
    expect(f.shopify.orders).toHaveLength(1);
  });

  it("the sweep retries unfinished paid carts and deletes week-old unpaid ones (and only those)", async () => {
    const paid = await atStripe([FIVE[0]], 5087);
    const abandoned = await atStripe([FIVE[1]], 4349);
    f.stripe.pay(paid.sessionId);
    f.shopify.script("MA-1001-1", "refuse");
    await handleStripeEvent(db, completed(paid.sessionId, paid.cart.id));
    later(RETRY_GAP_MS + 1000);
    expect(await sweep(db)).toMatchObject({ settled: 1, incomplete: 0, purged: 0 });
    later(8 * 24 * 60 * 60_000);
    f.stripe.sessions.get(abandoned.sessionId)!.status = "expired"; // Stripe closed the page long ago
    expect(await sweep(db)).toMatchObject({ purged: 1 });
    expect(await cartById(db, abandoned.cart.id)).toBeNull();
    expect((await db.query("select 1 from builder_multi_gifts where cart_id = $1", [abandoned.cart.id])).rows).toHaveLength(0);
    expect((await cartById(db, paid.cart.id))!.status).toBe("paid");
    expect(await giftsOf(db, paid.cart.id)).toHaveLength(1);
  });

  it("the receipt: a refusal is retried with a new key, a lost send with the same key; never two receipts", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    f.mail.fail = "refuse";
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(f.shopify.orders).toHaveLength(1); // the order doesn't wait on the email
    expect((await cartById(db, cart.id))!.receipt_status).toBe("failed");
    f.mail.fail = null;
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: false, retryLater: true }); // too soon
    later(RETRY_GAP_MS + 1000);
    expect(await settleCart(db, cart.id)).toMatchObject({ complete: true });
    expect(f.mail.sent.map((s) => s.key)).toEqual([`ma-receipt-${cart.id}-r2`]);
    await settleCart(db, cart.id);
    expect(f.mail.sent).toHaveLength(1);
  });

  it("the tax record failing never blocks orders; it is retried and reported", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    f.stripe.failTaxTxn = true;
    expect(await handleStripeEvent(db, completed(sessionId, cart.id))).toEqual({ status: 500, outcome: "incomplete, retry" });
    expect(f.shopify.orders).toHaveLength(1);
    const g = (await giftsOf(db, cart.id))[0];
    expect(g).toMatchObject({ tax_txn_status: "failed", tax_txn_error: "tax down" });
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
    expect(cartProgress(c, [{ ...g[0], order_status: "unknown" }])).toEqual({ complete: false, retryLater: true });
  });

  it("a dispute, and a refund made in Stripe's own dashboard, put the cart in front of a person", async () => {
    const { cart, sessionId } = await atStripe([FIVE[0]], 5087);
    f.stripe.pay(sessionId);
    await handleStripeEvent(db, completed(sessionId, cart.id));
    const pi = (await cartById(db, cart.id))!.stripe_payment_intent;
    expect(await handleStripeEvent(db, event("charge.refunded", { id: "ch_1", payment_intent: pi, amount_refunded: 1000 }))).toEqual({ status: 200, outcome: "refund outside staff page" });
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/refund was made in Stripe directly/);
    expect(await handleStripeEvent(db, event("charge.dispute.created", { id: "dp_1", payment_intent: pi }))).toEqual({ status: 200, outcome: "dispute" });
    expect(await handleStripeEvent(db, event("charge.refunded", { id: "ch_9", payment_intent: "pi_someone_else", amount_refunded: 5 }))).toEqual({ status: 200, outcome: "not ours" });
  });
});
