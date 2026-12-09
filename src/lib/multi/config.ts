
/**
 * The switch for several recipients in one cart, and what has to be set up
 * before it can do anything.
 *
 * MULTI_ADDRESS_CHECKOUT=on turns it on. Anything else — unset included —
 * is off: no page, no link, no route starts a several-recipient cart.
 *
 * Turning it OFF again stops NEW carts only. A cart that has already been
 * paid must still get its orders, so the Stripe webhook, the sweep and the
 * staff pages keep working for as long as their keys are set.
 */

const env = (k: string) => (process.env[k] ?? "").trim();

export function multiFlagOn(): boolean {
  return ["on", "true", "1"].includes(env("MULTI_ADDRESS_CHECKOUT").toLowerCase());
}

export function databaseUrl(): string {
  // Only its own name: a generic DATABASE_URL left by some other tool must
  // never switch any of this on by accident.
  return env("BUILDER_DATABASE_URL");
}

export const stripeSecretKey = () => env("STRIPE_SECRET_KEY");
export const stripeWebhookSecret = () => env("STRIPE_WEBHOOK_SECRET");
export const resendApiKey = () => env("RESEND_API_KEY");
/** "Piñatagrams <orders@example.com>" — the receipt's From line. */
export const receiptFrom = () => env("MULTI_RECEIPT_FROM");
export const receiptReplyTo = () => env("MULTI_RECEIPT_REPLY_TO");
/** The business's postal address, for the footer of every email
 *  ("Better Than A Letter LLC · <this>"). */
export const businessAddress = () => env("MULTI_BUSINESS_ADDRESS");
export const staffKey = () => env("MULTI_STAFF_KEY");
/** Optional: who is emailed (once a day) when a paid cart needs a person. */
export const alertEmail = () => env("MULTI_ALERT_EMAIL");

/**
 * Lets the hub state each discount code's limits (usage limit, once per
 * customer, dates, who and what it applies to) to this server. Equal to the
 * hub's own HUB_DISCOUNT_TOKEN. Server only — never sent to a browser.
 * Without it the hub leaves the limits out, and every code is refused on
 * group orders (lib/multi/discount: fail closed).
 */
export const hubDiscountToken = () => {
  // The hub treats a token under 32 characters as not set (its
  // shared-secret rule) and answers 503, so a shorter one here can't work.
  const t = env("HUB_DISCOUNT_TOKEN");
  return t.length >= 32 ? t : "";
};

/**
 * Send the buyer's marketing opt-in to Paper (buyer.marketingOptIn). Paper
 * refuses a field it doesn't know, so this stays OFF until Paper's intake
 * takes the field; then set PAPER_MARKETING_OPT_IN=on. The opt-in is asked
 * and saved either way. Flip it only while no paid cart is waiting to go to
 * Paper (every retry of a cart must send the same body).
 */
export const saveCardForChanges = () => /^(on|true|1)$/i.test(env("SAVE_CARD_FOR_CHANGES"));

/**
 * Phase 3: Stripe's page saves the buyer's card for later changes to the
 * order (off-session use, with the consent line below), so a change Paper
 * asks to be paid for (unit.charge_requested) can be charged without the
 * buyer coming back. SAVE_CARD_FOR_CHANGES=on; decided for each cart at Pay.
 */
export const SAVE_CARD_CONSENT = "We may charge this card for changes you ask us to make to this order.";

/**
 * Phase 3: charge the saved card when Paper asks (unit.charge_requested).
 * Off unless PAPER_CHARGES=on: Paper's request is then refused (422) with
 * a sentence its staff can read.
 */
export const paperChargesOn = () => /^(on|true|1)$/i.test(env("PAPER_CHARGES"));

export const paperSendsOptIn = () => /^(on|true|1)$/i.test(env("PAPER_MARKETING_OPT_IN"));

/**
 * Stripe product tax codes. What a candy-filled piñata IS for sales tax
 * differs by state and is the accountant's call; these defaults are
 * Stripe's "general tangible goods" and "shipping".
 */
export const taxCodeProduct = () => env("MULTI_TAX_CODE_PRODUCT") || "txcd_99999999";
export const taxCodeShipping = () => env("MULTI_TAX_CODE_SHIPPING") || "txcd_92010001";

/**
 * Where a paid cart goes to be made and shipped: Paper Next, as its own
 * channel (`builder-multi`) — the owner's decision of 2026-12-08. A second
 * route (one paid Shopify order per piñata) exists in the code but is NOT
 * wired in: nothing here can select it (see lib/multi/deliver).
 */
export type Fulfillment = "paper" | "shopify";

/** Paper Next: where the intake lives, the secret that lets the builder
 *  post to it, and the secret Paper signs its "shipped" notices with. */
export const paperUrl = () =>
  env("PAPER_INTAKE_URL")
    .replace(/\/+$/, "")
    // the setting is Paper's address; forgive the full intake path
    .replace(/\/api\/intake\/orders$/, "");

/**
 * The letters order references start with ("MA" → MA-1001). Every database
 * starts counting at 1001, and Paper and Stripe Tax both refuse a reference
 * they have seen — so a second database that talks to the SAME Paper or
 * Stripe account (a preview, a rebuilt one) must use different letters.
 */
export const refPrefix = () => (/^[A-Z]{2,4}$/.test(env("MULTI_REF_PREFIX")) ? env("MULTI_REF_PREFIX") : "MA");
export const paperSecret = () => env("PAPER_INTAKE_SECRET");
export const paperNotifySecret = () => env("PAPER_NOTIFY_SECRET");

/** Each thing a several-recipient cart needs, by the NAME of its setting
 *  (never a value). Empty = ready. */
export function multiMissing(): string[] {
  const missing: string[] = [];
  if (!databaseUrl()) missing.push("BUILDER_DATABASE_URL");
  if (!stripeSecretKey()) missing.push("STRIPE_SECRET_KEY");
  if (!stripeWebhookSecret()) missing.push("STRIPE_WEBHOOK_SECRET");
  if (!/^https:\/\//.test(paperUrl()) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(paperUrl())) {
    missing.push("PAPER_INTAKE_URL");
  }
  // Paper refuses to work with either secret under 32 characters, so a
  // shorter one here can't be the right value.
  if (paperSecret().length < 32) missing.push("PAPER_INTAKE_SECRET");
  if (paperNotifySecret().length < 32) missing.push("PAPER_NOTIFY_SECRET");
  // Without the hub's token every group-order code comes back unchecked (and
  // is refused); the hub ignores one under 32 characters.
  if (!hubDiscountToken()) missing.push("HUB_DISCOUNT_TOKEN");
  if (!resendApiKey()) missing.push("RESEND_API_KEY");
  if (!receiptFrom()) missing.push("MULTI_RECEIPT_FROM");
  // Buyers are told to reply to fix a mistake: the reply must reach a person.
  if (!receiptReplyTo()) missing.push("MULTI_RECEIPT_REPLY_TO");
  if (!businessAddress()) missing.push("MULTI_BUSINESS_ADDRESS");
  return missing;
}

/** New several-recipient carts may start: the switch is on AND everything
 *  is set up. On-but-incomplete behaves as off (the staff page says what is
 *  missing) — a cart must never take money it can't turn into orders. */
export function multiEnabled(): boolean {
  return multiFlagOn() && multiMissing().length === 0;
}

/** Enough is set to finish carts that were already paid (webhook, sweep,
 *  status, staff pages) — whatever the switch says today. */
export function multiBackendReady(): boolean {
  return !!databaseUrl() && !!stripeSecretKey();
}

export { MULTI_MAX_GIFTS } from "./types";
