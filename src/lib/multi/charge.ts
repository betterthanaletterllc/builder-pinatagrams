import { alertStaff } from "./alert";
import { paperChargesOn } from "./config";
import type { Db } from "./db";
import type { PaperNotice } from "./paper";
import type { NoticeResult } from "./paper-notice";
import { chargeLinkEmail, chargeReceiptEmail, mail } from "./receipt";
import { savedCardOf, type SavedCard } from "./saved-card";
import { cartById, logEvent, newId, nowIso } from "./store";
import { stripe, StripeError, type StripeSession } from "./stripe";
import type { CartRow, GiftRow } from "./types";

/**
 * Phase 3: "unit.charge_requested" — Paper asks the builder to charge the
 * buyer for a change they asked for (a new date, a different message…).
 * The mirror of the refund receiver (lib/multi/paper-notice): same
 * signature, same unit lookup, same "never twice for one eventId".
 *
 * Off unless PAPER_CHARGES=on (Paper hears 422 with a sentence its staff
 * can read). Answers:
 *   200 { result: "charged", chargeId, amountCents }          — the saved
 *       card was charged now; the buyer gets a receipt;
 *   200 { result: "already_charged", chargeId, amountCents }  — this
 *       eventId was charged before (a repeat never charges again);
 *   200 { result: "needs_customer_action", paymentUrl, amountCents } — no
 *       saved card, or the bank declined or wants the buyer: the buyer is
 *       emailed a Stripe payment page (valid 23 hours), and the same answer
 *       comes back for the same eventId until it is paid, then
 *       already_charged;
 *   422 { error } — switched off, no such piñata, refunded, disputed, a
 *       bad amount, more than MAX_CHARGE_CENTS, or an eventId reused for
 *       something else;
 *   503 { error } — not now (Stripe didn't answer, the same request is
 *       already under way): ask again with the same eventId.
 *
 * Sales tax: the amount is charged as Paper sends it; no Stripe Tax record
 * is made for it (an owner decision in REPORT §15).
 */

/** The most one request may charge: bigger changes are arranged with the
 *  buyer directly (an owner decision, REPORT §15). */
export const MAX_CHARGE_CENTS = 50_000;
/** How long a payment link stays open. Stripe allows up to 24 hours. */
export const CHARGE_LINK_HOURS = 23;
/** A charge "under way" this long without an answer is taken over. */
const STALE_CLAIM_MS = 2 * 60_000;
/** Stripe keeps an idempotency key for 24 hours: past this, a retry might
 *  charge twice, so it stops and a person looks. */
const KEY_SAFE_MS = 23 * 60 * 60_000;

type ChargeRow = {
  id: string;
  event_id: string;
  cart_id: string;
  gift_id: string;
  amount_cents: number;
  reason: string;
  status: "charging" | "charged" | "needs_customer_action" | "failed";
  payment_intent: string | null;
  link_session_id: string | null;
  payment_url: string | null;
  link_expires_at: Date | string | null;
  receipt_status: "none" | "sent" | "failed";
  error: string | null;
  claimed_at: Date | string;
  created_at: Date | string;
};

