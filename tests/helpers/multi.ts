import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vi } from "vitest";
import type { Db } from "@/lib/multi/db";
import type { PaperCatalog, PaperDryRun, PaperIntakeBody, PaperIntakeResult, PaperPort, PaperUnitStatus } from "@/lib/multi/paper";
import { intakeProblem } from "@/lib/multi/paper-contract";
import type { MailPort, ReceiptEmail } from "@/lib/multi/receipt";
import type {
  CreateOutcome,
  CreatedOrder,
  OrderState,
  ShopifyOrdersPort,
  VariantInfo,
  orderCreateVariables,
} from "@/lib/multi/shopify-orders";
import {
  StripeError,
  type SessionInput,
  type StripePort,
  type StripeRefund,
  type StripePaymentIntent,
  type ChargeInput,
  type ChargeSessionInput,
  type StripeSession,
  type StripeTaxCalculation,
  type TaxCalculationInput,
} from "@/lib/multi/stripe";
import type { GiftInput } from "@/lib/multi/types";
import { ADDON_VARIANTS, ADDRESS_A, CUSTOM_GRAPHIC, CUSTOM_VARIANTS, FEDEX_DATE, HUB, LIBRARY_GRAPHIC } from "./fixtures";
import { artSha, fakeFetch, newWorld, type World } from "./harness";

/**
 * Everything the several-recipient cart talks to, faked in memory: a real
 * Postgres (in-process) with the real migration, and stand-ins for Stripe,
 * Paper Next, Shopify and the mailer that remember what they were asked.
 * No network.
 */

const MIGRATION = readFileSync(new URL("../../migrations/0001_multi_address.sql", import.meta.url), "utf8");

export async function freshDb(): Promise<{ db: Db; pg: PGlite }> {
  const pg = new PGlite();
  await pg.exec(MIGRATION);
  // Run it twice: the migration must be safe to repeat.
  await pg.exec(MIGRATION);
  const wrap = (q: { query: PGlite["query"] }): Db => ({
    query: async (sql, params) => ({ rows: (await q.query(sql, params as unknown[])).rows as never[] }),
    tx: () => {
      throw new Error("nested transaction");
    },
  });
  const db: Db = {
    ...wrap(pg),
    tx: (fn) => pg.transaction((tx) => fn(wrap(tx as unknown as { query: PGlite["query"] }))) as never,
  };
  return { db, pg };
}

export async function wipe(pg: PGlite): Promise<void> {
  await pg.exec(
    `truncate builder_multi_gifts, builder_multi_carts, builder_multi_events, builder_multi_log, builder_multi_tax_cache, builder_multi_redemptions, builder_pay_checkouts, builder_settings, builder_multi_charges;
     alter sequence builder_multi_ref_seq restart with 1001;`,
  );
}

/* --- Stripe ----------------------------------------------------------------- */

/** Made-up tax world: Texas taxes goods and shipping, California goods
 *  only, and the business isn't registered anywhere else. */
const RATES: Record<string, { name: string; goods: number; shipping: number }> = {
  TX: { name: "Texas", goods: 8.25, shipping: 8.25 },
  CA: { name: "California", goods: 7.25, shipping: 0 },
};

export class FakeStripe implements StripePort {
  calcs: { id: string; input: TaxCalculationInput }[] = [];
  sessions = new Map<string, StripeSession & { input: SessionInput }>();
  taxTxns: { id: string; calculation: string; reference: string }[] = [];
  reversals: { id: string; original: string; reference: string }[] = [];
  refunds: StripeRefund[] = [];
  refundKeys = new Map<string, StripeRefund>();
  down = false;
  failTaxTxn = false;
  failRefund = false;
  /** Phase 3: the payments behind sessions, and saved-card charges. */
  intents = new Map<string, StripePaymentIntent>();
  charges: ChargeInput[] = [];
  chargeKeys = new Map<string, StripePaymentIntent | StripeError>();
  /** What the bank does with the next off-session charge. */
  chargeMode: "ok" | "decline" | "auth" | "down" | "processing" | "invalid" = "ok";
  private n = 0;

  private check() {
    if (this.down) throw new StripeError("Stripe unreachable", 0, "unreachable", null);
  }

