import { randomBytes } from "node:crypto";
import { alertStaff, staffUrl } from "./alert";
import type { Db } from "./db";
import type { CartRow, GiftRow } from "./types";

/** Small shared pieces of the cart tables: ids, the clock, the log, reads. */

export const nowIso = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;
export const newToken = () => randomBytes(24).toString("base64url");

/** Append to the log. Never throws: a log line must not undo real work. */
export async function logEvent(
  db: Db,
  e: { cartId?: string | null; giftId?: string | null; actor: string; action: string; detail?: unknown },
): Promise<void> {
  try {
    await db.query(
      `insert into builder_multi_log (cart_id, gift_id, at, actor, action, detail)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [e.cartId ?? null, e.giftId ?? null, nowIso(), e.actor.slice(0, 80), e.action, JSON.stringify(e.detail ?? {})],
    );
  } catch (err) {
    console.error(`multi: log write failed (${e.action}): ${err instanceof Error ? err.message : err}`);
  }
}

export async function cartById(db: Db, id: string): Promise<CartRow | null> {
  return (await db.query<CartRow>("select * from builder_multi_carts where id = $1", [id])).rows[0] ?? null;
}
export async function cartByToken(db: Db, token: string): Promise<CartRow | null> {
  return (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [token])).rows[0] ?? null;
}
export async function cartByClientKey(db: Db, key: string): Promise<CartRow | null> {
  return (await db.query<CartRow>("select * from builder_multi_carts where client_key = $1", [key])).rows[0] ?? null;
}
export async function cartByPaymentIntent(db: Db, pi: string): Promise<CartRow | null> {
  return (
    (await db.query<CartRow>("select * from builder_multi_carts where stripe_payment_intent = $1", [pi])).rows[0] ??
    null
  );
}
export async function giftsOf(db: Db, cartId: string): Promise<GiftRow[]> {
  return (
    await db.query<GiftRow>("select * from builder_multi_gifts where cart_id = $1 order by position", [cartId])
  ).rows;
}
export async function giftById(db: Db, id: string): Promise<GiftRow | null> {
  return (await db.query<GiftRow>("select * from builder_multi_gifts where id = $1", [id])).rows[0] ?? null;
}

/** A cart whose payment page closed unpaid gives back the discount-code
 *  uses it was holding. (A paid cart's uses are never given back.) */
export async function releaseCodes(db: Db, cartId: string): Promise<void> {
  await db.query(`delete from builder_multi_redemptions where cart_id = $1 and status = 'held'`, [cartId]);
}

/** Flag a cart for a person to look at (and tell them, if an alert address
 *  is set). Keeps the first reason. Nothing automatic touches a flagged
 *  cart until staff clear the flag. */
export async function flagForReview(db: Db, cartId: string, reason: string): Promise<void> {
  const r = await db.query<{ ref: string; host: string }>(
    `update builder_multi_carts set needs_review = $2, updated_at = $3
      where id = $1 and needs_review is null returning ref, host`,
    [cartId, reason.slice(0, 300), nowIso()],
  );
  const cart = r.rows[0];
  if (!cart) return; // already flagged: the first reason stands
  await alertStaff(`ma-flag-${cartId}-${Date.now().toString(36)}`, `Group order ${cart.ref} needs a person`, [
    `Group order ${cart.ref} was flagged and nothing more will happen to it automatically until someone looks.`,
    "The reason is on its staff page:",
    staffUrl(cart.host, cartId),
  ]);
}