const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
const clean = (s: string | undefined, max: number) =>
  (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

const refuse = (error: string): NoticeResult => ({ status: 422, outcome: "charge refused", body: { error: error.slice(0, 300) } });
const later = (error: string, outcome = "charge not finished"): NoticeResult => ({ status: 503, outcome, body: { error: error.slice(0, 300) } });
const charged = (row: Pick<ChargeRow, "payment_intent" | "amount_cents">, again: boolean): NoticeResult => ({
  status: 200,
  outcome: again ? "already_charged" : "charged",
  body: { result: again ? "already_charged" : "charged", chargeId: row.payment_intent, amountCents: row.amount_cents },
});
const linkAnswer = (row: Pick<ChargeRow, "payment_url" | "amount_cents">): NoticeResult => ({
  status: 200,
  outcome: "needs_customer_action",
  body: { result: "needs_customer_action", paymentUrl: row.payment_url, amountCents: row.amount_cents },
});

async function rowByEvent(db: Db, eventId: string): Promise<ChargeRow | null> {
  return (await db.query<ChargeRow>(`select * from builder_multi_charges where event_id = $1`, [eventId])).rows[0] ?? null;
}

async function sendReceipt(db: Db, cart: CartRow, gift: GiftRow, row: ChargeRow): Promise<void> {
  if (row.receipt_status === "sent") return;
  let status: "sent" | "failed" = "sent";
  try {
    await mail().send(cart.buyer_email, chargeReceiptEmail(cart, gift, row.amount_cents, row.reason), `ma-charge-receipt-${row.id}`);
  } catch (e) {
    status = "failed";
    console.error(`multi: charge receipt for ${gift.ref} didn't go: ${e instanceof Error ? e.message : e}`);
    await alertStaff(`ma-charge-receipt-${row.id}`, `Order ${cart.ref}: a change was charged but its receipt didn't go`, [
      `${usd(row.amount_cents)} was charged for a change to ${gift.ref}, and the receipt email failed.`,
      "Send the buyer a receipt by hand (the charge is in Stripe).",
    ]);
  }
  await db.query(`update builder_multi_charges set receipt_status = $2, updated_at = $3 where id = $1`, [row.id, status, nowIso()]);
}

async function markCharged(db: Db, cart: CartRow, gift: GiftRow, row: ChargeRow, pi: string, via: string): Promise<ChargeRow> {
  const r = await db.query<ChargeRow>(
    `update builder_multi_charges set status = 'charged', payment_intent = $2, error = null, updated_at = $3
      where id = $1 and status <> 'charged' returning *`,
    [row.id, pi, nowIso()],
  );
  const done = r.rows[0] ?? (await rowByEvent(db, row.event_id))!;
  if (r.rows[0]) {
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "stripe", action: "change_charged",
      detail: { cents: row.amount_cents, paymentIntent: pi, via, paperEvent: row.event_id },
    });
    await sendReceipt(db, cart, gift, done);
  }
  return done;
}

/** The saved card can't be used: a Stripe page to pay on, emailed. */
async function offerLink(db: Db, cart: CartRow, gift: GiftRow, row: ChargeRow, card: SavedCard | null, why: string): Promise<NoticeResult> {
  let session: StripeSession;
  // A link that ran out is replaced by a fresh one (a new key, a new page).
  const round = row.link_session_id ? `-${Date.now().toString(36)}` : "";
  try {
    session = await stripe().createChargeSession({
      chargeId: row.id,
      customer: card?.customer ?? cart.stripe_customer,
      email: cart.buyer_email,
      name: `Change to your Piñatagrams order ${cart.ref}`,
      description: row.reason,
      cents: row.amount_cents,
      successUrl: `https://${cart.host}/send/thanks?c=${cart.token}`,
      cancelUrl: `https://${cart.host}/send/thanks?c=${cart.token}`,
      expiresAt: Math.floor(Date.now() / 1000) + CHARGE_LINK_HOURS * 3600,
      key: `ma-chs-${row.id}${round}`,
      meta: { cart_id: cart.id, cart_ref: cart.ref, unit_ref: gift.ref, paper_event: row.event_id },
    });
  } catch (e) {
    console.error(`multi: couldn't open a payment page for a change to ${gift.ref}: ${e instanceof Error ? e.message : e}`);
    return later("Stripe didn't answer; nothing was charged. Ask again in a minute.");
  }
  if (!session.url || session.amount_total !== row.amount_cents) {
    return later("Stripe's payment page didn't match the amount; nothing was charged. Ask again in a minute.");
  }
  const r = await db.query<ChargeRow>(
    `update builder_multi_charges
        set status = 'needs_customer_action', link_session_id = $2, payment_url = $3, link_expires_at = $4,
            error = $5, updated_at = $6
      where id = $1 and status in ('charging', 'needs_customer_action') returning *`,
    [row.id, session.id, session.url, new Date((session.expires_at ?? 0) * 1000).toISOString(), why.slice(0, 200), nowIso()],
  );
  const now = r.rows[0];
  if (!now) {
    // Paid a moment ago through the earlier link
    const fresh = (await rowByEvent(db, row.event_id))!;
    return fresh.status === "charged" ? charged(fresh, true) : later("Ask again in a minute.");
  }
  await logEvent(db, {
    cartId: cart.id, giftId: gift.id, actor: "paper", action: "change_needs_buyer",
    detail: { cents: row.amount_cents, why, paperEvent: row.event_id },
  });
  try {
    await mail().send(
      cart.buyer_email,
      chargeLinkEmail(cart, gift, row.amount_cents, row.reason, session.url),
      `ma-charge-link-${row.id}${round}`,
    );
  } catch (e) {
    console.error(`multi: the payment link for ${gift.ref} wasn't emailed: ${e instanceof Error ? e.message : e}`);
    await alertStaff(`ma-charge-link-${row.id}`, `Order ${cart.ref}: a payment link for a change wasn't emailed`, [
      `The buyer must pay ${usd(row.amount_cents)} for a change to ${gift.ref}, and the email with the link failed.`,
      `Send them the link by hand (valid ${CHARGE_LINK_HOURS} hours): ${session.url}`,
    ]);
  }
  return linkAnswer(now);
}

