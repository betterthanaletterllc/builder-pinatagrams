import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { CHARGE_LINK_HOURS } from "@/lib/multi/charge";
import { startMultiCheckout } from "@/lib/multi/checkout";
import { SAVE_CARD_CONSENT } from "@/lib/multi/config";
import type { Db } from "@/lib/multi/db";
import { signPaperNotice, type PaperNotice } from "@/lib/multi/paper";
import { handlePaperNotice } from "@/lib/multi/paper-notice";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById } from "@/lib/multi/store";
import { chargeParams, chargeSessionParams, sessionParams, type SessionInput } from "@/lib/multi/stripe";
import { handleStripeEvent } from "@/lib/multi/webhook";
import type { CartRow } from "@/lib/multi/types";
import spec from "../fixtures/stripe-request-params.json";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Phase 3: Stripe's page saves the card for later changes
 * (SAVE_CARD_FOR_CHANGES), and Paper's unit.charge_requested charges it
 * off-session (PAPER_CHARGES): idempotent on eventId; charged /
 * needs_customer_action (a payment link emailed) / 422; a receipt.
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
async function paidCart(save = true) {
  vi.stubEnv("SAVE_CARD_FOR_CHANGES", save ? "on" : "");
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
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
  return cart;
}

const request = (over: Partial<PaperNotice> = {}): PaperNotice => ({
  event: "unit.charge_requested",
  eventId: "charge-evt-1",
  reference: "MA-1001",
  unitRef: "MA-1001-1",
  carrier: "",
  trackingNumber: "",
  trackingUrl: "",
  shippedAt: "",
  amountCents: 1200,
  kind: "shipping_upgrade",
  description: "Upgrade to FedEx 2Day for the piñata to Austin, TX",
  reason: "staff words: buyer called",
  requestedBy: "staff@example.com",
  rawEventId: over.eventId ?? "charge-evt-1",
  ...over,
});
const charges = async () => (await db.query<Record<string, unknown>>("select * from builder_multi_charges order by created_at")).rows;
const schemas = spec as unknown as Record<string, Record<string, unknown>>;
const unknownTop = (params: Record<string, unknown>, endpoint: string) => Object.keys(params).filter((k) => !(k in schemas[endpoint]));

describe("the card saved for later changes", () => {
  it("off: Stripe's page is exactly as before (no customer, no off-session use, no consent line)", async () => {
    const cart = await paidCart(false);
    const s = f.stripe.sessions.get(cart.stripe_session_id!)!;
    const p = sessionParams(s.input) as Record<string, unknown>;
    expect(p.customer_creation).toBeUndefined();
    expect(p.custom_text).toBeUndefined();
    expect((p.payment_intent_data as Record<string, unknown>).setup_future_usage).toBeUndefined();
    expect(cart.save_card).toBe(false);
    expect(cart.stripe_payment_method).toBeNull();
  });

  it("on: Stripe keeps the card for off-session use, with the plain consent line; the cart records which card", async () => {
    const cart = await paidCart(true);
    const s = f.stripe.sessions.get(cart.stripe_session_id!)!;
    const p = sessionParams(s.input) as Record<string, unknown>;
    expect(p.customer_creation).toBe("always");
    expect((p.payment_intent_data as Record<string, unknown>).setup_future_usage).toBe("off_session");
    expect(p.custom_text).toEqual({ after_submit: { message: "We may charge this card for changes you ask us to make to this order." } });
    expect(SAVE_CARD_CONSENT).toBe("We may charge this card for changes you ask us to make to this order.");
    expect(unknownTop(p, "/v1/checkout/sessions")).toEqual([]);
    expect(cart.save_card).toBe(true);
    expect(cart.stripe_customer).toMatch(/^cus_test_/);
    expect(cart.stripe_payment_method).toMatch(/^pm_test_/);
  });

  it("a single cart with the card saved carries both lines on Stripe's page", () => {
    const p = sessionParams({ kind: "single", saveCard: true, email: "", cartId: "c", ref: "MA-1", successUrl: "s", cancelUrl: "c", expiresAt: 1, items: [] } as SessionInput);
    expect(Object.keys(p.custom_text as object).sort()).toEqual(["after_submit", "submit"]);
  });

  it("the switch is decided at Pay: flipping it later doesn't change a cart already made", async () => {
    vi.stubEnv("SAVE_CARD_FOR_CHANGES", "on");
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
      email: "buyer@example.com", clientKey: "fixed-client-key-0001", expectedTotalCents: 4871 + 4499,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    vi.stubEnv("SAVE_CARD_FOR_CHANGES", "");
    const again = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
      email: "buyer@example.com", clientKey: "fixed-client-key-0001", expectedTotalCents: 4871 + 4499,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    expect(again.ok && again.url).toBe(r.url);
    expect((await db.query<CartRow>("select * from builder_multi_carts")).rows[0].save_card).toBe(true);
  });
});

