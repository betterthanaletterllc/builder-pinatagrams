import type { Db } from "./db";
import { mail, receiptEmail } from "./receipt";
import { orderCreateVariables, shopifyOrders } from "./shopify-orders";
import { cartById, flagForReview, giftsOf, logEvent, nowIso } from "./store";
import { stripe, type StripeSession } from "./stripe";
import type { CartRow, GiftRow } from "./types";

/**
 * After the money is in: record the payment, then finish the cart —
 * the buyer's receipt, one Shopify order per piñata, and the tax record.
 *
 * Everything here can be run again at any time, by anything (the Stripe
 * webhook, Stripe re-sending it, the buyer's confirmation page, the daily
 * sweep, a staff "retry"), and by two servers at once. Each step first
 * CLAIMS its row with one guarded update; only the claimer acts. So:
 *
 *   - if order 3 of 5 fails, a retry creates only what is missing;
 *   - a piñata never gets two orders: a retry of an attempt whose outcome
 *     is unknown (a timeout, a crash) waits ten minutes, then asks Shopify
 *     for an order carrying that piñata's tag before it creates anything;
 *   - nothing is created in Shopify for a cart that isn't paid.
 */

/** How long an attempt with an unknown outcome is left alone before a
 *  retry may look for its order. Shopify's order search can lag a new
 *  order by up to a minute; ten is deliberate slack. */
export const UNKNOWN_WAIT_MS = 10 * 60_000;
/** Automatic tries per step before it is left for a person. */
export const MAX_AUTO_ATTEMPTS = 6;
/** Leave time to answer before the platform's 60-second limit. */
const DEFAULT_BUDGET_MS = 40_000;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/**
 * A Stripe Checkout Session says it is paid: mark its cart paid. Returns
 * the cart when this session belongs to one of ours (null = some other
 * payment on the same Stripe account; ignore it), and whether the cart may
 * be finished automatically.
 */
export async function recordPayment(
  db: Db,
  session: StripeSession,
  source: string,
): Promise<{ cart: CartRow; proceed: boolean } | null> {
  const cartId = session.client_reference_id;
  if (!cartId) return null;
  const cart = await cartById(db, cartId);
  if (!cart) return null;
  // The session must be THE session made for this cart.
  const ours =
    cart.stripe_session_id === session.id ||
    (cart.stripe_session_id === null && session.metadata?.cart_id === cart.id);
  if (!ours) return null;
  if (session.payment_status !== "paid") return { cart, proceed: false };
  if (cart.status === "paid") return { cart, proceed: !cart.needs_review };

  const updated = await db.query<CartRow>(
    `update builder_multi_carts
        set status = 'paid',
            stripe_session_id = coalesce(stripe_session_id, $2),
            stripe_payment_intent = $3,
            paid_cents = $4,
            paid_at = $5,
            livemode = $6,
            buyer_name = $7,
            updated_at = $5
      where id = $1 and status <> 'paid'
      returning *`,
    [
      cart.id,
      session.id,
      session.payment_intent,
      session.amount_total,
      nowIso(),
      session.livemode === true,
      (session.customer_details?.name ?? "").trim().slice(0, 120) || null,
    ],
  );
  const paid = updated.rows[0];
  if (!paid) {
    // Another delivery of the same news got here first.
    const again = await cartById(db, cart.id);
    return again ? { cart: again, proceed: !again.needs_review } : null;
  }
  await logEvent(db, {
    cartId: paid.id,
    actor: "stripe",
    action: "paid",
    detail: { source, paidCents: session.amount_total, livemode: session.livemode },
  });
  // The money must be exactly what the cart says, in dollars, with a
  // payment to point at. Anything else waits for a person: no orders are
  // made on a payment that doesn't add up.
  const problem =
    session.amount_total !== paid.total_cents
      ? `Stripe took ${session.amount_total} cents but the cart total is ${paid.total_cents}`
      : (session.currency ?? "usd").toLowerCase() !== "usd"
        ? `paid in ${session.currency}, not USD`
        : !session.payment_intent
          ? "Stripe sent no payment reference"
          : null;
  if (problem) {
    await flagForReview(db, paid.id, problem);
    await logEvent(db, { cartId: paid.id, actor: "system", action: "needs_review", detail: { problem } });
    return { cart: { ...paid, needs_review: problem }, proceed: false };
  }
  return { cart: paid, proceed: true };
}

/** Ask Stripe whether a cart that still reads "awaiting payment" was in
 *  fact paid (a webhook that never arrived), and record it if so. */
export async function checkPayment(db: Db, cart: CartRow, source: string): Promise<CartRow> {
  if (cart.status === "paid" || !cart.stripe_session_id) return cart;
  const session = await stripe().retrieveSession(cart.stripe_session_id);
  if (session.payment_status === "paid") {
    return (await recordPayment(db, session, source))?.cart ?? cart;
  }
  if (session.status === "expired" && cart.status === "awaiting_payment") {
    await db.query(
      `update builder_multi_carts set status = 'expired', updated_at = $2 where id = $1 and status = 'awaiting_payment'`,
      [cart.id, nowIso()],
    );
    return { ...cart, status: "expired" };
  }
  return cart;
}

