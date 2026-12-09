import { randomBytes, randomInt } from "node:crypto";
import { multiMissing } from "./config";
import type { Db } from "./db";
import { nowIso } from "./store";

/**
 * Phase 3: "move single piñatas to Stripe gradually". A share of one-piñata
 * carts goes through the group order's Stripe path (Stripe's page, Paper's
 * intake, the builder's receipts, refunds, codes and conversions) as an
 * order of one, instead of the Shopify checkout.
 *
 * SINGLE_STRIPE_SHARE — the percentage of visitors whose single piñatas go
 *   to Stripe: 0 to 100, up to two decimals ("0.5"). Unset, 0 or anything
 *   unreadable = off, and the checkout is exactly what it is today (no
 *   cookie, no extra attribute, no database read).
 * SINGLE_STRIPE_KILL=on — everyone back to Shopify (needs a redeploy).
 * The staff page's "Send every single piñata to Shopify now" — the same,
 *   at once, without a redeploy (builder_settings.single_stripe_kill).
 *
 * The visitor draws a number from 0 to 9999 once, kept in a cookie for 180
 * days; the visitor is on the Stripe path while that number is below the
 * share (in hundredths of a percent). So the assignment is sticky, and
 * raising the share from 5 to 10 keeps everyone who was on Stripe there and
 * adds the next 5%.
 *
 * Whatever the draw says, a cart the Stripe path can't do goes to Shopify
 * (singleBlocker below, and any refusal of the Stripe checkout itself), and
 * that is recorded with its reason (builder_pay_checkouts).
 */

export const DRAW_COOKIE = "pg_pay_draw";
/** Set when the buyer backs out of Stripe's page: their next checkout goes
 *  to Shopify (gift cards, Shop Pay, PayPal live only there). */
export const BACK_COOKIE = "pg_pay_back";
const DRAW_MAX_AGE = 60 * 60 * 24 * 180;
const BACK_MAX_AGE = 60 * 60 * 24;

const env = (k: string) => (process.env[k] ?? "").trim();

/** The share in hundredths of a percent (0–10000). 0 = off. */
export function shareBasisPoints(): number {
  const raw = env("SINGLE_STRIPE_SHARE");
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) return 0;
  const bp = Math.round(Number(raw) * 100);
  return bp > 0 && bp <= 10_000 ? bp : 0;
}

export const envKill = () => /^(on|true|1)$/i.test(env("SINGLE_STRIPE_KILL"));

/** The share is set, no kill switch in the environment, and everything the
 *  Stripe path needs is set up (the same list as group orders). */
export function shareConfigured(): boolean {
  return shareBasisPoints() > 0 && !envKill() && multiMissing().length === 0;
}

export const KILL_KEY = "single_stripe_kill";

/** Staff's kill switch. A database that can't answer counts as killed:
 *  when in doubt, Shopify. */
export async function killedByStaff(db: Db): Promise<boolean> {
  try {
    const r = await db.query<{ value: string }>(`select value from builder_settings where key = $1`, [KILL_KEY]);
    return r.rows[0]?.value === "on";
  } catch (e) {
    console.error(`single share: kill switch unreadable, sending everyone to Shopify: ${e instanceof Error ? e.message : e}`);
    return true;
  }
}

export async function setKill(db: Db, on: boolean, by: string): Promise<void> {
  await db.query(
    `insert into builder_settings (key, value, updated_at, updated_by) values ($1, $2, $3, $4)
     on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [KILL_KEY, on ? "on" : "off", nowIso(), by.slice(0, 80)],
  );
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** The cookie's value: "4821.k3J2h1G0f9E8" — the draw, then a random id
 *  for the visitor (the comparison counts visitors as well as checkouts).
 *  A draw without an id (an older cookie) is kept and given one. */
export function parseDraw(v: string | null): number | null {
  const m = /^(\d{1,4})(?:\.[A-Za-z0-9_-]{8,24})?$/.exec(v ?? "");
  return m ? Number(m[1]) : null;
}
const visitorOf = (v: string | null): string | null => /^\d{1,4}\.([A-Za-z0-9_-]{8,24})$/.exec(v ?? "")?.[1] ?? null;

// Secure in a production build (https), as the staff cookie: `next dev`
// over plain http would otherwise drop it and draw again on every checkout.
const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax; HttpOnly${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;

export const backCookie = () => cookie(BACK_COOKIE, "1", BACK_MAX_AGE);
export const clearBackCookie = () => cookie(BACK_COOKIE, "", 0);

export type Assignment = {
  draw: number;
  /** A random id for this visitor, kept with the draw. */
  visitor: string;
  shareBp: number;
  assigned: "stripe" | "shopify";
  /** The buyer backed out of Stripe's page within the last day. */
  cameBack: boolean;
  /** Set-Cookie values the answer must carry. */
  setCookies: string[];
};

/** The visitor's path: their draw (drawn now if they have none) against
 *  the share. */
export function assign(cookieHeader: string | null, shareBp = shareBasisPoints()): Assignment {
  const raw = readCookie(cookieHeader, DRAW_COOKIE);
  const had = parseDraw(raw);
  const draw = had ?? randomInt(10_000);
  const known = visitorOf(raw);
  const visitor = known ?? randomBytes(9).toString("base64url");
  return {
    draw,
    visitor,
    shareBp,
    assigned: draw < shareBp ? "stripe" : "shopify",
    cameBack: readCookie(cookieHeader, BACK_COOKIE) === "1",
    setCookies: had === null || !known ? [cookie(DRAW_COOKIE, `${draw}.${visitor}`, DRAW_MAX_AGE)] : [],
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Why this cart can't take the Stripe path, or null. (The Stripe checkout
 * itself refuses more — a code it doesn't take, a PO box by FedEx, Paper
 * not answering — and each of those also sends the cart to Shopify.)
 */
export function singleBlocker(body: Record<string, unknown> | null | undefined): string | null {
  const lines = body?.lines;
  if (!Array.isArray(lines) || lines.length !== 1) return "not_one_line";
  const line = lines[0] as Record<string, unknown> | null;
  if (!line || line.qty !== 1) return "not_one_piece";
  // A staff-style request that mails Shopify's invoice
  if (body?.sendInvoice === true) return "invoice";
  // Replacing an unpaid Shopify draft: the Shopify checkout deletes it.
  const sup = body?.supersedes as Record<string, unknown> | undefined;
  if (sup && typeof sup.draftOrderId === "string" && !sup.draftOrderId.startsWith("stripe:")) return "replaces_shopify_draft";
  // A code's "once per customer" rule needs the buyer's email before the
  // payment page; Shopify's checkout asks for it itself.
  const codes = Array.isArray(body?.discountCodes) ? body.discountCodes : body?.discountCode != null ? [body.discountCode] : [];
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (codes.length && !EMAIL_RE.test(email)) return "code_without_email";
  return null;
}

/** The pending-order id the browser keeps for a single cart on Stripe: it
 *  asks /api/order-status about it like a Shopify draft. */
export const STRIPE_PENDING_PREFIX = "stripe:";
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
export function tokenFromPendingId(id: unknown): string | null {
  if (typeof id !== "string" || !id.startsWith(STRIPE_PENDING_PREFIX)) return null;
  const t = id.slice(STRIPE_PENDING_PREFIX.length);
  return TOKEN_RE.test(t) ? t : null;
}
