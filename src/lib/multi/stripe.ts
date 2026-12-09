import { createHmac, timingSafeEqual } from "node:crypto";
import { SAVE_CARD_CONSENT, stripeSecretKey } from "./config";

/**
 * The handful of Stripe calls the several-recipient cart makes, over plain
 * `fetch` (the builder talks to Shopify the same way; no SDK).
 *
 *   tax calculation      one per delivery address (Stripe Tax)
 *   checkout session     one hosted payment page for the whole cart
 *   tax transaction      records a calculation as collected, after payment
 *   refund / reversal    one piñata's money back, and its tax record undone
 *
 * Every call that creates something carries an Idempotency-Key built from
 * our own ids, so a retry after a timeout returns the first answer instead
 * of doing the thing twice. Nothing here decides anything: callers read the
 * answer. Parameter names are checked against Stripe's published API
 * description in tests/multi/stripe.test.ts.
 */

/** The API version these request and response shapes were written against. */
export const STRIPE_API_VERSION = process.env.STRIPE_API_VERSION || "2026-09-30.endive";
const STRIPE_BASE = "https://api.stripe.com";
const STRIPE_TIMEOUT_MS = 15_000;

export class StripeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly type: string | null,
    /** A declined or authentication-needing payment: the PaymentIntent
     *  Stripe made, and the bank's reason. */
    readonly paymentIntentId: string | null = null,
    readonly declineCode: string | null = null,
  ) {
    super(message);
    this.name = "StripeError";
  }
  /** Nothing reached Stripe, or it didn't answer: the outcome is unknown. */
  get transport(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

type Params = { [k: string]: ParamValue };
type ParamValue = string | number | boolean | null | undefined | ParamValue[] | Params;

/** Stripe's form encoding: a[b][0][c]=v. null/undefined are left out. */
export function formEncode(params: Params): string {
  const out: string[] = [];
  const walk = (key: string, v: ParamValue) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${key}[${i}]`, x));
    else if (typeof v === "object")
      for (const [k, x] of Object.entries(v)) walk(`${key}[${k}]`, x);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.join("&");
}

async function call<T>(
  method: "GET" | "POST",
  path: string,
  params?: Params,
  idempotencyKey?: string,
): Promise<T> {
  const key = stripeSecretKey();
  if (!key) throw new StripeError("STRIPE_SECRET_KEY is not set", 0, "not_configured", null);
  const body = params ? formEncode(params) : "";
  let res: Response;
  try {
    res = await fetch(`${STRIPE_BASE}${path}${method === "GET" && body ? `?${body}` : ""}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Stripe-Version": STRIPE_API_VERSION,
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(method === "POST" ? { body } : {}),
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
  } catch (e) {
    throw new StripeError(
      `Stripe unreachable: ${e instanceof Error ? e.message : String(e)}`,
      0,
      "unreachable",
      null,
    );
  }
  const json = (await res.json().catch(() => null)) as
    | (T & {
        error?: { message?: string; code?: string; type?: string; decline_code?: string; payment_intent?: { id?: string } | null };
      })
    | null;
  if (!res.ok || !json || json.error) {
    const err = json?.error;
    throw new StripeError(
      err?.message || `Stripe answered HTTP ${res.status}`,
      res.status,
      err?.code ?? null,
      err?.type ?? null,
      typeof err?.payment_intent?.id === "string" ? err.payment_intent.id : null,
      err?.decline_code ?? null,
    );
  }
  return json;
}

/* --- shapes (only the fields the builder reads) --------------------------- */

export type StripeTaxBreakdown = {
  amount: number;
  jurisdiction?: { display_name?: string; level?: string; state?: string | null } | null;
  tax_rate_details?: { display_name?: string; percentage_decimal?: string } | null;
  taxability_reason?: string;
};

export type StripeTaxCalculation = {
  id: string | null;
  amount_total: number;
  tax_amount_exclusive: number;
  tax_amount_inclusive: number;
  tax_breakdown?: {
    amount: number;
    taxability_reason?: string;
    tax_rate_details?: { percentage_decimal?: string; state?: string | null } | null;
  }[];
  line_items?: {
    data: {
      amount: number;
      amount_tax: number;
      reference: string;
      tax_breakdown?: StripeTaxBreakdown[] | null;
    }[];
  } | null;
  shipping_cost?: {
    amount: number;
    amount_tax: number;
    tax_breakdown?: StripeTaxBreakdown[] | null;
  } | null;
};