  async taxCalculation(input: TaxCalculationInput): Promise<StripeTaxCalculation> {
    this.check();
    if (input.address.postal_code === "00000") {
      throw new StripeError("bad location", 400, "customer_tax_location_invalid", "invalid_request_error");
    }
    const r = RATES[input.address.state];
    const tax = (amount: number, pct: number) => Math.round((amount * pct) / 100);
    const breakdown = (amount: number, pct: number) =>
      r
        ? [
            {
              amount: tax(amount, pct),
              jurisdiction: { display_name: r.name, level: "state", state: input.address.state },
              tax_rate_details: { display_name: "Sales Tax", percentage_decimal: String(pct) },
              taxability_reason: pct > 0 ? "standard_rated" : "product_exempt",
            },
          ]
        : [{ amount: 0, taxability_reason: "not_collecting" }];
    const lines = input.lines.map((l) => ({
      amount: l.amount,
      amount_tax: r ? tax(l.amount, r.goods) : 0,
      reference: l.reference,
      tax_breakdown: breakdown(l.amount, r?.goods ?? 0),
    }));
    const shipTax = r ? tax(input.shipping.amount, r.shipping) : 0;
    const total = lines.reduce((s, l) => s + l.amount_tax, 0) + shipTax;
    const goods = input.lines.reduce((s, l) => s + l.amount, 0) + input.shipping.amount;
    const id = `taxcalc_${++this.n}`;
    this.calcs.push({ id, input });
    return {
      id,
      amount_total: goods + total,
      tax_amount_exclusive: total,
      tax_amount_inclusive: 0,
      tax_breakdown: [{ amount: total, taxability_reason: r ? "standard_rated" : "not_collecting" }],
      line_items: { data: lines },
      shipping_cost: {
        amount: input.shipping.amount,
        amount_tax: shipTax,
        tax_breakdown: breakdown(input.shipping.amount, r?.shipping ?? 0),
      },
    };
  }

  async createSession(input: SessionInput): Promise<StripeSession> {
    this.check();
    // Stripe's idempotency key (ma-cs-<cart id>): the same cart → the same page.
    const existing = [...this.sessions.values()].find((s) => s.input.cartId === input.cartId);
    if (existing) return existing;
    const id = `cs_test_${++this.n}`;
    const s = {
      id,
      url: `https://checkout.stripe.test/${id}`,
      status: "open" as const,
      payment_status: "unpaid" as const,
      payment_intent: null,
      amount_total: input.items.reduce((sum, i) => sum + i.cents, 0),
      currency: "usd",
      client_reference_id: input.cartId,
      livemode: false,
      expires_at: input.expiresAt,
      customer_details: null,
      metadata: { cart_id: input.cartId, cart_ref: input.ref },
      input,
    };
    this.sessions.set(id, s);
    return s;
  }

  /** The buyer pays on Stripe's page. */
  pay(sessionId: string, over: Partial<StripeSession> = {}): StripeSession {
    const s = this.sessions.get(sessionId)!;
    Object.assign(s, {
      status: "complete",
      payment_status: "paid",
      payment_intent: `pi_test_${sessionId.slice(8)}`,
      customer_details: { email: s.input.email, name: "Alex Buyer" },
      url: null,
      ...over,
    });
    const pi = String(s.payment_intent);
    const saved = (s.input as SessionInput).saveCard === true;
    this.intents.set(pi, {
      id: pi,
      status: "succeeded",
      amount: s.amount_total ?? 0,
      customer: saved ? `cus_test_${sessionId.slice(8)}` : null,
      payment_method: `pm_test_${sessionId.slice(8)}`,
      setup_future_usage: saved ? "off_session" : null,
    });
    return s;
  }

  async retrieveSession(id: string): Promise<StripeSession> {
    this.check();
    const s = this.sessions.get(id);
    if (!s) throw new StripeError("No such session", 404, "resource_missing", "invalid_request_error");
    return s;
  }

  async expireSession(id: string): Promise<StripeSession> {
    this.check();
    const s = this.sessions.get(id)!;
    if (s.status !== "open") {
      throw new StripeError("Only open sessions can be expired", 400, null, "invalid_request_error");
    }
    s.status = "expired";
    s.url = null;
    return s;
  }

  async taxTransaction(calculation: string, reference: string) {
    this.check();
    if (this.failTaxTxn) throw new StripeError("tax down", 500, null, "api_error");
    if (this.taxTxns.some((t) => t.calculation === calculation || t.reference === reference)) {
      throw new StripeError("already used", 400, "resource_already_exists", "invalid_request_error");
    }
    const t = { id: `tax_${++this.n}`, calculation, reference };
    this.taxTxns.push(t);
    return t;
  }

