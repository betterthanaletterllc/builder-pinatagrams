import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { CHARGE_LINK_HOURS, MAX_CHARGE_CENTS } from "@/lib/multi/charge";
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
  reason: "New delivery date",
  requestedBy: "staff@example.com",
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

describe("a charge Paper asks for", () => {
  it("is refused (422) while PAPER_CHARGES is off; nothing charged", async () => {
    await paidCart();
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(422);
    expect(String(r.body?.error)).toMatch(/switched off/);
    expect(f.stripe.charges).toEqual([]);
  });

  it("charges the saved card off-session, answers charged, sends a receipt", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    const r = await handlePaperNotice(db, request());
    expect(r).toMatchObject({ status: 200, body: { result: "charged", amountCents: 1200 } });
    expect(f.stripe.charges).toHaveLength(1);
    const c = f.stripe.charges[0];
    expect(c).toMatchObject({ customer: cart.stripe_customer, paymentMethod: cart.stripe_payment_method, cents: 1200 });
    expect(c.meta).toMatchObject({ paper_event: "charge-evt-1", unit_ref: "MA-1001-1", cart_ref: "MA-1001" });
    expect(r.body?.chargeId).toBe((await charges())[0].payment_intent);
    expect(unknownTop(chargeParams(c), "/v1/payment_intents")).toEqual([]);
    const mail = f.mail.sent.at(-1)!;
    expect(mail.to).toBe("buyer@example.com");
    expect(mail.mail.subject).toBe("Receipt for a change to your Piñatagrams order MA-1001");
    expect(mail.mail.text).toContain("$12.00");
    expect(mail.mail.text).toContain("New delivery date");
    expect((await charges())[0]).toMatchObject({ status: "charged", receipt_status: "sent" });
  });

  it("the same eventId again never charges twice (already_charged, same charge id)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    const first = await handlePaperNotice(db, request());
    const again = await handlePaperNotice(db, request());
    expect(again).toMatchObject({ status: 200, body: { result: "already_charged", chargeId: first.body?.chargeId, amountCents: 1200 } });
    expect(f.stripe.charges).toHaveLength(1);
    expect(f.mail.sent.filter((m) => m.mail.subject.startsWith("Receipt for a change"))).toHaveLength(1);
  });

  it("an eventId reused for another amount or piñata is refused", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    await handlePaperNotice(db, request());
    expect((await handlePaperNotice(db, request({ amountCents: 1300 }))).status).toBe(422);
    expect((await handlePaperNotice(db, request({ unitRef: "MA-1001-2" }))).status).toBe(422);
    expect(f.stripe.charges).toHaveLength(1);
  });

  it("refuses what it shouldn't charge: unknown piñata, bad or too big an amount, a refunded piñata, a dispute", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    const no = async (over: Partial<PaperNotice>) => {
      const r = await handlePaperNotice(db, request({ eventId: `e-${Math.random()}`, ...over }));
      expect(r.status).toBe(422);
      expect(String(r.body?.error).length).toBeLessThanOrEqual(300);
      return String(r.body?.error);
    };
    expect(await no({ unitRef: "MA-9999-1", reference: "MA-9999" })).toMatch(/No paid builder piñata/);
    expect(await no({ amountCents: 0 })).toMatch(/whole number of cents/);
    expect(await no({ amountCents: null })).toMatch(/whole number of cents/);
    expect(await no({ amountCents: MAX_CHARGE_CENTS + 1 })).toMatch(/directly/);
    await db.query(`update builder_multi_gifts set refund_status = 'refunded' where ref = 'MA-1001-2'`);
    expect(await no({ unitRef: "MA-1001-2" })).toMatch(/refunded/);
    await db.query(`insert into builder_multi_log (cart_id, actor, action, at) values ($1, 'stripe', 'dispute', now())`, [cart.id]);
    expect(await no({})).toMatch(/dispute/);
    expect(f.stripe.charges).toEqual([]);
  });

  it("a declined card: the buyer is emailed a payment page, Paper hears needs_customer_action with the link", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    const cart = await paidCart();
    f.stripe.chargeMode = "decline";
    const r = await handlePaperNotice(db, request());
    expect(r).toMatchObject({ status: 200, body: { result: "needs_customer_action", amountCents: 1200 } });
    const url = String(r.body?.paymentUrl);
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const input = f.stripe.chargeSessionInputs[0];
    expect(input).toMatchObject({ cents: 1200, customer: cart.stripe_customer });
    expect(input.expiresAt).toBe(Math.floor(NOW.getTime() / 1000) + CHARGE_LINK_HOURS * 3600);
    expect(unknownTop(chargeSessionParams(input) as Record<string, unknown>, "/v1/checkout/sessions")).toEqual([]);
    const mail = f.mail.sent.at(-1)!;
    expect(mail.mail.subject).toBe("Payment needed for a change to your Piñatagrams order MA-1001");
    expect(mail.mail.text).toContain(url);
    // asked again: the same link, no new charge attempt that could double up
    const again = await handlePaperNotice(db, request());
    expect(again.body).toMatchObject({ result: "needs_customer_action", paymentUrl: url });
    expect(f.stripe.charges).toHaveLength(1);
  });

  it("the bank wanting the buyer (authentication) goes the same way", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "auth";
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "needs_customer_action" });
  });

  it("no saved card (the switch was off at Pay): a payment page straight away", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart(false);
    const r = await handlePaperNotice(db, request());
    expect(r.body).toMatchObject({ result: "needs_customer_action" });
    expect(f.stripe.charges).toEqual([]);
    expect(f.stripe.chargeSessionInputs[0]).toMatchObject({ customer: null, email: "buyer@example.com" });
  });

  it("the link paid: Stripe's webhook marks it charged, a receipt goes, and Paper's next ask hears already_charged", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "decline";
    const r = await handlePaperNotice(db, request());
    const sid = [...f.stripe.sessions.keys()].at(-1)!;
    f.stripe.pay(sid);
    const w = await handleStripeEvent(db, {
      id: "evt_link_paid", type: "checkout.session.completed", created: 0, livemode: false,
      data: { object: { id: sid, client_reference_id: (await charges())[0].id } },
    });
    expect(w.outcome).toBe("change payment: charged");
    expect((await charges())[0]).toMatchObject({ status: "charged", receipt_status: "sent" });
    const again = await handlePaperNotice(db, request());
    expect(again.body).toMatchObject({ result: "already_charged", amountCents: 1200 });
    expect(r.body?.result).toBe("needs_customer_action");
  });

  it("Stripe not answering: 503 (not known), and the retry uses the same key, so it charges once", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "down";
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(503);
    expect((await charges())[0]).toMatchObject({ status: "charging" });
    // asked again at once: under way
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    vi.setSystemTime(NOW.getTime() + 3 * 60_000);
    f.stripe.chargeMode = "ok";
    const later = await handlePaperNotice(db, request());
    expect(later.body).toMatchObject({ result: "charged" });
    expect(new Set(f.stripe.charges.map((c) => c.key)).size).toBe(1);
  });

  it("a charge cut off for more than 23 hours stops for a person (a new try could charge twice)", async () => {
    vi.stubEnv("PAPER_CHARGES", "on");
    await paidCart();
    f.stripe.chargeMode = "down";
    await handlePaperNotice(db, request());
    vi.setSystemTime(NOW.getTime() + 24 * 3600_000);
    f.stripe.chargeMode = "ok";
    const r = await handlePaperNotice(db, request());
    expect(r.status).toBe(422);
    expect(String(r.body?.error)).toMatch(/check Stripe/);
    expect(f.stripe.charges).toEqual([]);
  });

  it("arrives through Paper's signed webhook route like the refund requests", async () => {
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
      event: "unit.charge_requested", eventId: "charge-evt-9", reference: "MA-1001", unitRef: "MA-1001-1",
      paperOrderNumber: 5001, paperUnitNumber: 1, amountCents: 1500, reason: "Message change", requestedBy: "staff@example.com",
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