export type StripeSession = {
  id: string;
  url: string | null;
  status: "open" | "complete" | "expired" | null;
  payment_status: "paid" | "unpaid" | "no_payment_required";
  payment_intent: string | null;
  amount_total: number | null;
  currency: string | null;
  client_reference_id: string | null;
  livemode: boolean;
  expires_at: number;
  customer_details?: { email?: string | null; name?: string | null } | null;
  metadata?: Record<string, string> | null;
};

export type StripeRefund = {
  id: string;
  status: string | null;
  amount: number;
  metadata?: Record<string, string> | null;
};
export type StripeTaxTransaction = { id: string; reference: string };

export type TaxCalculationInput = {
  address: { line1: string; line2?: string; city: string; state: string; postal_code: string };
  lines: { amount: number; reference: string; tax_code: string }[];
  shipping: { amount: number; tax_code: string };
};

export type SessionInput = {
  cartId: string;
  ref: string;
  /** "" = Stripe's page asks for it (a single cart, lib/multi/single-share). */
  email: string;
  /** A single cart from the regular checkout (absent = a group cart). */
  kind?: "group" | "single";
  /** Save the card for later changes (SAVE_CARD_FOR_CHANGES, phase 3). */
  saveCard?: boolean;
  successUrl: string;
  cancelUrl: string;
  expiresAt: number; // unix seconds
  items: { name: string; description?: string; cents: number }[];
};

export type StripePaymentIntent = {
  id: string;
  status: string;
  amount: number;
  customer: string | null;
  payment_method: string | null;
  setup_future_usage: string | null;
};

/** Charge a saved card off-session (phase 3, unit.charge_requested). */
export type ChargeInput = {
  customer: string;
  paymentMethod: string;
  cents: number;
  key: string;
  description: string;
  meta: Record<string, string>;
};

/** A hosted page to pay for a change, when the saved card can't be used. */
export type ChargeSessionInput = {
  chargeId: string;
  customer: string | null;
  email: string;
  name: string;
  cents: number;
  description: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: number;
  key: string;
  meta: Record<string, string>;
};

/** What the cart needs from Stripe. The real one is below; tests hand in a
 *  fake with the same methods. */
export type StripePort = {
  taxCalculation(input: TaxCalculationInput): Promise<StripeTaxCalculation>;
  createSession(input: SessionInput): Promise<StripeSession>;
  retrieveSession(id: string): Promise<StripeSession>;
  expireSession(id: string): Promise<StripeSession>;
  taxTransaction(calculationId: string, reference: string, meta: Record<string, string>): Promise<StripeTaxTransaction>;
  taxReversal(transactionId: string, reference: string, meta: Record<string, string>): Promise<StripeTaxTransaction>;
  refund(input: { paymentIntent: string; cents: number; key: string; meta: Record<string, string> }): Promise<StripeRefund>;
  /** Every refund already made on a payment (newest first, up to 100). */
  listRefunds(paymentIntent: string): Promise<StripeRefund[]>;
  paymentIntent(id: string): Promise<StripePaymentIntent>;
  /** Throws StripeError on a decline (402: code card_declined or
   *  authentication_required, with the PaymentIntent's id). */
  chargeSaved(input: ChargeInput): Promise<StripePaymentIntent>;
  createChargeSession(input: ChargeSessionInput): Promise<StripeSession>;
};

export function chargeParams(input: ChargeInput): Params {
  return {
    amount: input.cents,
    currency: "usd",
    customer: input.customer,
    payment_method: input.paymentMethod,
    // the buyer isn't here: Stripe says at once if the bank wants them
    off_session: true,
    confirm: true,
    // a saved card, nothing that would send the buyer somewhere (without
    // this Stripe wants a return address for a confirm like this one)
    allowed_payment_method_types: ["card"],
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    description: input.description,
    metadata: input.meta,
  };
}