  async taxReversal(original: string, reference: string) {
    this.check();
    const t = { id: `tax_rev_${++this.n}`, original, reference };
    this.reversals.push(t);
    return t;
  }

  async refund(input: { paymentIntent: string; cents: number; key: string; meta: Record<string, string> }) {
    this.check();
    if (this.failRefund) throw new StripeError("refund down", 500, null, "api_error");
    const again = this.refundKeys.get(input.key);
    if (again) return again;
    const r: StripeRefund & { payment_intent: string } = {
      id: `re_test_${++this.n}`,
      status: "succeeded",
      amount: input.cents,
      metadata: input.meta,
      payment_intent: input.paymentIntent,
    };
    this.refunds.push(r);
    this.refundKeys.set(input.key, r);
    return r;
  }

  async listRefunds(paymentIntent: string) {
    this.check();
    return this.refunds.filter((r) => (r as StripeRefund & { payment_intent: string }).payment_intent === paymentIntent);
  }

  async paymentIntent(id: string): Promise<StripePaymentIntent> {
    this.check();
    const pi = this.intents.get(id);
    if (!pi) throw new StripeError("No such payment_intent", 404, "resource_missing", "invalid_request_error");
    return pi;
  }

  async chargeSaved(input: ChargeInput): Promise<StripePaymentIntent> {
    // Stripe's idempotency key: the same key gets the first answer
    const again = this.chargeKeys.get(input.key);
    if (again instanceof StripeError) throw again;
    if (again) return again;
    if (this.chargeMode === "down") throw new StripeError("Stripe unreachable", 0, "unreachable", null);
    if (this.chargeMode === "invalid") throw new StripeError("Keys for idempotent requests can only be used with the same parameters", 400, "idempotency_error", "idempotency_error");
    this.check();
    this.charges.push(input);
    const id = `pi_charge_${++this.n}`;
    if (this.chargeMode === "decline" || this.chargeMode === "auth") {
      const e =
        this.chargeMode === "decline"
          ? new StripeError("Your card was declined.", 402, "card_declined", "card_error", id, "insufficient_funds")
          : new StripeError("Authentication required", 402, "authentication_required", "card_error", id, "authentication_required");
      this.chargeKeys.set(input.key, e);
      throw e;
    }
    const pi: StripePaymentIntent = {
      id,
      status: this.chargeMode === "processing" ? "processing" : "succeeded",
      amount: input.cents,
      customer: input.customer,
      payment_method: input.paymentMethod,
      setup_future_usage: null,
    };
    this.chargeKeys.set(input.key, pi);
    this.intents.set(pi.id, { ...pi });
    return pi;
  }

  chargeSessionInputs: ChargeSessionInput[] = [];
  async createChargeSession(input: ChargeSessionInput): Promise<StripeSession> {
    this.check();
    const existing = [...this.sessions.values()].find((s) => (s.input as unknown as { key?: string }).key === input.key);
    if (existing) return existing;
    this.chargeSessionInputs.push(input);
    const id = `cs_test_${++this.n}`;
    const s = {
      id,
      url: `https://checkout.stripe.test/${id}`,
      status: "open" as const,
      payment_status: "unpaid" as const,
      payment_intent: null,
      amount_total: input.cents,
      currency: "usd",
      client_reference_id: input.chargeId,
      livemode: false,
      expires_at: input.expiresAt,
      customer_details: null,
      metadata: { charge_id: input.chargeId },
      input: input as unknown as SessionInput,
    };
    this.sessions.set(id, s);
    return s;
  }
}

/* --- Shopify ------------------------------------------------------------------ */

type Vars = ReturnType<typeof orderCreateVariables>;
/** What Shopify does with the next create for a piñata's tag. */
export type CreateBehaviour =
  | "ok"
  | "refuse" // userErrors: nothing made
  | "lost-made" // no answer, but the order WAS made
  | "lost-not-made"; // no answer, nothing made

export class FakeShopify implements ShopifyOrdersPort {
  orders: (CreatedOrder & { vars: Vars; tags: string[]; cancelled: boolean; shipped: boolean; refundedCents: number })[] = [];
  createCalls: Vars[] = [];
  behaviour = new Map<string, CreateBehaviour[]>();
  unreachable = false;
  failCancel = false;
  failRecord = false;
  private n = 201800;

