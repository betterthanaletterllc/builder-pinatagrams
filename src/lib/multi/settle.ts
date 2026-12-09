import { sendConversions } from "./conversions";
import { recordSavedCard } from "./saved-card";
import { createHash } from "node:crypto";
import { POSTHOG_HOST, POSTHOG_KEY } from "../analytics-config";
import type { Db } from "./db";
import { alertStaff, staffUrl } from "./alert";
import {
  deliverPaidCart,
  MAX_AUTO_ATTEMPTS,
  MAX_PAPER_ATTEMPTS,
  needsPaperCancel,
  RETRY_GAP_MS,
  UNKNOWN_WAIT_MS,
} from "./deliver";
import { mail, receiptEmail } from "./receipt";
import { cartById, giftsOf, logEvent, nowIso, releaseCodes } from "./store";
import { stripe, type StripeSession } from "./stripe";
import type { CartRow, GiftRow } from "./types";

/**
 * After the money is in: record the payment, then finish the cart — the
 * buyer's receipt, the hand-over to fulfillment (deliverPaidCart: Paper
 * Next), the tax record, and the paid-order analytics event.
 *
 * Everything here can be run again at any time, by anything (the Stripe
 * webhook, Stripe re-sending it, the buyer's confirmation page, the daily
 * sweep, a staff "retry"), and by two servers at once. Each step first
 * CLAIMS its rows with one guarded update; only the claimer acts. So:
 *
 *   - Paper being down after a payment loses nothing: the cart stays "paid,
 *     not delivered", is retried automatically, and shows on the staff page;
 *   - a piñata is never handed over twice (Paper answers a repeat of the
 *     cart's key with the order it already made);
 *   - nothing is delivered for a cart that isn't paid.
 */

export { MAX_AUTO_ATTEMPTS, MAX_PAPER_ATTEMPTS, RETRY_GAP_MS, UNKNOWN_WAIT_MS };
/** Leave time to answer before the platform's 60-second limit. */
const DEFAULT_BUDGET_MS = 40_000;
/** A payment page lives an hour; card payments land within it. A payment
 *  that arrives much later came by a slow method (a bank debit), and the
 *  delivery dates chosen at checkout may no longer be possible. */
const LATE_PAYMENT_MS = 6 * 60 * 60_000;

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

  // The money must be exactly what the cart says, in dollars, with a
  // payment to point at, and paid while the cart was still fresh. Anything
  // else waits for a person: nothing is made on a payment that doesn't add
  // up. Decided BEFORE the cart is marked paid and written in the same
  // statement, so "paid" never exists without its flag.
  // Only a payment Stripe reports as arriving LATE (a bank debit clearing
  // days after checkout — "async_payment_succeeded") is checked for age.
  // A card payment merely RECORDED late (a webhook that failed, found by
  // the daily sweep) was made inside the hour and is not held up.
  const slowMethod = source === "checkout.session.async_payment_succeeded";
  const ageMs = slowMethod ? Date.now() - new Date(cart.created_at).getTime() : 0;
  // A single cart may leave the email for Stripe's page to ask
  // (lib/multi/single-share): it arrives with the payment.
  const stripeEmail = (session.customer_details?.email ?? "").trim().slice(0, 120);
  const emailNow = cart.buyer_email || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(stripeEmail) ? stripeEmail : "");
  const problem =
    session.amount_total !== cart.total_cents
      ? `Stripe took ${session.amount_total} cents but the cart total is ${cart.total_cents}`
      : (session.currency ?? "usd").toLowerCase() !== "usd"
        ? `paid in ${session.currency}, not USD`
        : !session.payment_intent
          ? "Stripe sent no payment reference"
          : ageMs > LATE_PAYMENT_MS
            ? `the payment arrived ${Math.round(ageMs / 3_600_000)} hours after checkout (a slow payment method) — check the delivery dates are still possible, then clear this flag`
            : !emailNow
              ? "Stripe sent no email for the buyer, so no receipt can go: find the buyer's email in Stripe, then clear this flag"
              : null;

  const updated = await db.query<CartRow>(
    `update builder_multi_carts
        set status = 'paid',
            stripe_session_id = coalesce(stripe_session_id, $2),
            stripe_payment_intent = $3,
            paid_cents = $4,
            paid_at = $5,
            livemode = $6,
            buyer_name = $7,
            needs_review = coalesce(needs_review, $8),
            buyer_email = $9,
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
      (session.customer_details?.name ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120) || null,
      problem,
      emailNow,
    ],
  );
  const paid = updated.rows[0];
  if (!paid) {
    // Another delivery of the same news got here first.
    const again = await cartById(db, cart.id);
    return again ? { cart: again, proceed: !again.needs_review } : null;
  }
  // The codes on this cart are now really used: count them.
  await db.query(`update builder_multi_redemptions set status = 'used', at = $2 where cart_id = $1`, [
    paid.id,
    nowIso(),
  ]);
  await logEvent(db, {
    cartId: paid.id,
    actor: "stripe",
    action: "paid",
    detail: { source, paidCents: session.amount_total, livemode: session.livemode },
  });
  if (problem) {
    await logEvent(db, { cartId: paid.id, actor: "system", action: "needs_review", detail: { problem } });
    await alertStaff(`ma-flag-${paid.id}-paid`, `Group order ${paid.ref} is paid but needs a person`, [
      `Group order ${paid.ref} was paid, but something about the payment doesn't add up, so nothing has been sent to the workshop.`,
      "The reason is on its staff page:",
      staffUrl(paid.host, paid.id),
    ]);
    return { cart: paid, proceed: false };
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
    await releaseCodes(db, cart.id);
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

