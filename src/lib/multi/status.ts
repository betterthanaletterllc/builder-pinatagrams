import { arrivalPhrase, carrierLabel } from "./carrier-label";
import { fixByDate } from "./receipt";
import type { Db } from "./db";
import { checkPayment, settleCart } from "./settle";
import { cartByToken, giftsOf } from "./store";
import type { CartRow, GiftRow, PriceRow } from "./types";

/**
 * What the buyer's confirmation page shows — looked up by the unguessable
 * token in their link. Coming back to this page also nudges a paid cart
 * along (and notices a payment whose webhook hasn't arrived), so the buyer
 * returning from Stripe is enough to get their orders made.
 */

export type PublicGift = {
  position: number;
  name: string;
  where: string;
  title: string;
  arrives: string;
  /** "Arrives Thu, Dec 17", or "Aiming for Thu, Dec 17 (not guaranteed)". */
  arrival: string;
  carrier: string;
  rows: PriceRow[];
  discountCents: number;
  discountLabel: string;
  taxCents: number;
  taxLabel: string;
  totalCents: number;
  /** Handed to fulfillment (it will be made and shipped). */
  placed: boolean;
  /** The day it is planned to ship, when known (YYYY-MM-DD). */
  shipDay: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  refunded: boolean;
  /** What the buyer was told about how it travels ("" = nothing). */
  notice: string;
};

export type PublicCart = {
  ref: string;
  status: CartRow["status"];
  email: string;
  merchCents: number;
  shippingCents: number;
  discountCents: number;
  discountCodes: string;
  taxCents: number;
  totalCents: number;
  /** Back to Stripe, while the payment page is still open. */
  payUrl: string | null;
  /** "Thu, Dec 10": a mistake reported before then can still be fixed
   *  ("" = it's too close; reply right away). */
  fixBy: string;
  gifts: PublicGift[];
};

export function publicCart(cart: CartRow, gifts: GiftRow[]): PublicCart {
  const open =
    cart.status === "awaiting_payment" &&
    cart.stripe_session_url &&
    cart.stripe_expires_at &&
    new Date(cart.stripe_expires_at).getTime() > Date.now();
  return {
    ref: cart.ref,
    status: cart.status,
    email: cart.buyer_email,
    merchCents: cart.merch_cents,
    shippingCents: cart.shipping_cents,
    discountCents: cart.discount_cents,
    discountCodes: cart.discount_codes,
    taxCents: cart.tax_cents,
    totalCents: cart.total_cents,
    payUrl: open ? cart.stripe_session_url : null,
    fixBy: fixByDate(gifts),
    gifts: gifts.map((g) => ({
      position: g.position,
      name: g.recipient.name,
      where: `${g.recipient.city}, ${g.recipient.province}`,
      title: g.summary.title,
      arrives: g.summary.arrives,
      arrival: arrivalPhrase(g.summary.arrives, !!g.summary.carrierLabel),
      carrier: carrierLabel(g.carrier, g.summary),
      notice: g.summary.notice ?? "",
      rows: g.summary.rows,
      discountCents: g.discount_cents,
      discountLabel: g.summary.discountLabel,
      taxCents: g.tax_cents,
      taxLabel: g.summary.taxLabel,
      totalCents: g.total_cents,
      placed: g.order_status === "created",
      shipDay: g.ship_day,
      trackingNumber: g.tracking_number,
      trackingUrl: g.tracking_url && /^https:\/\//.test(g.tracking_url) ? g.tracking_url : null,
      refunded: g.refund_status === "refunded",
    })),
  };
}

export async function cartStatus(db: Db, token: string, opts: { nudge: boolean }): Promise<PublicCart | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  let cart = await cartByToken(db, token);
  if (!cart) return null;
  if (opts.nudge) {
    try {
      if (cart.status === "awaiting_payment") cart = await checkPayment(db, cart, "confirmation page");
      if (cart.status === "paid") await settleCart(db, cart.id, { budgetMs: 20_000 });
      cart = (await cartByToken(db, token)) ?? cart;
    } catch (e) {
      console.error(`multi status: nudge for ${cart.ref} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  return publicCart(cart, await giftsOf(db, cart.id));
}