  /** Queue outcomes for one piñata's reference (default: ok). */
  script(giftRef: string, ...b: CreateBehaviour[]) {
    this.behaviour.set(giftRef, b);
  }

  async variantsBySku(addonSkus: string[]) {
    if (this.unreachable) return null;
    const out = new Map<string, VariantInfo>();
    for (const v of CUSTOM_VARIANTS) out.set(v.sku, { id: v.id, requiresShipping: true });
    for (const v of ADDON_VARIANTS) if (addonSkus.includes(v.sku)) out.set(v.sku, { id: v.id, requiresShipping: false });
    return out;
  }

  private make(vars: Vars): CreatedOrder {
    const order = {
      id: `gid://shopify/Order/${++this.n}`,
      name: `#${this.n}`,
      vars,
      tags: vars.order.tags,
      cancelled: false,
      shipped: false,
      refundedCents: 0,
    };
    this.orders.push(order);
    return order;
  }

  async createOrder(vars: Vars): Promise<CreateOutcome> {
    this.createCalls.push(vars);
    if (this.unreachable) return { ok: false, definite: false, error: "no answer from Shopify" };
    const ref = vars.order.tags.find((t) => /^MA-\d+-\d+$/.test(t))!;
    const next = this.behaviour.get(ref)?.shift() ?? "ok";
    if (next === "refuse") return { ok: false, definite: true, error: "lineItems.0: nope" };
    if (next === "lost-made") {
      this.make(vars);
      return { ok: false, definite: false, error: "no answer from Shopify: timeout" };
    }
    if (next === "lost-not-made") return { ok: false, definite: false, error: "no answer from Shopify: timeout" };
    const o = this.make(vars);
    return { ok: true, order: { id: o.id, name: o.name } };
  }

  async findByTag(tag: string) {
    if (this.unreachable) throw new Error("Shopify order lookup failed");
    const o = this.orders.find((x) => x.tags.includes(tag));
    return o ? { id: o.id, name: o.name } : null;
  }

  async orderState(orderId: string): Promise<OrderState | null> {
    if (this.unreachable) throw new Error("Shopify order read failed");
    const o = this.orders.find((x) => x.id === orderId);
    if (!o) return null;
    return {
      id: o.id,
      name: o.name,
      cancelled: o.cancelled,
      shipped: o.shipped,
      lineItems: o.vars.order.lineItems.map((_, i) => ({ id: `${o.id}/line/${i}`, quantity: 1 })),
      saleTransactionId: `${o.id}/txn/1`,
      refundedCents: o.refundedCents,
    };
  }

  async cancelOrder(orderId: string) {
    if (this.unreachable || this.failCancel) return { ok: false as const, error: "Shopify said no" };
    this.orders.find((x) => x.id === orderId)!.cancelled = true;
    return { ok: true as const };
  }

  async recordRefund(state: OrderState, cents: number) {
    if (this.unreachable || this.failRecord) return { ok: false as const, error: "Shopify said no" };
    this.orders.find((x) => x.id === state.id)!.refundedCents += cents;
    return { ok: true as const };
  }
}

/* --- Paper Next ---------------------------------------------------------------- */

/**
 * A stand-in for Paper Next's intake that behaves as its contract document
 * says (docs/overnight/intake-orders.md). The rules it applies to a request
 * are the builder's own statement of that document,
 * src/lib/multi/paper-contract — so what the tests accept is, rule for
 * rule, what the document accepts. It also does what the document says
 * about keys, references, statuses, cancelling and voided labels.
 */
type PaperUnitState = PaperUnitStatus & { paperUnitId: string };