export function chargeSessionParams(input: ChargeSessionInput): Params {
  return {
    mode: "payment",
    client_reference_id: input.chargeId,
    ...(input.customer ? { customer: input.customer } : { customer_email: input.email }),
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    expires_at: input.expiresAt,
    allow_promotion_codes: false,
    allowed_payment_method_types: ["card"],
    line_items: [
      {
        quantity: 1,
        price_data: { currency: "usd", unit_amount: input.cents, product_data: { name: input.name, description: input.description } },
      },
    ],
    metadata: { ...input.meta, charge_id: input.chargeId, source: "builder-multi-charge" },
    payment_intent_data: {
      description: input.description,
      metadata: { ...input.meta, charge_id: input.chargeId, source: "builder-multi-charge" },
    },
  };
}

/* --- requests -------------------------------------------------------------- */

export function taxCalculationParams(input: TaxCalculationInput): Params {
  return {
    currency: "usd",
    customer_details: {
      address: {
        line1: input.address.line1,
        line2: input.address.line2 || undefined,
        city: input.address.city,
        state: input.address.state,
        postal_code: input.address.postal_code,
        country: "US",
      },
      // Tax follows where the piñata is DELIVERED.
      address_source: "shipping",
    },
    line_items: input.lines.map((l) => ({
      amount: l.amount,
      quantity: 1,
      reference: l.reference,
      tax_behavior: "exclusive",
      tax_code: l.tax_code,
    })),
    shipping_cost: {
      amount: input.shipping.amount,
      tax_behavior: "exclusive",
      tax_code: input.shipping.tax_code,
    },
    expand: ["line_items.data.tax_breakdown", "shipping_cost.tax_breakdown"],
  };
}

export const SINGLE_SUBMIT_TEXT =
  "Paying with a gift card, Shop Pay or PayPal? Use the back arrow at the top of this page: your cart is kept, and your next checkout opens our usual payment page.";

export function sessionParams(input: SessionInput): Params {
  return {
    mode: "payment",
    client_reference_id: input.cartId,
    ...(input.email ? { customer_email: input.email } : {}),
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    expires_at: input.expiresAt,
    // The total is exactly the lines below: no codes, no adjustable
    // quantities, no automatic tax (tax is its own line, worked out per
    // delivery address before this page opens).
    allow_promotion_codes: false,
    // Cards only (Apple Pay and Google Pay are cards): a bank payment that
    // settles days later would outlive a discount code's hold, and the
    // account's other payment methods (the Portal's ACH and bank transfer)
    // stay as they are — no account-wide change.
    allowed_payment_method_types: ["card"],
    line_items: input.items.map((it) => ({
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: it.cents,
        product_data: {
          name: it.name,
          ...(it.description ? { description: it.description } : {}),
        },
      },
    })),
    metadata: { cart_id: input.cartId, cart_ref: input.ref, source: "builder-multi" },
    // A single cart came from the regular checkout, where gift cards, Shop
    // Pay and PayPal work: say how to get back there.
    // Save the card for changes the buyer asks for later (phase 3): a
    // customer to keep it on, off-session use, and the consent line under
    // the button (Stripe's own wording about reusing the card stays).
    ...(input.kind === "single" || input.saveCard
      ? {
          custom_text: {
            ...(input.kind === "single" ? { submit: { message: SINGLE_SUBMIT_TEXT } } : {}),
            ...(input.saveCard ? { after_submit: { message: SAVE_CARD_CONSENT } } : {}),
          },
        }
      : {}),
    ...(input.saveCard ? { customer_creation: "always" } : {}),
    payment_intent_data: {
      ...(input.saveCard ? { setup_future_usage: "off_session" } : {}),
      description: input.kind === "single" ? `Piñatagrams order ${input.ref}` : `Piñatagrams group order ${input.ref}`,
      metadata: { cart_id: input.cartId, cart_ref: input.ref, source: "builder-multi" },
    },
  };
}

