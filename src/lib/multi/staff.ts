import type { Db } from "./db";
import { settleCart, type SettleResult } from "./settle";
import { cartById, logEvent, nowIso } from "./store";

/** Staff actions on a cart, beside the refund (lib/multi/refund). */

/** "Try again": finish a paid cart, past the automatic-try limit. */
export async function staffRetry(db: Db, cartId: string, actor: string): Promise<SettleResult | null> {
  const cart = await cartById(db, cartId);
  if (!cart) return null;
  await logEvent(db, { cartId, actor, action: "retry" });
  return settleCart(db, cartId, { force: true });
}

/** "Send the receipt again" — a fresh send, on purpose. */
export async function staffResendReceipt(db: Db, cartId: string, actor: string): Promise<SettleResult | null> {
  const cart = await cartById(db, cartId);
  if (!cart || cart.status !== "paid") return null;
  await db.query(
    `update builder_multi_carts
        set receipt_status = 'failed', receipt_error = 'refused: sent again on request', updated_at = $2
      where id = $1 and receipt_status in ('sent', 'failed')`,
    [cartId, nowIso()],
  );
  await logEvent(db, { cartId, actor, action: "receipt_resend" });
  return settleCart(db, cartId, { force: true });
}

/** A person has looked at a flagged cart and it may proceed. */
export async function staffClearReview(db: Db, cartId: string, actor: string, note: string): Promise<boolean> {
  const r = await db.query<{ id: string }>(
    `update builder_multi_carts set needs_review = null, updated_at = $2
      where id = $1 and needs_review is not null returning id`,
    [cartId, nowIso()],
  );
  if (!r.rows[0]) return false;
  await logEvent(db, { cartId, actor, action: "review_cleared", detail: { note: note.slice(0, 300) } });
  return true;
}