export class FakePaper implements PaperPort {
  orders = new Map<string, { key: string; raw: string; body: PaperIntakeBody; orderId: string; units: PaperUnitState[] }>();
  intakeCalls: { body: PaperIntakeBody; key: string }[] = [];
  cancelCalls: string[] = [];
  /** down = no answer, nothing made; lost = no answer, but the order WAS
   *  made; refuse = a 4xx with `refusal`. */
  mode: "ok" | "down" | "lost" | "refuse" = "ok";
  refusal = { error: "A ZIP is five digits, or ZIP+4.", field: "units[1].recipient.zip" };
  statusDown = false;
  cancelDown = false;
  /** GET /api/intake/catalog: the bodies Paper knows and whether a FedEx
   *  piñata must carry a phone (false = Paper has a number of its own). */
  // (Paper's list is the hub catalog's bodyStyles[].sku without "CUSTOM-",
  // compared on letters only)
  bodies = ["CAMO", "CHONKY", "GOOGLY", "PINK UNICORN", "STANDARD"];
  // (false: the owner's set-up — the company number on every FedEx label)
  fedexNeedsRecipientPhone = false;
  /** catalog fedexPhoneWithoutRecipientPhone ("settings": the company's number is set) */
  fedexLabelPhone: "settings" | "shipstation" | null = "settings";
  catalogDown = false;
  catalogCalls = 0;
  /** POST ?dryRun=1: "down" = no answer; "refuse" = a 4xx with `refusal`. */
  dryRunMode: "ok" | "down" | "refuse" = "ok";
  /** Units Paper itself moves to USPS Priority as it takes the order (its
   *  "FedEx to a PO box goes USPS Priority" switch), with the reason given. */
  switchOnIntake: Record<string, { reason: string; reasonText: string; service?: string }> = {};
  dryRunCalls: PaperIntakeBody[] = [];
  private n = 0;

