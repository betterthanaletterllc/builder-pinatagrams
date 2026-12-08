import { shopifyCreds } from "../shopify";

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
  return env("BUILDER_DATABASE_URL") || env("DATABASE_URL");
}

export const stripeSecretKey = () => env("STRIPE_SECRET_KEY");
export const stripeWebhookSecret = () => env("STRIPE_WEBHOOK_SECRET");
export const resendApiKey = () => env("RESEND_API_KEY");
/** "Piñatagrams <orders@example.com>" — the receipt's From line. */
export const receiptFrom = () => env("MULTI_RECEIPT_FROM");
export const receiptReplyTo = () => env("MULTI_RECEIPT_REPLY_TO");
export const staffKey = () => env("MULTI_STAFF_KEY");

/**
 * Stripe product tax codes. What a candy-filled piñata IS for sales tax
 * differs by state and is the accountant's call; these defaults are
 * Stripe's "general tangible goods" and "shipping".
 */
export const taxCodeProduct = () => env("MULTI_TAX_CODE_PRODUCT") || "txcd_99999999";
export const taxCodeShipping = () => env("MULTI_TAX_CODE_SHIPPING") || "txcd_92010001";

/** Each thing a several-recipient cart needs, by the NAME of its setting
 *  (never a value). Empty = ready. */
export function multiMissing(): string[] {
  const missing: string[] = [];
  if (!databaseUrl()) missing.push("BUILDER_DATABASE_URL");
  if (!stripeSecretKey()) missing.push("STRIPE_SECRET_KEY");
  if (!stripeWebhookSecret()) missing.push("STRIPE_WEBHOOK_SECRET");
  if (!shopifyCreds()) missing.push("SHOPIFY_SHOP / SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET");
  if (!resendApiKey()) missing.push("RESEND_API_KEY");
  if (!receiptFrom()) missing.push("MULTI_RECEIPT_FROM");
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

/** The most piñatas one several-recipient cart takes. Bigger sends belong
 *  on the corporate portal (15+ is its bulk pricing). */
export const MULTI_MAX_GIFTS = 20;