/**
 * Resend remembers an email's key for 24 hours: inside that, sending the
 * same email again with the same key can't deliver it twice. A send that
 * was cut off with no answer (the server stopped mid-send) is retried with
 * the same key only inside 23 hours. After that nobody can know whether it
 * went, so it is NOT retried: it is left for a person ("receipt not sent"
 * on the staff page, where "Send the receipt again" is a deliberate choice).
 */
export const KEY_MEMORY_MS = 23 * 60 * 60_000;

async function sendReceipt(db: Db, cart: CartRow, gifts: GiftRow[], force: boolean): Promise<void> {
  // An attempt with an unclear outcome (cut off mid-send, or no answer
  // from the mailer) is retried with the SAME key — safe only within 23
  // hours of the first try, which is when the cart was paid. Past that,
  // hand it to a person. (A refusal is definite: the next try gets a new
  // key, so it is always safe.)
  await db.query(
    `update builder_multi_carts
        set receipt_status = 'failed', receipt_attempts = greatest(receipt_attempts, $3::int),
            receipt_error = 'not sure whether it was sent (no clear answer from the mailer) — check before sending again',
            updated_at = $4
      where id = $1 and paid_at < $2::timestamptz
        and (receipt_status = 'sending'
             or (receipt_status = 'failed' and receipt_error not like 'refused%' and receipt_attempts < $3::int))`,
    [cart.id, new Date(Date.now() - KEY_MEMORY_MS).toISOString(), MAX_AUTO_ATTEMPTS, nowIso()],
  );
  const now = nowIso();
  const stale = new Date(Date.now() - UNKNOWN_WAIT_MS).toISOString();
  const claim = await db.query<CartRow>(
    `update builder_multi_carts
        set receipt_status = 'sending', receipt_attempts = receipt_attempts + 1,
            receipt_claimed_at = $2, updated_at = $2
      where id = $1 and status = 'paid'
        and ((receipt_status = 'none' and (receipt_attempts < $4::int or $5::boolean))
             or (receipt_status = 'failed'
                 and ($5::boolean or (receipt_attempts < $4::int
                                      and (receipt_claimed_at is null or receipt_claimed_at < $6::timestamptz))))
             or (receipt_status = 'sending' and receipt_claimed_at < $3::timestamptz
                 and receipt_claimed_at > $7::timestamptz))
      returning *`,
    [cart.id, now, stale, MAX_AUTO_ATTEMPTS, force, new Date(Date.now() - RETRY_GAP_MS).toISOString(),
      new Date(Date.now() - KEY_MEMORY_MS).toISOString()],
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

/** Tell Stripe Tax this piñata's tax was collected (once). */
async function recordTax(db: Db, cart: CartRow, gift: GiftRow, force: boolean): Promise<void> {
  if (gift.tax_txn_status === "recorded" || gift.refund_status !== "none") return;
  if (gift.tax_txn_attempts >= MAX_AUTO_ATTEMPTS && !force) return;
  const claim = await db.query<{ id: string }>(
    `update builder_multi_gifts
        set tax_txn_attempts = tax_txn_attempts + 1, tax_txn_claimed_at = $2, updated_at = $2
      where id = $1 and tax_txn_status in ('none', 'failed') and tax_txn_attempts = $3 and refund_status = 'none'
        and ($5::boolean or tax_txn_claimed_at is null or tax_txn_claimed_at < $4::timestamptz)
      returning id`,
    [gift.id, nowIso(), gift.tax_txn_attempts, new Date(Date.now() - RETRY_GAP_MS).toISOString(), force],
  );
  if (!claim.rows[0]) return;
  try {
    if (!gift.tax.calculationId) throw new Error("no tax calculation was saved for this piñata");
    const txn = await stripe().taxTransaction(gift.tax.calculationId, gift.ref, {
      cart_ref: cart.ref,
      gift_ref: gift.ref,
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

/**
 * Tell analytics a cart was paid — what /api/webhooks/orders-paid reports
 * for a paid Shopify order (PostHog `order_paid`, joined to the shopper's
 * session), since these carts never become Shopify orders. Real payments
 * on the production site only; sent once (and PostHog drops a repeat of
 * the same id anyway). Nothing personal goes: counts, money, the
 * storefront's own rails.
 */
export type PaidReporter = (event: Record<string, unknown>) => Promise<void>;
let reporter: PaidReporter | null = null;
export function setPaidReporterForTests(r: PaidReporter | null): void {
  reporter = r;
}

export function paidEvent(cart: CartRow, gifts: GiftRow[]): Record<string, unknown> {
  const a = cart.analytics ?? {};
  const h = createHash("sha256").update(`order_paid:multi:${cart.id}`).digest("hex");
  const placed = new Date(cart.paid_at ?? cart.created_at).getTime();
  const dates = gifts.map((g) => Date.parse(`${g.delivery_date}T12:00:00-05:00`)).filter(Number.isFinite);
  const tiers = a.tiers ?? [];
  return {
    api_key: POSTHOG_KEY,
    event: "order_paid",
    distinct_id: a.phDistinctId ?? `builder_multi_${cart.ref}`,
    uuid: `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`,
    timestamp: new Date(placed).toISOString(),
    properties: {
      revenue: cart.total_cents / 100,
      currency: "USD",
      // as Shopify counts them on a one-address order: the piñatas after
      // their discount, without delivery or tax; and the discount without
      // delivery that was made free
      subtotal: (cart.merch_cents - (cart.discount_cents - (a.shipOffCents ?? 0))) / 100,
      discounts: (cart.discount_cents - (a.shipOffCents ?? 0)) / 100,
      shipping: (cart.shipping_cents - (a.shipOffCents ?? 0)) / 100,
      has_discount_code: cart.discount_cents > 0,
      units: gifts.length,
      lines: gifts.length,
      classic_units: tiers.filter((t) => t === "classic").length,
      library_units: tiers.filter((t) => t === "library").length,
      custom_units: tiers.filter((t) => t === "custom").length,
      addon_lines: a.addonGifts ?? 0,
      carrier: gifts[0]?.carrier ?? "fedex",
      lead_time_days: dates.length ? Math.round((Math.min(...dates) - placed) / 86_400_000) : undefined,
      store_host: cart.host,
      flow_version: a.flow ?? "v2",
      variant: a.variant,
      // what sets these apart from Shopify-paid orders in every report
      channel: "builder-multi",
      recipients: gifts.length,
      // phase 3: a single piñata sent to Stripe by the share setting (the
      // Shopify side's order_paid carries pay_path "shopify" while it is on)
      ...(cart.kind === "single" ? { pay_path: "stripe", pay_draw: cart.pay_draw ?? undefined } : {}),
      joined_to_session: Boolean(a.phDistinctId),
      ...(a.phSessionId ? { $session_id: a.phSessionId } : {}),
      $process_person_profile: Boolean(a.phDistinctId),
    },
  };
}

async function reportPaid(db: Db, cart: CartRow, gifts: GiftRow[]): Promise<void> {
  if (cart.paid_event === "sent") return;
  // One server reports; a report cut off mid-way is taken up again after
  // ten minutes (and carries the same id, so it can't count twice).
  const claim = await db.query<{ id: string }>(
    `update builder_multi_carts set paid_event = 'sending', paid_event_at = $2, updated_at = $2
      where id = $1 and (paid_event = 'none' or (paid_event = 'sending' and paid_event_at < $3::timestamptz))
      returning id`,
    [cart.id, nowIso(), new Date(Date.now() - UNKNOWN_WAIT_MS).toISOString()],
  );
  if (!claim.rows[0]) return;
  const real = cart.livemode === true && process.env.VERCEL_ENV === "production";
  try {
    if (reporter) await reporter(paidEvent(cart, gifts));
    else if (real) {
      const res = await fetch(`${POSTHOG_HOST.replace(/\/$/, "")}/capture/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(paidEvent(cart, gifts)),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`PostHog answered ${res.status}`);
    }
    await db.query(`update builder_multi_carts set paid_event = 'sent', updated_at = $2 where id = $1`, [
      cart.id,
      nowIso(),
    ]);
  } catch (e) {
    // Analytics never holds up an order; the next pass tries again.
    await db
      .query(`update builder_multi_carts set paid_event = 'none', updated_at = $2 where id = $1 and paid_event = 'sending'`, [
        cart.id,
        nowIso(),
      ])
      .catch(() => {});
    console.error(`multi: paid event for ${cart.ref} failed: ${errText(e)}`);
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
    if (g.order_status === "canceled") continue;
    // refunded, still at Paper, and Paper hasn't been asked to cancel it yet
    if (needsPaperCancel(g)) {
      complete = false;
      retryLater = true;
    }
    // A refunded piñata still has to reach Paper's books when the rest of
    // its cart does (it is sent, then cancelled there) — until the whole
    // cart is delivered it counts as unfinished.
    const settled = g.order_status === "created" || (g.refund_status !== "none" && cart.fulfillment === "shopify");
    if (!settled) {
      complete = false;
      const cap = cart.fulfillment === "shopify" ? MAX_AUTO_ATTEMPTS : MAX_PAPER_ATTEMPTS;
      if (g.order_status !== "failed" || g.order_attempts < cap) retryLater = true;
    }
    if (g.refund_status === "none" && g.tax_txn_status !== "recorded") {
      complete = false;
      if (g.tax_txn_attempts < MAX_AUTO_ATTEMPTS) retryLater = true;
    }
  }
  return { complete, retryLater: !complete && retryLater };
}

/**
 * Finish a paid cart as far as it will go right now. Safe to call again.
 * `force` (a staff retry) ignores the automatic-try limit.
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
  // wait on anything else.
  if (cart.receipt_status !== "sent") await sendReceipt(db, cart, gifts, force);

  // (phase 3) the card saved for later changes, when it was
  await recordSavedCard(db, cart);

  const created = await deliverPaidCart(db, cart, { force, deadline });

  gifts = await giftsOf(db, cart.id);
  for (const g of gifts) {
    if (Date.now() > deadline) break;
    await recordTax(db, cart, g, force);
  }
  // (not for a cart that was flagged on this pass — e.g. a test payment)
  if (!(await cartById(db, cart.id))?.needs_review) {
    await reportPaid(db, cart, gifts);
    // server-side purchase conversions, each behind its own switch
    await sendConversions(db, (await cartById(db, cart.id)) ?? cart, gifts);
  }

  cart = (await cartById(db, cart.id))!;
  gifts = await giftsOf(db, cart.id);
  // Flagged along the way: it now waits for a person, not for another try.
  if (cart.needs_review) return { complete: false, retryLater: false, created };
  return { ...cartProgress(cart, gifts), created };
}