export type SettleResult = {
  /** Receipt sent, every piñata has its order (or was refunded), tax recorded. */
  complete: boolean;
  /** Something is unfinished that trying again later can finish. */
  retryLater: boolean;
  created: number;
};

async function sendReceipt(db: Db, cart: CartRow, gifts: GiftRow[], force: boolean): Promise<void> {
  const now = nowIso();
  const stale = new Date(Date.now() - UNKNOWN_WAIT_MS).toISOString();
  const claim = await db.query<CartRow>(
    `update builder_multi_carts
        set receipt_status = 'sending', receipt_attempts = receipt_attempts + 1,
            receipt_claimed_at = $2, updated_at = $2
      where id = $1 and status = 'paid'
        and ((receipt_status in ('none', 'failed') and (receipt_attempts < $4::int or $5::boolean))
             or (receipt_status = 'sending' and receipt_claimed_at < $3::timestamptz))
      returning *`,
    [cart.id, now, stale, MAX_AUTO_ATTEMPTS, force],
  );
  const mine = claim.rows[0];
  if (!mine) return;
  // A send that Resend REFUSED gets a new key (the old one would replay the
  // refusal); a send with no answer keeps its key, so it can't go twice.
  const refused = (cart.receipt_error ?? "").startsWith("refused");
  const key = `ma-receipt-${cart.id}${refused ? `-r${mine.receipt_attempts}` : ""}`;
  try {
    const id = await mail().send(
      cart.buyer_email,
      receiptEmail(cart, gifts, `https://${cart.host}/send/thanks?c=${cart.token}`),
      key,
    );
    await db.query(
      `update builder_multi_carts
          set receipt_status = 'sent', receipt_sent_at = $2, receipt_error = null, updated_at = $2
        where id = $1 and receipt_status = 'sending'`,
      [cart.id, nowIso()],
    );
    await logEvent(db, { cartId: cart.id, actor: "system", action: "receipt_sent", detail: { id } });
  } catch (e) {
    const msg = errText(e);
    await db.query(
      `update builder_multi_carts set receipt_status = 'failed', receipt_error = $2, updated_at = $3
        where id = $1 and receipt_status = 'sending'`,
      [cart.id, /refused/i.test(msg) ? `refused: ${msg}` : msg, nowIso()],
    );
    console.error(`multi: receipt for ${cart.ref} failed: ${msg}`);
  }
}

/** Create (or find) the Shopify order for one piñata. true = it now has one. */
async function createOrderFor(db: Db, cart: CartRow, gift: GiftRow, force: boolean): Promise<boolean> {
  const st = gift.shopify_status;
  if (st === "created") return true;
  if (st === "canceled" || gift.refund_status !== "none") return false;
  const claimedAt = gift.shopify_claimed_at ? new Date(gift.shopify_claimed_at).getTime() : 0;
  // Someone is on it, or its last try has no known outcome yet: wait.
  if ((st === "creating" || st === "unknown") && Date.now() - claimedAt < UNKNOWN_WAIT_MS) return false;
  if (st === "failed" && gift.shopify_attempts >= MAX_AUTO_ATTEMPTS && !force) return false;

  const now = nowIso();
  const claim = await db.query<{ id: string }>(
    `update builder_multi_gifts
        set shopify_status = 'creating', shopify_attempts = shopify_attempts + 1,
            shopify_claimed_at = $2, updated_at = $2
      where id = $1 and shopify_status = $3 and shopify_attempts = $4 and refund_status = 'none'
      returning id`,
    [gift.id, now, st, gift.shopify_attempts],
  );
  if (!claim.rows[0]) return false; // another server took it

  const set = (status: string, extra: Record<string, unknown> = {}) =>
    db.query(
      `update builder_multi_gifts
          set shopify_status = $2, shopify_error = $3, shopify_order_id = coalesce($4, shopify_order_id),
              shopify_order_name = coalesce($5, shopify_order_name), updated_at = $6
        where id = $1 and shopify_status = 'creating'`,
      [gift.id, status, extra.error ?? null, extra.orderId ?? null, extra.orderName ?? null, nowIso()],
    );

  const port = shopifyOrders();
  try {
    // Not the first try: Shopify may already hold this piñata's order.
    if (gift.shopify_attempts > 0) {
      const found = await port.findByTag(gift.ref);
      if (found) {
        await set("created", { orderId: found.id, orderName: found.name });
        await logEvent(db, {
          cartId: cart.id, giftId: gift.id, actor: "system", action: "order_found",
          detail: { order: found.name },
        });
        return true;
      }
    }
    const out = await port.createOrder(
      orderCreateVariables(
        gift.order_input,
        { email: cart.buyer_email, name: cart.buyer_name },
        { paymentIntent: cart.stripe_payment_intent!, livemode: cart.livemode === true },
      ),
    );
    if (out.ok) {
      await set("created", { orderId: out.order.id, orderName: out.order.name });
      await logEvent(db, {
        cartId: cart.id, giftId: gift.id, actor: "system", action: "order_created",
        detail: { order: out.order.name },
      });
      return true;
    }
    await set(out.definite ? "failed" : "unknown", { error: out.error });
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "system",
      action: out.definite ? "order_refused" : "order_unknown",
      detail: { error: out.error },
    });
    console.error(`multi: order for ${gift.ref} ${out.definite ? "refused" : "unknown"}: ${out.error}`);
    return false;
  } catch (e) {
    // The lookup failed, or something threw mid-way: outcome unknown.
    await set("unknown", { error: errText(e) }).catch(() => {});
    console.error(`multi: order for ${gift.ref} unknown: ${errText(e)}`);
    return false;
  }
}

