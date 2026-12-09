import { createHash } from "node:crypto";
import { META_PIXEL_ID } from "../analytics-config";
import type { Db } from "./db";
import { logEvent, nowIso } from "./store";
import type { CartRow, GiftRow } from "./types";

/**
 * Round 2, contract D: server-side purchase conversions for Stripe-paid
 * group orders. Shopify's checkout reports its own purchases to Meta and
 * Google; these carts never reach Shopify, and their confirmation page
 * deliberately loads no pixel, so without this nothing reports them.
 *
 *   Meta Conversions API — a Purchase event to the site's own pixel.
 *   Google Ads — a click conversion upload to one conversion action.
 *
 * Each has its own switch and keys and is OFF until both are set. Real
 * payments on the production site only, once per cart per platform (a claim
 * on the cart row; the same event id / order id on every try, so the
 * platform drops a repeat).
 *
 * Personal data: the buyer's email goes only hashed (SHA-256 of the trimmed,
 * lower-cased address, as both platforms require) and only for buyers who
 * ticked the marketing opt-in on /send — unless CONVERSIONS_EMAIL=all. The
 * IP address and browser of the buyer at Pay are kept only while Meta's
 * switch is on (Meta asks for them on website events), and sent as is,
 * as Meta requires (not hashed). Nothing else about the buyer or any
 * recipient leaves.
 */

const env = (k: string) => (process.env[k] ?? "").trim();
const on = (k: string) => /^(on|true|1)$/i.test(env(k));

/* --- settings ---------------------------------------------------------------- */

export const metaCapiSettings = () => ({
  on: on("META_CAPI") && !!env("META_CAPI_TOKEN") && !!(env("META_CAPI_PIXEL_ID") || META_PIXEL_ID),
  pixelId: env("META_CAPI_PIXEL_ID") || META_PIXEL_ID,
  token: env("META_CAPI_TOKEN"),
  graphVersion: /^v\d+\.\d+$/.test(env("META_GRAPH_VERSION")) ? env("META_GRAPH_VERSION") : "v24.0",
  /** Events Manager → Test events: events with this code show there only. */
  testCode: env("META_TEST_EVENT_CODE"),
});

export const googleAdsSettings = () => {
  const s = {
    customerId: env("GOOGLE_ADS_CUSTOMER_ID").replace(/-/g, ""),
    loginCustomerId: env("GOOGLE_ADS_LOGIN_CUSTOMER_ID").replace(/-/g, ""),
    conversionActionId: env("GOOGLE_ADS_CONVERSION_ACTION_ID"),
    developerToken: env("GOOGLE_ADS_DEVELOPER_TOKEN"),
    clientId: env("GOOGLE_ADS_CLIENT_ID"),
    clientSecret: env("GOOGLE_ADS_CLIENT_SECRET"),
    refreshToken: env("GOOGLE_ADS_REFRESH_TOKEN"),
    apiVersion: /^v\d+$/.test(env("GOOGLE_ADS_API_VERSION")) ? env("GOOGLE_ADS_API_VERSION") : "v22",
  };
  const complete =
    /^\d{10}$/.test(s.customerId) &&
    /^\d+$/.test(s.conversionActionId) &&
    !!s.developerToken && !!s.clientId && !!s.clientSecret && !!s.refreshToken;
  return { ...s, on: on("GOOGLE_ADS_CONVERSIONS") && complete };
};

/** Send the hashed email for every buyer ("all"), or only for those who
 *  ticked the opt-in (the default). */
export const emailForAll = () => env("CONVERSIONS_EMAIL").toLowerCase() === "all";

/** Keep the buyer's IP and browser at Pay (Meta's website events need them). */
export const keepClientInfo = () => metaCapiSettings().on;

/* --- what is sent ---------------------------------------------------------------- */

export const sha256 = (s: string) => createHash("sha256").update(s.trim().toLowerCase()).digest("hex");

/** The id both the server event and any browser Purchase for this cart use
 *  (Meta drops the second of a pair with the same name and id). */
export const purchaseEventId = (cart: Pick<CartRow, "id">) => `purchase.${cart.id}`;

const mayUseEmail = (cart: CartRow) => cart.marketing_opt_in === true || emailForAll();

export function metaPurchaseEvent(cart: CartRow, gifts: GiftRow[]): Record<string, unknown> {
  const a = cart.analytics ?? {};
  const placed = new Date(cart.paid_at ?? cart.created_at).getTime();
  return {
    event_name: "Purchase",
    event_time: Math.floor(placed / 1000),
    event_id: purchaseEventId(cart),
    action_source: "website",
    event_source_url: `https://${cart.host}/send`,
    user_data: {
      ...(mayUseEmail(cart) ? { em: [sha256(cart.buyer_email)] } : {}),
      ...(a.fbp ? { fbp: a.fbp } : {}),
      ...(a.fbc ? { fbc: a.fbc } : {}),
      ...(a.clientIp ? { client_ip_address: a.clientIp } : {}),
      ...(a.clientUa ? { client_user_agent: a.clientUa } : {}),
    },
    custom_data: {
      currency: "usd",
      value: (cart.paid_cents ?? cart.total_cents) / 100,
      order_id: cart.ref,
      num_items: gifts.length,
      content_type: "product",
    },
  };
}