  private today() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  }
  private rules() {
    return { fedexNeedsPhone: this.fedexNeedsRecipientPhone, bodies: this.bodies };
  }

  async catalog(): Promise<PaperCatalog> {
    this.catalogCalls++;
    if (this.catalogDown) throw new Error("Paper answered HTTP 503");
    return {
      bodies: [...this.bodies],
      fedexNeedsRecipientPhone: this.fedexNeedsRecipientPhone,
      fedexLabelPhone: this.fedexLabelPhone,
      cacheSeconds: 300,
    };
  }

  /** Every check of the real call that needs nothing fetched; stores nothing. */
  async dryRun(body: PaperIntakeBody): Promise<PaperDryRun> {
    const parsed = JSON.parse(JSON.stringify(body)) as PaperIntakeBody;
    this.dryRunCalls.push(parsed);
    if (this.dryRunMode === "down") return { ok: false, refused: false, status: null, field: null, error: "no answer from Paper: timeout" };
    if (this.dryRunMode === "refuse") {
      return { ok: false, refused: true, status: 422, field: this.refusal.field, error: this.refusal.error };
    }
    const p = intakeProblem(parsed, { today: this.today(), nowMs: Date.now(), ...this.rules() });
    if (p) return { ok: false, refused: true, status: p.status, field: p.field, error: p.error };
    if (this.find(parsed.reference)) {
      return { ok: false, refused: true, status: 409, field: "reference", error: "That reference is already an order." };
    }
    return { ok: true };
  }

  /** "The same JSON content; key order does not matter." */
  private static canon(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(FakePaper.canon).join(",")}]`;
    if (v && typeof v === "object") {
      return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${FakePaper.canon((v as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(v);
  }

  async intake(body: PaperIntakeBody, key: string): Promise<PaperIntakeResult> {
    // as it travels: JSON, so what the fake sees is what the wire carries
    const wire = JSON.stringify(body);
    const parsed = JSON.parse(wire) as PaperIntakeBody;
    this.intakeCalls.push({ body: parsed, key });
    if (this.mode === "down") return { ok: false, refused: false, error: "no answer from Paper: timeout" };
    if (this.mode === "refuse") return { ok: false, refused: true, error: `${this.refusal.error} (${this.refusal.field})` };
    const raw = FakePaper.canon(parsed);
    const answer = (o: { orderId: string; units: PaperUnitState[] }): PaperIntakeResult => ({
      ok: true,
      orderId: o.orderId,
      units: o.units.map((u) => ({
        unitRef: u.unitRef,
        paperUnitId: u.paperUnitId,
        shipDay: u.shipDay,
        ...(this.switchOnIntake[u.unitRef] ? { carrierChanged: { service: "USPS Priority Mail", ...this.switchOnIntake[u.unitRef] } } : {}),
      })),
    });
    // "The same Idempotency-Key with the same body always gets the same
    // answer" — looked up before anything is checked again (a date may have
    // passed since).
    const sameKey = [...this.orders.values()].find((o) => o.key === key);
    if (sameKey) {
      return sameKey.raw === raw
        ? answer(sameKey)
        : { ok: false, refused: true, error: "This key was used for a different order." };
    }
    const p = intakeProblem(parsed, { key, today: this.today(), nowMs: Date.now(), ...this.rules() });
    if (p) return { ok: false, refused: true, error: `${p.error} (${p.field})` };
    if ([...this.orders.keys()].some((r) => r.toLowerCase() === parsed.reference.toLowerCase())) {
      return { ok: false, refused: true, error: "That reference is already an order. (reference)" };
    }
    const order = {
      key,
      raw,
      body: parsed,
      orderId: `bulk:${String(++this.n).padStart(8, "0")}`,
      units: parsed.units.map((u) => ({
        unitRef: u.unitRef,
        paperUnitId: `bulk-${parsed.reference}-${++this.n}`,
        status: "scheduled",
        // two days before the requested date, for the sake of an answer
        shipDay: new Date(Date.parse(`${u.requestedDate}T12:00:00Z`) - 2 * 86_400_000).toISOString().slice(0, 10),
        carrier: this.switchOnIntake[u.unitRef] ? "usps" : u.carrier,
        trackingNumber: null,
        trackingUrl: null,
      })),
    };
    this.orders.set(parsed.reference, order);
    if (this.mode === "lost") return { ok: false, refused: false, error: "no answer from Paper: timeout" };
    return answer(order);
  }

  /** Looking an order up ignores the case of the reference. */
  private find(reference: string) {
    return [...this.orders.entries()].find(([r]) => r.toLowerCase() === reference.toLowerCase())?.[1];
  }

  unit(reference: string, unitRef: string): PaperUnitState {
    return this.find(reference)!.units.find((u) => u.unitRef === unitRef)!;
  }

  async status(reference: string): Promise<PaperUnitStatus[] | null> {
    if (this.statusDown) throw new Error("Paper answered HTTP 503");
    const o = this.find(reference);
    return o ? o.units.map(({ paperUnitId: _id, ...u }) => u) : null;
  }

  async cancelUnit(reference: string, unitRef: string) {
    this.cancelCalls.push(unitRef);
    if (this.cancelDown) return { ok: false as const, tooLate: false, error: "no answer from Paper: timeout" };
    const u = this.find(reference)?.units.find((x) => x.unitRef === unitRef);
    if (!u) return { ok: false as const, tooLate: false, error: "Paper answered HTTP 404" };
    if (u.status === "labelled" || u.status === "shipped") {
      return { ok: false as const, tooLate: true, error: "It already has its label." };
    }
    u.status = "cancelled"; // idempotent: cancelling a cancelled piñata is a 200 again
    return { ok: true as const };
  }

  /** The workshop buys a label ahead of the ship day: `labelled`, with
   *  tracking, NOT shipped — no notice goes out for this. */
  label(reference: string, unitRef: string, tracking = "794600000001") {
    const u = this.unit(reference, unitRef);
    u.status = "labelled";
    u.trackingNumber = tracking;
    u.trackingUrl = `https://www.fedex.com/fedextrack/?trknbr=${tracking}`;
  }

  /** The label is bought and the ship day has come: `shipped`. Returns the
   *  notice Paper sends (unsigned), with the extra fields it carries. */
  ship(reference: string, unitRef: string, tracking: string | null = "794600000001") {
    const order = this.find(reference)!;
    const u = this.unit(reference, unitRef);
    u.status = "shipped";
    u.trackingNumber = tracking;
    u.trackingUrl = tracking ? `https://www.fedex.com/fedextrack/?trknbr=${tracking}` : null;
    return {
      event: "unit.shipped" as const,
      eventId: `evt-${reference}-${unitRef}-${tracking ?? "none"}`,
      reference,
      unitRef,
      paperOrderNumber: reference,
      paperUnitNumber: order.units.indexOf(u) + 1,
      carrier: u.carrier ?? "fedex",
      trackingNumber: tracking ?? "",
      trackingUrl: u.trackingUrl ?? "",
      shippedAt: new Date().toISOString(),
    };
  }

  /** A label is voided in Paper: back to `scheduled`, without tracking.
   *  Paper announces nothing. */
  voidLabel(reference: string, unitRef: string) {
    Object.assign(this.unit(reference, unitRef), { status: "scheduled", trackingNumber: null, trackingUrl: null });
  }
}

/* --- mail ----------------------------------------------------------------------- */

