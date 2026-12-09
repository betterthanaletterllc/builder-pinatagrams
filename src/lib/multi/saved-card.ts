import type { Db } from "./db";
import { logEvent, nowIso } from "./store";
import { stripe } from "./stripe";
import type { CartRow } from "./types";

/**
 * Phase 3: the card Stripe's page saved for later changes
 * (SAVE_CARD_FOR_CHANGES, lib/multi/config). Stripe keeps the card; the
 * builder keeps which customer and card, read from the payment itself:
 * only a payment made with off-session use agreed (setup_future_usage =
 * off_session) counts. Filled in after payment, and again when a charge
 * needs it if that first look didn't answer.
 */

export type SavedCard = { customer: string; paymentMethod: string };

export async function savedCardOf(db: Db, cart: CartRow): Promise<SavedCard | null> {
  if (!cart.save_card || cart.status !== "paid" || !cart.stripe_payment_intent) return null;
  if (cart.stripe_customer && cart.stripe_payment_method) {
    return { customer: cart.stripe_customer, paymentMethod: cart.stripe_payment_method };
  }
  const pi = await stripe().paymentIntent(cart.stripe_payment_intent);
  if (pi.setup_future_usage !== "off_session" || !pi.customer || !pi.payment_method) return null;
  await db.query(
    `update builder_multi_carts set stripe_customer = $2, stripe_payment_method = $3, updated_at = $4 where id = $1`,
    [cart.id, pi.customer, pi.payment_method, nowIso()],
  );
  await logEvent(db, { cartId: cart.id, actor: "stripe", action: "card_saved", detail: {} });
  return { customer: pi.customer, paymentMethod: pi.payment_method };
}

/** After payment: note the saved card now (best effort; a charge asks again). */
export async function recordSavedCard(db: Db, cart: CartRow): Promise<void> {
  if (!cart.save_card || cart.stripe_payment_method) return;
  try {
    await savedCardOf(db, cart);
  } catch (e) {
    console.error(`multi: couldn't read the saved card for ${cart.ref}: ${e instanceof Error ? e.message : e}`);
  }
}