describe("a charge Paper asks for (paper-next docs/channel-charges.md, a82d795)", () => {
  // The fixtures' first piñata goes to Texas: a non-shipping change is taxed
  // as the piñata, a shipping upgrade as shipping (the fake's TX rates).
  it("is refused (422) while PAPER_CHARGES is off; nothing charged", async () => {
    await paidCart();
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(422);
    expect(String(r.body?.error)).toMatch(/switched off/);
    expect(f.stripe.charges).toEqual([]);
  });

  it("charges the saved card off-session for the amount plus sales tax, answers charged with taxCents, sends a receipt", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(200);
    const body = r.body as { result: string; chargeId: string; amountCents: number; taxCents: number };
    expect(body).toMatchObject({ result: "charged", amountCents: 1200 });
    expect(body.taxCents).toBeGreaterThan(0);
    expect(f.stripe.charges).toHaveLength(1);
    const c = f.stripe.charges[0];
    expect(c).toMatchObject({ customer: cart.stripe_customer, paymentMethod: cart.stripe_payment_method, cents: 1200 + body.taxCents });
    expect(c.meta).toMatchObject({ paper_event: "charge-evt-1", unit_ref: "MA-1001-1", cart_ref: "MA-1001" });
    // the buyer reads Paper's description; staff's reason stays with staff
    expect(c.description).toBe("Piñatagrams order MA-1001: Upgrade to FedEx 2Day for the piñata to Austin, TX");
    expect(body.chargeId).toBe((await charges())[0].payment_intent);
    expect(unknownTop(chargeParams(c), "/v1/payment_intents")).toEqual([]);
    const mail = f.mail.sent.at(-1)!;
    expect(mail.to).toBe("buyer@example.com");
    expect(mail.mail.subject).toBe("Receipt for a change to your Piñatagrams order MA-1001");
    expect(mail.mail.text).toContain(`(including $${(body.taxCents / 100).toFixed(2)} sales tax)`);
    expect(mail.mail.text).toContain("Upgrade to FedEx 2Day");
    expect(mail.mail.text).not.toContain("staff words");
    // the tax collected is recorded once in Stripe Tax
    expect(f.stripe.taxTxns.some((t) => t.reference.startsWith("MA-1001-1-chg-"))).toBe(true);
    expect((await charges())[0]).toMatchObject({ status: "charged", receipt_status: "sent", kind: "shipping_upgrade" });
  });

  it("a shipping upgrade is taxed as shipping; any other kind as the piñata (unknown kinds are 'other')", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    await handlePaperNotice(db, request());
    await handlePaperNotice(db, request({ eventId: "charge-evt-2", rawEventId: "charge-evt-2", kind: "gift_wrap" }));
    const [ship, other] = f.stripe.calcs.slice(-2).map((x) => x.input);
    expect(ship.shipping.amount).toBe(1200);
    expect(ship.lines[0].amount).toBe(0);
    expect(other.shipping.amount).toBe(0);
    expect(other.lines[0].amount).toBe(1200);
    expect((await charges()).map((x) => x.kind)).toEqual(["shipping_upgrade", "other"]);
  });

  it("no limit on the amount here: Paper applies its $500 two-person rule before it asks", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    expect((await handlePaperNotice(db, request({ amountCents: 80_000 }))).body).toMatchObject({ result: "charged", amountCents: 80_000 });
  });

  it("the same eventId again never charges twice (already_charged, same charge and amounts)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    const first = await handlePaperNotice(db, request());
    const again = await handlePaperNotice(db, request());
    expect(again.body).toEqual({ ...(first.body as object), result: "already_charged" });
    expect(f.stripe.charges).toHaveLength(1);
    expect(f.mail.sent.filter((m) => m.mail.subject.startsWith("Receipt for a change"))).toHaveLength(1);
  });

  it("an eventId reused for another amount or piñata: refused unless it was charged (then the charge made); no eventId is refused", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "decline";
    await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait" }));
    expect((await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait", amountCents: 1300 }))).status).toBe(422);
    expect((await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait", unitRef: "MA-1001-2" }))).status).toBe(422);
    f.stripe.chargeMode = "ok";
    const first = await handlePaperNotice(db, request());
    // A charge that went through is never refused (Paper's rule): it answers
    // with what was charged, whatever the repeat says.
    const odd = await handlePaperNotice(db, request({ amountCents: 1300, unitRef: "MA-1001-2" }));
    expect(odd.body).toEqual({ ...(first.body as object), result: "already_charged" });
    // no eventId: Paper's notices otherwise get a stand-in id; a charge never does
    expect((await handlePaperNotice(db, request({ eventId: "MA-1001-1:", rawEventId: "" }))).status).toBe(422);
    expect((await handlePaperNotice(db, request({ eventId: "x".repeat(201), rawEventId: "x".repeat(201) }))).status).toBe(422);
    expect(f.stripe.charges).toHaveLength(2); // the declined try and the one charge
  });

  it("refuses what it shouldn't charge: unknown piñata, a bad amount, a refunded piñata, a dispute", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    const no = async (over: Partial<PaperNotice>) => {
      const id = `e-${Math.random()}`;
      const r = await handlePaperNotice(db, request({ eventId: id, rawEventId: id, ...over }));
      expect(r.status).toBe(422);
      expect(String(r.body?.error).length).toBeLessThanOrEqual(300);
      return String(r.body?.error);
    };
    expect(await no({ unitRef: "MA-9999-1", reference: "MA-9999" })).toMatch(/No paid builder piñata/);
    expect(await no({ amountCents: 0 })).toMatch(/whole number of cents/);
    expect(await no({ amountCents: null })).toMatch(/whole number of cents/);
    await db.query(`update builder_multi_gifts set refund_status = 'refunded' where ref = 'MA-1001-2'`);
    expect(await no({ unitRef: "MA-1001-2" })).toMatch(/refunded/);
    await db.query(`insert into builder_multi_log (cart_id, actor, action, at) values ($1, 'stripe', 'dispute', now())`, [cart.id]);
    expect(await no({})).toMatch(/dispute/);
    expect(f.stripe.charges).toEqual([]);
  });

  it("a declined card: the buyer is emailed a payment page; Paper hears needs_customer_action with expiresAt and NO link", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    f.stripe.chargeMode = "decline";
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(200);
    const expiresAt = new Date(NOW.getTime() + CHARGE_LINK_HOURS * 3_600_000).toISOString();
    expect(r.body).toEqual({ result: "needs_customer_action", amountCents: 1200, expiresAt });
    const input = f.stripe.chargeSessionInputs[0];
    expect(input).toMatchObject({ customer: cart.stripe_customer, description: "Upgrade to FedEx 2Day for the piñata to Austin, TX" });
    expect(input.cents).toBe(f.stripe.charges[0].cents);
    expect(input.expiresAt).toBe(Math.floor(NOW.getTime() / 1000) + CHARGE_LINK_HOURS * 3600);
    expect(unknownTop(chargeSessionParams(input) as Record<string, unknown>, "/v1/checkout/sessions")).toEqual([]);
    const url = (await charges())[0].payment_url as string;
    const mail = f.mail.sent.at(-1)!;
    expect(mail.mail.subject).toBe("Payment needed for a change to your Piñatagrams order MA-1001");
    expect(mail.mail.text).toContain(url);
    expect(mail.mail.text).toContain("we couldn't charge your saved card");
    // asked again (Paper re-asks about hourly): the same answer, no new attempt, no new page
    vi.setSystemTime(NOW.getTime() + 60 * 60_000);
    expect((await handlePaperNotice(db, request())).body).toEqual({ result: "needs_customer_action", amountCents: 1200, expiresAt });
    expect(f.stripe.charges).toHaveLength(1);
    expect(f.stripe.chargeSessionInputs).toHaveLength(1);
  });

  it("the page closes unpaid: the next ask is 422 (ended without money)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "decline";
    await handlePaperNotice(db, request());
    const sid = (await charges())[0].link_session_id as string;
    f.stripe.sessions.get(sid)!.status = "expired";
    vi.setSystemTime(NOW.getTime() + 24 * 3_600_000);
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(422);
    expect(String(r.body?.error)).toMatch(/didn't pay/);
    expect((await handlePaperNotice(db, request())).status).toBe(422);
  });

  it("the bank wanting the buyer (authentication) goes the same way", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "auth";
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "needs_customer_action" });
  });

  it("no saved card (the switch was off at Pay): a payment page straight away, and the email doesn't mention a saved card", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart(false);
    const r = await handlePaperNotice(db, request());
    expect(r.body).toMatchObject({ result: "needs_customer_action" });
    expect(f.stripe.charges).toEqual([]);
    expect(f.stripe.chargeSessionInputs[0]).toMatchObject({ customer: null, email: "buyer@example.com" });
    expect(f.mail.sent.at(-1)!.mail.text).not.toMatch(/saved card/);
  });

  it("the link paid: Stripe's webhook marks it charged, a receipt goes, and Paper's next ask hears already_charged", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "decline";
    await handlePaperNotice(db, request());
    const row = (await charges())[0];
    f.stripe.pay(row.link_session_id as string);
    const w = await handleStripeEvent(db, {
      id: "evt_link_paid", type: "checkout.session.completed", created: 0, livemode: false,
      data: { object: { id: row.link_session_id, client_reference_id: row.id } },
    });
    expect(w.outcome).toBe("change payment: charged");
    expect((await charges())[0]).toMatchObject({ status: "charged", receipt_status: "sent" });
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "already_charged", amountCents: 1200 });
  });

  it("Stripe not answering: 503 (not known), and the retry uses the same key, so it charges once", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "down";
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    expect((await charges())[0]).toMatchObject({ status: "charging" });
    expect((await handlePaperNotice(db, request())).status).toBe(503); // under way
    vi.setSystemTime(NOW.getTime() + 3 * 60_000);
    f.stripe.chargeMode = "ok";
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "charged" });
    expect(new Set(f.stripe.charges.map((c) => c.key)).size).toBe(1);
  });

  it("any Stripe error that isn't a card decline is 'not known' (503) — never a payment page", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "invalid";
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    expect(f.stripe.chargeSessionInputs).toHaveLength(0);
  });

  it("still processing: 503, and the next ask READS that payment instead of asking Stripe to make it again", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "processing";
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    const pi = (await charges())[0].payment_intent as string;
    expect(pi).toBeTruthy();
    f.stripe.intents.get(pi)!.status = "succeeded";
    vi.setSystemTime(NOW.getTime() + 3 * 60_000);
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "charged", chargeId: pi });
    expect(f.stripe.charges).toHaveLength(1);
  });

  it("a charge cut off for more than 23 hours stops for a person (a new try could charge twice)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "down";
    await handlePaperNotice(db, request());
    vi.setSystemTime(NOW.getTime() + 24 * 3600_000);
    f.stripe.chargeMode = "ok";
    const r = await handlePaperNotice(db, request());
    // Not known is 503, never a refusal: the first try may have gone through.
    expect(r.status).toBe(503);
    expect(String(r.body?.error)).toMatch(/person is checking it in Stripe/);
    expect(f.stripe.charges).toEqual([]);
    expect((await charges())[0].status).toBe("charging");
    vi.stubEnv("MULTI_ALERT_EMAIL", "alerts@example.com");
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    expect(f.mail.sent.some((m) => /needs checking in Stripe/.test(m.mail.subject))).toBe(true);
  });

  it("a repeated eventId answers its stored state even with PAPER_CHARGES off; only a new one is refused", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    const done = await handlePaperNotice(db, request());
    f.stripe.chargeMode = "decline";
    const wait = await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait" }));
    expect(wait.body).toMatchObject({ result: "needs_customer_action" });
    f.stripe.chargeMode = "down";
    await handlePaperNotice(db, request({ eventId: "e-cut", rawEventId: "e-cut" }));
    const tries = f.stripe.charges.length;
    vi.stubEnv("PAPER_CHARGES", "");
    expect((await handlePaperNotice(db, request())).body).toEqual({ ...(done.body as object), result: "already_charged" });
    expect((await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait" }))).body).toEqual(wait.body);
    vi.setSystemTime(NOW.getTime() + 5 * 60_000);
    // cut off, switch now off: not tried again, and not refused
    expect((await handlePaperNotice(db, request({ eventId: "e-cut", rawEventId: "e-cut" }))).status).toBe(503);
    expect((await handlePaperNotice(db, request({ eventId: "e-new", rawEventId: "e-new" }))).status).toBe(422);
    expect(f.stripe.charges).toHaveLength(tries);
    // the waiting page is paid while off: the next ask says charged
    const sid = (await charges()).find((c) => c.event_id === "e-wait")!.link_session_id as string;
    const s = f.stripe.sessions.get(sid)!;
    Object.assign(s, { status: "complete", payment_status: "paid", payment_intent: "pi_paid_link" });
    expect((await handlePaperNotice(db, request({ eventId: "e-wait", rawEventId: "e-wait" }))).body).toMatchObject({ result: "already_charged", chargeId: "pi_paid_link" });
  });

  it("refunded while a cut-off charge is unclear: not tried again and not refused (a person checks)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "down";
    await handlePaperNotice(db, request());
    await db.query(`update builder_multi_gifts set refund_status = 'refunded' where ref = 'MA-1001-1'`);
    vi.setSystemTime(NOW.getTime() + 5 * 60_000);
    f.stripe.chargeMode = "ok";
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    expect(f.stripe.charges).toEqual([]);
  });

  it("refunded or disputed while a payment page waits: the page is closed and the request ends (422)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "decline";
    await handlePaperNotice(db, request());
    await db.query(`update builder_multi_gifts set refund_status = 'refunded' where ref = 'MA-1001-1'`);
    expect((await handlePaperNotice(db, request())).status).toBe(422);
    const sid = (await charges())[0].link_session_id as string;
    expect(f.stripe.sessions.get(sid)!.status).toBe("expired");
  });

  it("a dispute on a change's payment holds the order (no more charges or refunds from Paper)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    const first = await handlePaperNotice(db, request());
    const pi = (first.body as { chargeId: string }).chargeId;
    await handleStripeEvent(db, { id: "evt_dp", type: "charge.dispute.created", created: 0, livemode: false, data: { object: { payment_intent: pi } } });
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/dispute/);
    expect((await handlePaperNotice(db, request({ eventId: "e-9", rawEventId: "e-9" }))).status).toBe(422);
  });

  it("arrives through Paper's signed webhook route, with the contract's body", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const secret = "notify-secret-for-tests-0123456789abcdef";
    for (const [k, v] of Object.entries({
      BUILDER_DATABASE_URL: "postgres://user:pass@db.test/builder",
      STRIPE_SECRET_KEY: "sk_test_fake",
      PAPER_NOTIFY_SECRET: secret,
    })) vi.stubEnv(k, v);
    (await import("@/lib/multi/db")).setDbForTests(db);
    await paidCart();
    const raw = JSON.stringify({
      event: "unit.charge_requested", eventId: "7d0b8a51-2f3c-4e6d-9a8b-1c2d3e4f5a6b", reference: "MA-1001", unitRef: "MA-1001-1",
      paperOrderNumber: "MA-1001", paperUnitNumber: 1, amountCents: 1500, kind: "shipping_upgrade",
      description: "Upgrade to FedEx 2Day for the piñata to Austin, TX", reason: "Buyer called", requestedBy: "staff@example.com",
      requestedAt: NOW.toISOString(),
    });
    const { POST } = await import("@/app/api/webhooks/paper/route");
    const res = await POST(new Request(`https://${HOST}/api/webhooks/paper`, { method: "POST", headers: { "x-paper-signature": signPaperNotice(raw, secret) }, body: raw }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: "charged", amountCents: 1500 });
  });
});

describe("Stripe parameters (phase 3)", () => {
  it("the off-session charge and the change's payment page are cards only; the charge asks for no redirect", () => {
    const c = chargeParams({ customer: "cus_1", paymentMethod: "pm_1", cents: 100, key: "k", description: "d", meta: {} }) as Record<string, unknown>;
    expect(c.allowed_payment_method_types).toEqual(["card"]);
    expect(c.automatic_payment_methods).toEqual({ enabled: true, allow_redirects: "never" });
    expect(unknownTop(c, "/v1/payment_intents")).toEqual([]);
    const s = chargeSessionParams({ chargeId: "mch_1", customer: null, email: "a@example.com", name: "n", cents: 100, description: "d", successUrl: "s", cancelUrl: "c", expiresAt: 1, key: "k", meta: {} }) as Record<string, unknown>;
    expect(s.allowed_payment_method_types).toEqual(["card"]);
  });
});