export class FakeMail implements MailPort {
  sent: { to: string; mail: ReceiptEmail; key: string }[] = [];
  /** "refuse" = the provider answered no; "lost" = no answer. */
  fail: null | "refuse" | "lost" = null;
  async send(to: string, mail: ReceiptEmail, key: string) {
    if (this.fail === "refuse") throw new Error("Resend refused the email (HTTP 422): bad from");
    if (this.fail === "lost") throw new Error("The operation was aborted due to timeout");
    // The provider's idempotency key: the same key never sends twice.
    if (!this.sent.some((s) => s.key === key)) this.sent.push({ to, mail, key });
    return `email_${this.sent.length}`;
  }
}

/* --- putting it together ----------------------------------------------------------- */

export type Fakes = {
  stripe: FakeStripe;
  paper: FakePaper;
  shopify: FakeShopify;
  mail: FakeMail;
  hub: World;
  /** `order_paid` events handed to analytics. */
  paidEvents: Record<string, unknown>[];
};

/** Install the fakes (and the hub's answers) for one test. */
/** What a hub UPDATED for group orders states about a code with no
 *  restrictions (lib/multi/discount GROUP_FIELDS). install() adds these to
 *  every made-up code unless it is marked `bare: true` — which is how the
 *  real hub answers today. */
export const NO_RESTRICTIONS = {
  usageLimit: null,
  oncePerCustomer: false,
  startsAt: null,
  endsAt: null,
  customerEligibility: "all",
  appliesTo: "all",
};
const withRestrictions = (d: Record<string, unknown>) => {
  const { bare, ...rest } = d as { bare?: boolean } & Record<string, unknown>;
  return bare ? rest : { ...NO_RESTRICTIONS, ...rest };
};

export async function install(hub: Partial<World> = {}): Promise<Fakes> {
  if (hub.discounts) {
    hub = {
      ...hub,
      discounts: Object.fromEntries(
        Object.entries(hub.discounts).map(([k, v]) => [k, v && typeof v === "object" ? withRestrictions(v as Record<string, unknown>) : v]),
      ),
    };
  }
  const fakes: Fakes = {
    stripe: new FakeStripe(),
    paper: new FakePaper(),
    shopify: new FakeShopify(),
    mail: new FakeMail(),
    hub: newWorld(hub),
    paidEvents: [],
  };
  vi.stubGlobal("fetch", fakeFetch(fakes.hub));
  vi.stubEnv("NEXT_PUBLIC_HUB_URL", HUB);
  // the made-up store's own folder on the CDN (the fixtures' library art lives there)
  vi.stubEnv("MULTI_ART_CDN_PREFIX", "https://cdn.shopify.com/s/files/1/0000/0001/");
  const [{ setStripeForTests }, { setShopifyOrdersForTests }, { setMailForTests }, { setPaperForTests }, { setPaidReporterForTests }] =
    await Promise.all([
      import("@/lib/multi/stripe"),
      import("@/lib/multi/shopify-orders"),
      import("@/lib/multi/receipt"),
      import("@/lib/multi/paper"),
      import("@/lib/multi/settle"),
    ]);
  setStripeForTests(fakes.stripe);
  setShopifyOrdersForTests(fakes.shopify);
  setMailForTests(fakes.mail);
  setPaperForTests(fakes.paper);
  (await import("@/lib/multi/paper-catalog")).forgetPaperCatalog();
  setPaidReporterForTests(async (e) => void fakes.paidEvents.push(e));
  return fakes;
}

export function gift(over: Partial<GiftInput> = {}): GiftInput {
  return {
    id: "g1",
    styleId: "googly",
    styleName: "Googly",
    graphic: LIBRARY_GRAPHIC,
    message: "Happy birthday!\nFrom: Alex",
    filling: "Candy",
    addons: [],
    deliveryDate: FEDEX_DATE,
    address: ADDRESS_A,
    ...over,
  };
}

let keyN = 0;
export const clientKey = () => `test-client-key-${String(++keyN).padStart(6, "0")}`;

/** A made-up phone for the buyer (FedEx needs one on every label). */
export const PHONE = "512-555-0100";

/** A design made in the editor, carrying the true fingerprint of the file
 *  its address serves (the shared fixture carries a placeholder). */
export const CUSTOM_REAL = { ...CUSTOM_GRAPHIC, artSha256: artSha(CUSTOM_GRAPHIC.art) };