export const realStripe: StripePort = {
  taxCalculation: (input) =>
    call<StripeTaxCalculation>("POST", "/v1/tax/calculations", taxCalculationParams(input)),
  createSession: (input) =>
    call<StripeSession>("POST", "/v1/checkout/sessions", sessionParams(input), `ma-cs-${input.cartId}`),
  retrieveSession: (id) =>
    call<StripeSession>("GET", `/v1/checkout/sessions/${encodeURIComponent(id)}`),
  expireSession: (id) =>
    call<StripeSession>("POST", `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`),
  taxTransaction: (calculation, reference, metadata) =>
    call<StripeTaxTransaction>(
      "POST",
      "/v1/tax/transactions/create_from_calculation",
      { calculation, reference, metadata },
      `ma-tax-${reference}`,
    ),
  taxReversal: (original_transaction, reference, metadata) =>
    call<StripeTaxTransaction>(
      "POST",
      "/v1/tax/transactions/create_reversal",
      { mode: "full", original_transaction, reference, metadata },
      `ma-taxrev-${reference}`,
    ),
  refund: ({ paymentIntent, cents, key, meta }) =>
    call<StripeRefund>(
      "POST",
      "/v1/refunds",
      { payment_intent: paymentIntent, amount: cents, reason: "requested_by_customer", metadata: meta },
      key,
    ),
  paymentIntent: (id) => call<StripePaymentIntent>("GET", `/v1/payment_intents/${encodeURIComponent(id)}`),
  chargeSaved: (input) => call<StripePaymentIntent>("POST", "/v1/payment_intents", chargeParams(input), input.key),
  createChargeSession: (input) =>
    call<StripeSession>("POST", "/v1/checkout/sessions", chargeSessionParams(input), input.key),
  listRefunds: async (paymentIntent) =>
    (
      await call<{ data: StripeRefund[] }>("GET", "/v1/refunds", {
        payment_intent: paymentIntent,
        limit: 100,
      })
    ).data,
};

let stripeOverride: StripePort | null = null;
export function setStripeForTests(s: StripePort | null): void {
  stripeOverride = s;
}
export function stripe(): StripePort {
  return stripeOverride ?? realStripe;
}

/* --- webhooks ---------------------------------------------------------------- */

export type StripeEvent = {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: { object: Record<string, unknown> };
};

/** How old a signed webhook may be (Stripe's own libraries use 5 minutes). */
export const WEBHOOK_TOLERANCE_SEC = 300;

/**
 * Check a webhook really came from Stripe, then parse it. The header reads
 * `t=<unix seconds>,v1=<hex>[,v1=<hex>…]`; the signature is HMAC-SHA256 of
 * `${t}.${raw body}` with the endpoint's signing secret. The RAW body must
 * be passed (re-serialised JSON would not match). Throws on anything wrong:
 * no header, no secret, a stale timestamp, no matching signature, bad JSON.
 */
export function verifyStripeWebhook(
  rawBody: string,
  header: string | null,
  secret: string,
  nowMs: number = Date.now(),
): StripeEvent {
  if (!secret) throw new Error("webhook secret not configured");
  if (!header) throw new Error("missing Stripe-Signature header");
  let t = "";
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") sigs.push(v);
  }
  if (!/^\d{1,12}$/.test(t) || sigs.length === 0) throw new Error("malformed Stripe-Signature header");
  const age = Math.abs(nowMs / 1000 - Number(t));
  if (age > WEBHOOK_TOLERANCE_SEC) throw new Error("webhook timestamp outside tolerance");
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`, "utf8").digest();
  const ok = sigs.some((s) => {
    if (!/^[a-f0-9]{64}$/i.test(s)) return false;
    return timingSafeEqual(Buffer.from(s, "hex"), expected);
  });
  if (!ok) throw new Error("webhook signature does not match");
  const event = JSON.parse(rawBody) as StripeEvent;
  if (
    !event ||
    typeof event.id !== "string" ||
    typeof event.type !== "string" ||
    !event.data ||
    typeof event.data.object !== "object" ||
    event.data.object === null
  ) {
    throw new Error("webhook body is not a Stripe event");
  }
  return event;
}

/** Test helper and documentation in one: how Stripe signs. */
export function signStripePayload(rawBody: string, secret: string, tSec: number): string {
  const v1 = createHmac("sha256", secret).update(`${tSec}.${rawBody}`, "utf8").digest("hex");
  return `t=${tSec},v1=${v1}`;
}