export async function handleChargeRequested(db: Db, n: PaperNotice): Promise<NoticeResult> {
  if (!paperChargesOn()) return refuse("Charging the buyer from Paper is switched off on the builder (PAPER_CHARGES). Nothing was charged.");
  if (!n.unitRef || !n.reference || !n.eventId) return refuse("The request names no piñata or has no eventId.");
  const found = await db.query<GiftRow>(
    `select g.* from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
      where g.ref = $1 and c.ref = $2 and c.fulfillment = 'paper' and c.status = 'paid'`,
    [n.unitRef, n.reference],
  );
  const gift = found.rows[0];
  if (!gift) return refuse("No paid builder piñata has that reference.");
  const cart = (await cartById(db, gift.cart_id))!;
  const cents = n.amountCents;

  let row = await rowByEvent(db, n.eventId);
  if (row) {
    // The same eventId again (Paper's "Ask again"): the first answer, never
    // a second charge.
    if (row.gift_id !== gift.id || row.amount_cents !== cents) {
      return refuse("That eventId was already used for a different piñata or amount. Nothing was charged.");
    }
    if (row.status === "charged") return charged(row, true);
    if (row.status === "failed") return refuse(row.error ?? "This charge failed. Nothing was charged.");
    if (row.status === "needs_customer_action") {
      // The buyer may have paid since (the webhook may not have arrived yet).
      if (row.link_session_id) {
        try {
          const s = await stripe().retrieveSession(row.link_session_id);
          if (s.payment_status === "paid" && s.payment_intent && s.amount_total === row.amount_cents) {
            return charged(await markCharged(db, cart, gift, row, String(s.payment_intent), "link"), true);
          }
          if (s.status === "expired") return offerLink(db, cart, gift, row, null, "the earlier payment link ran out");
        } catch {
          /* answer with the link we have */
        }
      }
      return linkAnswer(row);
    }
    // status charging: under way, or cut off
    if (Date.now() - new Date(row.claimed_at).getTime() < STALE_CLAIM_MS) {
      return later("This charge is already under way. Ask again in a minute.", "charge under way");
    }
    if (Date.now() - new Date(row.created_at).getTime() > KEY_SAFE_MS) {
      const why = `Unknown whether ${usd(row.amount_cents)} was charged for ${gift.ref}: check Stripe (metadata paper_event = ${row.event_id}) before charging by hand.`;
      await db.query(`update builder_multi_charges set status = 'failed', error = $2, updated_at = $3 where id = $1 and status = 'charging'`, [
        row.id, why, nowIso(),
      ]);
      await alertStaff(`ma-charge-unknown-${row.id}`, `Order ${cart.ref}: a change charge needs checking in Stripe`, [why]);
      return refuse(why);
    }
    const took = await db.query<ChargeRow>(
      `update builder_multi_charges set claimed_at = $2, updated_at = $2 where id = $1 and status = 'charging' and claimed_at = $3 returning *`,
      [row.id, nowIso(), row.claimed_at],
    );
    if (!took.rows[0]) return later("This charge is already under way. Ask again in a minute.", "charge under way");
    row = took.rows[0];
  } else {
    if (gift.refund_status !== "none") return refuse("This piñata was refunded (or a refund is under way); it can't be charged for a change.");
    if (!Number.isInteger(cents) || (cents as number) <= 0) return refuse("The amount to charge must be a whole number of cents above zero.");
    if ((cents as number) > MAX_CHARGE_CENTS) {
      return refuse(`That is more than the builder charges from Paper (${usd(MAX_CHARGE_CENTS)}). Arrange it with the buyer directly.`);
    }
    const disputed = await db.query(`select 1 from builder_multi_log where cart_id = $1 and action = 'dispute' limit 1`, [cart.id]);
    if (disputed.rows[0]) return refuse("The buyer's bank has opened a dispute on this order's payment. Don't charge it; answer the dispute in Stripe.");
    const by = clean(n.requestedBy, 60);
    const now = nowIso();
    const ins = await db.query<ChargeRow>(
      `insert into builder_multi_charges
         (id, event_id, cart_id, gift_id, amount_cents, reason, requested_by, status, claimed_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'charging', $8, $8, $8)
       on conflict (event_id) do nothing returning *`,
      [newId("mch"), n.eventId, cart.id, gift.id, cents, clean(n.reason, 200) || "A change you asked for", by || null, now],
    );
    if (!ins.rows[0]) return later("This charge is already under way. Ask again in a minute.", "charge under way");
    row = ins.rows[0];
  }

  // The saved card, if Stripe's page saved one for this order.
  let card: SavedCard | null;
  try {
    card = await savedCardOf(db, cart);
  } catch (e) {
    console.error(`multi: couldn't read the saved card for ${cart.ref}: ${e instanceof Error ? e.message : e}`);
    return later("Stripe didn't answer; nothing was charged. Ask again in a minute.");
  }
  if (!card) return offerLink(db, cart, gift, row, null, "no saved card for this order");

  try {
    const pi = await stripe().chargeSaved({
      customer: card.customer,
      paymentMethod: card.paymentMethod,
      cents: row.amount_cents,
      // one key per request: a retry (or a cut-off call taken over) gets
      // Stripe's first answer, never a second charge
      key: `ma-charge-${row.id}`,
      description: `Piñatagrams order ${cart.ref}: change to ${gift.ref}`,
      meta: {
        cart_id: cart.id, cart_ref: cart.ref, unit_ref: gift.ref, paper_event: row.event_id,
        charge_id: row.id, source: "builder-multi-charge",
      },
    });
    if (pi.status === "succeeded" && pi.amount === row.amount_cents) {
      return charged(await markCharged(db, cart, gift, row, pi.id, "saved card"), false);
    }
    if (pi.status === "requires_action" || pi.status === "requires_payment_method") {
      return offerLink(db, cart, gift, row, card, `the bank wants the buyer (${pi.status})`);
    }
    // processing (or something odd): not known yet
    console.error(`multi: charge for ${gift.ref} is ${pi.status} (${pi.amount} cents)`);
    return later("Stripe hasn't finished this charge yet. Ask again in a few minutes.");
  } catch (e) {
    if (e instanceof StripeError && !e.transport) {
      // declined, the bank wants the buyer, or the card can't be used:
      // the buyer pays on Stripe's page instead
      return offerLink(db, cart, gift, row, card, `card not charged: ${e.declineCode ?? e.code ?? e.status}`);
    }
    console.error(`multi: charge for ${gift.ref} got no answer: ${e instanceof Error ? e.message : e}`);
    return later("Stripe didn't answer, so it isn't known yet whether the card was charged. Ask again in a minute (it can't be charged twice).");
  }
}

/** Stripe's webhook: a change's payment page was paid. */
export async function chargeLinkPaid(db: Db, session: StripeSession): Promise<"charged" | "not ours" | "not paid"> {
  const id = session.client_reference_id;
  if (!id || !id.startsWith("mch_")) return "not ours";
  const row = (await db.query<ChargeRow>(`select * from builder_multi_charges where id = $1`, [id])).rows[0];
  if (!row || row.link_session_id !== session.id) return "not ours";
  if (session.payment_status !== "paid" || !session.payment_intent || session.amount_total !== row.amount_cents) return "not paid";
  const cart = (await cartById(db, row.cart_id))!;
  const gift = (await db.query<GiftRow>(`select * from builder_multi_gifts where id = $1`, [row.gift_id])).rows[0];
  await markCharged(db, cart, gift, row, String(session.payment_intent), "link");
  return "charged";
}