/** Tell Stripe Tax this piñata's tax was collected (once). */
async function recordTax(db: Db, cart: CartRow, gift: GiftRow, force: boolean): Promise<void> {
  if (gift.tax_txn_status === "recorded" || gift.refund_status !== "none") return;
  if (gift.tax_txn_attempts >= MAX_AUTO_ATTEMPTS && !force) return;
  const claim = await db.query<{ id: string }>(
    `update builder_multi_gifts set tax_txn_attempts = tax_txn_attempts + 1, updated_at = $2
      where id = $1 and tax_txn_status in ('none', 'failed') and tax_txn_attempts = $3 and refund_status = 'none'
      returning id`,
    [gift.id, nowIso(), gift.tax_txn_attempts],
  );
  if (!claim.rows[0]) return;
  try {
    if (!gift.tax.calculationId) throw new Error("no tax calculation was saved for this piñata");
    const txn = await stripe().taxTransaction(gift.tax.calculationId, gift.ref, {
      cart_ref: cart.ref,
      gift_ref: gift.ref,
      ...(gift.shopify_order_name ? { shopify_order: gift.shopify_order_name } : {}),
    });
    await db.query(
      `update builder_multi_gifts set tax_txn_status = 'recorded', tax_txn_id = $2, tax_txn_error = null, updated_at = $3
        where id = $1`,
      [gift.id, txn.id, nowIso()],
    );
  } catch (e) {
    await db.query(
      `update builder_multi_gifts set tax_txn_status = 'failed', tax_txn_error = $2, updated_at = $3 where id = $1`,
      [gift.id, errText(e), nowIso()],
    );
    console.error(`multi: tax record for ${gift.ref} failed: ${errText(e)}`);
  }
}

/** Where a paid cart stands. Pure. */
export function cartProgress(cart: CartRow, gifts: GiftRow[]): { complete: boolean; retryLater: boolean } {
  let complete = cart.receipt_status === "sent";
  let retryLater =
    cart.receipt_status === "sending" ||
    ((cart.receipt_status === "none" || cart.receipt_status === "failed") &&
      cart.receipt_attempts < MAX_AUTO_ATTEMPTS);
  for (const g of gifts) {
    if (g.refund_status !== "none" || g.shopify_status === "canceled") continue;
    if (g.shopify_status !== "created") {
      complete = false;
      if (g.shopify_status !== "failed" || g.shopify_attempts < MAX_AUTO_ATTEMPTS) retryLater = true;
    }
    if (g.tax_txn_status !== "recorded") {
      complete = false;
      if (g.tax_txn_attempts < MAX_AUTO_ATTEMPTS) retryLater = true;
    }
  }
  return { complete, retryLater: !complete && retryLater };
}

/**
 * Finish a paid cart as far as it will go right now. Safe to call again.
 * `force` (a staff retry) ignores the automatic-try limit — never the
 * ten-minute wait on an attempt whose outcome is unknown.
 */
export async function settleCart(
  db: Db,
  cartId: string,
  opts: { budgetMs?: number; force?: boolean } = {},
): Promise<SettleResult> {
  const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
  const force = opts.force === true;
  let cart = await cartById(db, cartId);
  // Only a paid cart whose payment adds up is ever acted on.
  if (!cart || cart.status !== "paid" || cart.needs_review || !cart.stripe_payment_intent) {
    return { complete: false, retryLater: false, created: 0 };
  }
  let gifts = await giftsOf(db, cart.id);

  // The receipt first: it is the buyer's proof of payment, and it must not
  // wait on Shopify.
  if (cart.receipt_status !== "sent") await sendReceipt(db, cart, gifts, force);

  let created = 0;
  for (const g of gifts) {
    if (Date.now() > deadline) break;
    if (g.shopify_status === "created") continue;
    if (await createOrderFor(db, cart, g, force)) created++;
  }

  gifts = await giftsOf(db, cart.id);
  for (const g of gifts) {
    if (Date.now() > deadline) break;
    await recordTax(db, cart, g, force);
  }

  cart = (await cartById(db, cart.id))!;
  gifts = await giftsOf(db, cart.id);
  return { ...cartProgress(cart, gifts), created };
}