/** "yyyy-mm-dd hh:mm:ss+00:00", the form Google Ads asks for. */
const adsTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "+00:00");

export function googleAdsConversion(cart: CartRow, customerId: string, actionId: string): Record<string, unknown> | null {
  const a = cart.analytics ?? {};
  const email = mayUseEmail(cart);
  // Nothing to match it to: no click id, and no email allowed.
  if (!a.gclid && !email) return null;
  return {
    conversionAction: `customers/${customerId}/conversionActions/${actionId}`,
    conversionDateTime: adsTime(new Date(cart.paid_at ?? cart.created_at).getTime()),
    conversionValue: (cart.paid_cents ?? cart.total_cents) / 100,
    currencyCode: "USD",
    orderId: cart.ref,
    ...(a.gclid ? { gclid: a.gclid } : {}),
    ...(email ? { userIdentifiers: [{ hashedEmail: sha256(cart.buyer_email) }] } : {}),
    // The buyer's say on their data being used for ads: granted only with the opt-in.
    consent: { adUserData: cart.marketing_opt_in === true ? "GRANTED" : "DENIED" },
  };
}

/* --- sending ------------------------------------------------------------------------ */

type Platform = "meta" | "google";
const COLUMN: Record<Platform, "meta_capi" | "google_ads"> = { meta: "meta_capi", google: "google_ads" };

/** Once per cart per platform. Never throws: a conversion never holds up an order. */
export async function sendConversions(db: Db, cart: CartRow, gifts: GiftRow[]): Promise<void> {
  const real = cart.livemode === true && process.env.VERCEL_ENV === "production";
  if (!real) return;
  const meta = metaCapiSettings();
  const google = googleAdsSettings();
  if (meta.on) await once(db, cart, "meta", () => sendMeta(meta, cart, gifts));
  if (google.on) await once(db, cart, "google", () => sendGoogle(google, cart));
}

async function once(db: Db, cart: CartRow, p: Platform, send: () => Promise<"sent" | "skipped">): Promise<void> {
  const col = COLUMN[p];
  const claim = await db.query(
    `update builder_multi_carts set ${col} = 'sending', ${col}_at = $2
      where id = $1 and (${col} in ('none', 'failed') or (${col} = 'sending' and ${col}_at < $3::timestamptz))
      returning id`,
    [cart.id, nowIso(), new Date(Date.now() - 10 * 60_000).toISOString()],
  );
  if (!claim.rows[0]) return;
  try {
    const outcome = await send();
    await db.query(`update builder_multi_carts set ${col} = $2, ${col}_at = $3 where id = $1`, [cart.id, outcome, nowIso()]);
    await logEvent(db, { cartId: cart.id, actor: "system", action: `conversion_${p}_${outcome}` });
  } catch (e) {
    await db.query(`update builder_multi_carts set ${col} = 'failed', ${col}_at = $2 where id = $1`, [cart.id, nowIso()]);
    console.error(`multi: ${p} conversion for ${cart.ref} failed: ${e instanceof Error ? e.message : e}`);
  }
}

async function sendMeta(s: ReturnType<typeof metaCapiSettings>, cart: CartRow, gifts: GiftRow[]): Promise<"sent"> {
  const res = await fetch(`https://graph.facebook.com/${s.graphVersion}/${encodeURIComponent(s.pixelId)}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      data: [metaPurchaseEvent(cart, gifts)],
      access_token: s.token,
      ...(s.testCode ? { test_event_code: s.testCode } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Meta answered HTTP ${res.status}`);
  return "sent";
}

async function sendGoogle(s: ReturnType<typeof googleAdsSettings>, cart: CartRow): Promise<"sent" | "skipped"> {
  const conversion = googleAdsConversion(cart, s.customerId, s.conversionActionId);
  if (!conversion) return "skipped";
  const tok = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: s.clientId,
      client_secret: s.clientSecret,
      refresh_token: s.refreshToken,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const access = ((await tok.json().catch(() => null)) as { access_token?: unknown } | null)?.access_token;
  if (!tok.ok || typeof access !== "string") throw new Error(`Google sign-in answered HTTP ${tok.status}`);
  const res = await fetch(
    `https://googleads.googleapis.com/${s.apiVersion}/customers/${s.customerId}:uploadClickConversions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${access}`,
        "developer-token": s.developerToken,
        ...(s.loginCustomerId ? { "login-customer-id": s.loginCustomerId } : {}),
      },
      body: JSON.stringify({ conversions: [conversion], partialFailure: true }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  const j = (await res.json().catch(() => null)) as { partialFailureError?: { message?: unknown } } | null;
  if (!res.ok) throw new Error(`Google Ads answered HTTP ${res.status}`);
  if (j?.partialFailureError) {
    const why = String(j.partialFailureError.message ?? "");
    // Already counted under this order id (an earlier try whose answer was lost).
    if (/already exists|duplicate/i.test(why)) return "sent";
    throw new Error(`Google Ads refused the conversion: ${why.slice(0, 200)}`);
  }
  return "sent";
}
