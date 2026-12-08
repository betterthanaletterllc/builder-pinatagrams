import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vi } from "vitest";
import type { Db } from "@/lib/multi/db";
import type { PaperIntakeBody, PaperIntakeResult, PaperPort, PaperUnitStatus } from "@/lib/multi/paper";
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
  type StripeSession,
  type StripeTaxCalculation,
  type TaxCalculationInput,
} from "@/lib/multi/stripe";
import type { GiftInput } from "@/lib/multi/types";
import { ADDON_VARIANTS, ADDRESS_A, CUSTOM_VARIANTS, FEDEX_DATE, HUB, LIBRARY_GRAPHIC } from "./fixtures";
import { fakeFetch, newWorld, type World } from "./harness";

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
    `truncate builder_multi_gifts, builder_multi_carts, builder_multi_events, builder_multi_log, builder_multi_tax_cache, builder_multi_redemptions;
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
 * Paper Next's intake as docs/overnight/HANDOFF.md describes it — the only
 * counterpart this code has ever run against. It is deliberately strict:
 * it refuses anything the contract doesn't name, a missing or badly shaped
 * value, a body whose money doesn't add up, the same key with a different
 * body, and a reference used under another key.
 */
const KEYS = {
  top: ["channel", "reference", "placedAt", "buyer", "payment", "discount", "units"],
  buyer: ["name", "email", "phone"],
  payment: ["provider", "paymentIntentId", "paidCents", "currency"],
  discount: ["code", "cents"],
  unit: ["unitRef", "sku", "bodyStyle", "fillings", "addOns", "art", "message", "recipient", "requestedDate", "carrier",
    "shippingTitle", "priceCents", "shippingCents", "taxCents", "discountCents"],
  art: ["frontUrl", "insideUrl", "hash", "insideHash"],
  recipient: ["name", "company", "address1", "address2", "city", "state", "zip", "country", "phone"],
};

type PaperUnitState = PaperUnitStatus & { paperUnitId: string };

export class FakePaper implements PaperPort {
  orders = new Map<string, { key: string; raw: string; body: PaperIntakeBody; orderId: string; units: PaperUnitState[] }>();
  intakeCalls: { body: PaperIntakeBody; key: string }[] = [];
  cancelCalls: string[] = [];
  /** down = no answer, nothing made; lost = no answer, but the order WAS
   *  made; refuse = a 4xx with `refusal`. */
  mode: "ok" | "down" | "lost" | "refuse" = "ok";
  refusal = { error: "zip is not a US ZIP code", field: "units[1].recipient.zip" };
  statusDown = false;
  cancelDown = false;
  private n = 0;

  private problem(b: PaperIntakeBody): { error: string; field?: string } | null {
    const extra = (o: object, allowed: string[], at: string) => {
      const k = Object.keys(o).find((x) => !allowed.includes(x));
      return k ? { error: `unknown field`, field: `${at}${k}` } : null;
    };
    const str = (v: unknown) => typeof v === "string" && v.length > 0;
    const cents = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
    const bad = (field: string, error = "missing or invalid") => ({ error, field });
    let p = extra(b, KEYS.top, "") ?? extra(b.buyer ?? {}, KEYS.buyer, "buyer.") ?? extra(b.payment ?? {}, KEYS.payment, "payment.");
    if (p) return p;
    if (b.channel !== "builder-multi") return bad("channel");
    if (!/^[A-Za-z0-9-]{3,24}$/.test(b.reference)) return bad("reference");
    if (!Number.isFinite(Date.parse(b.placedAt))) return bad("placedAt");
    if (!str(b.buyer?.name)) return bad("buyer.name");
    if (!/^\S+@\S+\.\S+$/.test(b.buyer?.email ?? "")) return bad("buyer.email");
    if (b.payment?.provider !== "stripe" || !str(b.payment.paymentIntentId) || b.payment.currency !== "usd") return bad("payment");
    if (!cents(b.payment.paidCents)) return bad("payment.paidCents");
    if (b.discount !== null) {
      p = extra(b.discount, KEYS.discount, "discount.");
      if (p) return p;
      if (!str(b.discount.code) || !cents(b.discount.cents) || b.discount.cents === 0) return bad("discount");
    }
    if (!Array.isArray(b.units) || b.units.length === 0) return bad("units");
    const seen = new Set<string>();
    for (let i = 0; i < b.units.length; i++) {
      const u = b.units[i];
      const at = `units[${i}].`;
      p = extra(u, KEYS.unit, at) ?? extra(u.art ?? {}, KEYS.art, `${at}art.`) ?? extra(u.recipient ?? {}, KEYS.recipient, `${at}recipient.`);
      if (p) return p;
      if (!str(u.unitRef) || seen.has(u.unitRef)) return bad(`${at}unitRef`);
      seen.add(u.unitRef);
      for (const k of ["sku", "bodyStyle", "shippingTitle"] as const) if (!str(u[k])) return bad(`${at}${k}`);
      if (typeof u.message !== "string") return bad(`${at}message`);
      if (!Array.isArray(u.fillings) || !u.fillings.every(str)) return bad(`${at}fillings`);
      if (!Array.isArray(u.addOns) || !u.addOns.every(str)) return bad(`${at}addOns`);
      if (!/^https:\/\//.test(u.art?.frontUrl ?? "")) return bad(`${at}art.frontUrl`);
      if (!/^[a-f0-9]{64}$/.test(u.art?.hash ?? "")) return bad(`${at}art.hash`);
      for (const k of ["name", "address1", "city"] as const) if (!str(u.recipient?.[k])) return bad(`${at}recipient.${k}`);
      if (!/^[A-Z]{2}$/.test(u.recipient.state)) return bad(`${at}recipient.state`);
      if (!/^\d{5}(-\d{4})?$/.test(u.recipient.zip)) return bad(`${at}recipient.zip`);
      if (u.recipient.country !== "US") return bad(`${at}recipient.country`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(u.requestedDate)) return bad(`${at}requestedDate`);
      if (u.carrier !== "usps" && u.carrier !== "fedex") return bad(`${at}carrier`);
      for (const k of ["priceCents", "shippingCents", "taxCents", "discountCents"] as const) if (!cents(u[k])) return bad(`${at}${k}`);
    }
    const sum = b.units.reduce((t, u) => t + u.priceCents + u.shippingCents + u.taxCents - u.discountCents, 0);
    if (sum !== b.payment.paidCents) return bad("payment.paidCents", `units add up to ${sum}, payment says ${b.payment.paidCents}`);
    const off = b.units.reduce((t, u) => t + u.discountCents, 0);
    if (off !== (b.discount?.cents ?? 0)) return bad("discount.cents", "does not match the units' discounts");
    return null;
  }

  async intake(body: PaperIntakeBody, key: string): Promise<PaperIntakeResult> {
    // as it travels: JSON, so what the fake sees is what the wire carries
    const raw = JSON.stringify(body);
    this.intakeCalls.push({ body: JSON.parse(raw), key });
    if (this.mode === "down") return { ok: false, refused: false, error: "no answer from Paper: timeout" };
    if (this.mode === "refuse") return { ok: false, refused: true, error: `${this.refusal.error} (${this.refusal.field})` };
    if (!key) return { ok: false, refused: true, error: "Idempotency-Key is required" };
    const answer = (o: { orderId: string; units: PaperUnitState[] }): PaperIntakeResult => ({
      ok: true,
      orderId: o.orderId,
      units: o.units.map((u) => ({ unitRef: u.unitRef, paperUnitId: u.paperUnitId, shipDay: u.shipDay })),
    });
    const sameKey = [...this.orders.values()].find((o) => o.key === key);
    if (sameKey) {
      return sameKey.raw === raw
        ? answer(sameKey)
        : { ok: false, refused: true, error: "that Idempotency-Key was used with a different order" };
    }
    const parsed = JSON.parse(raw) as PaperIntakeBody;
    const p = this.problem(parsed);
    if (p) return { ok: false, refused: true, error: `${p.error}${p.field ? ` (${p.field})` : ""}` };
    if (this.orders.has(parsed.reference)) return { ok: false, refused: true, error: "reference already used (reference)" };
    const order = {
      key,
      raw,
      body: parsed,
      orderId: `paper_order_${++this.n}`,
      units: parsed.units.map((u) => ({
        unitRef: u.unitRef,
        paperUnitId: `paper_unit_${++this.n}`,
        status: "scheduled",
        // two days before the requested date, for the sake of an answer
        shipDay: new Date(Date.parse(`${u.requestedDate}T12:00:00Z`) - 2 * 86_400_000).toISOString().slice(0, 10),
        carrier: u.carrier,
        trackingNumber: null,
        trackingUrl: null,
      })),
    };
    this.orders.set(parsed.reference, order);
    if (this.mode === "lost") return { ok: false, refused: false, error: "no answer from Paper: timeout" };
    return answer(order);
  }

  unit(reference: string, unitRef: string): PaperUnitState {
    return this.orders.get(reference)!.units.find((u) => u.unitRef === unitRef)!;
  }

  async status(reference: string): Promise<PaperUnitStatus[] | null> {
    if (this.statusDown) throw new Error("Paper answered HTTP 503");
    const o = this.orders.get(reference);
    return o ? o.units.map(({ paperUnitId: _id, ...u }) => u) : null;
  }

  async cancelUnit(reference: string, unitRef: string) {
    this.cancelCalls.push(unitRef);
    if (this.cancelDown) return { ok: false as const, tooLate: false, error: "no answer from Paper: timeout" };
    const u = this.orders.get(reference)?.units.find((x) => x.unitRef === unitRef);
    if (!u) return { ok: false as const, tooLate: false, error: "no such unit" };
    if (u.status === "labelled" || u.status === "shipped") {
      return { ok: false as const, tooLate: true, error: "already labelled or shipped" };
    }
    u.status = "cancelled";
    return { ok: true as const };
  }

  /** The workshop buys a label: the unit ships. Returns the notice Paper
   *  would send (unsigned). */
  ship(reference: string, unitRef: string, tracking = "794600000001") {
    const u = this.unit(reference, unitRef);
    u.status = "shipped";
    u.trackingNumber = tracking;
    u.trackingUrl = `https://www.fedex.com/fedextrack/?trknbr=${tracking}`;
    return {
      event: "unit.shipped" as const,
      eventId: `evt_${reference}_${unitRef}_${tracking}`,
      reference,
      unitRef,
      carrier: u.carrier ?? "fedex",
      trackingNumber: tracking,
      trackingUrl: u.trackingUrl,
      shippedAt: new Date().toISOString(),
    };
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
export async function install(hub: Partial<World> = {}): Promise<Fakes> {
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
