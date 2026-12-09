import { alertStaff, staffUrl } from "./alert";
import { paperChargesOn, taxCodeProduct, taxCodeShipping } from "./config";
import type { Db } from "./db";
import type { PaperNotice } from "./paper";
import type { NoticeResult } from "./paper-notice";
import { chargeLinkEmail, chargeReceiptEmail, mail } from "./receipt";
import { savedCardOf, type SavedCard } from "./saved-card";
import { cartById, flagForReview, logEvent, newId, nowIso } from "./store";
import { stripe, StripeError, type StripePaymentIntent, type StripeSession } from "./stripe";
import type { CartRow, GiftRow } from "./types";

/**
 * Phase 3: "unit.charge_requested" — Paper asks the builder to charge the
 * buyer for a change they asked for (paper-next docs/channel-charges.md,
 * a82d795). The mirror of the refund receiver: same address, signature and
 * unit lookup, and one rule above all — the same eventId never charges
 * twice, and always answers the charge's CURRENT state (Paper learns the
 * outcome by asking again; it re-asks a waiting charge about hourly).
 *
 * Off unless PAPER_CHARGES=on (Paper hears 422 and shows it as refused).
 *
 * The request: event, eventId, reference, unitRef, paperOrderNumber,
 * paperUnitNumber, amountCents (BEFORE tax), kind ("shipping_upgrade";
 * anything else is "other"), description (≤200, for the buyer: the payment
 * page, the email, the statement), reason (≤500, staff's words — never
 * shown to the buyer), requestedBy, requestedAt.
 *
 * The builder adds sales tax as at checkout (Stripe Tax, the piñata's
 * delivery address; a shipping upgrade is taxed as shipping), charges the
 * saved card off-session for amount + tax, and answers:
 *   200 { result: "charged", chargeId, amountCents, taxCents }
 *   200 { result: "already_charged", chargeId, amountCents, taxCents }
 *   200 { result: "needs_customer_action", amountCents, expiresAt } — no
 *       saved card, a decline, or a bank that wants the buyer: the buyer is
 *       emailed a Stripe payment page (open until expiresAt, 23 hours from
 *       the request). The link itself never goes to Paper. Paid →
 *       already_charged; expired unpaid → 422.
 *   422 { error } — switched off, no eventId, no such paid piñata, a bad
 *       amount, a refunded piñata, a disputed payment, an eventId reused for
 *       another piñata or amount, a link that expired unpaid.
 *   503 { error } — not known yet (Stripe silent, the same eventId under
 *       way, still processing): Paper's staff press Ask again.
 *
 * Large amounts: Paper applies the $500 two-person rule before it asks; the
 * builder refuses nothing for its size.
 */

/** How long a payment page stays open, counted from the request. */
export const CHARGE_LINK_HOURS = 23;
/** A charge "under way" this long without an answer is taken over. */
const STALE_CLAIM_MS = 2 * 60_000;
/** Stripe keeps an idempotency key for 24 hours: past this, a retry might
 *  charge twice, so it stops and a person looks. */
const KEY_SAFE_MS = 23 * 60 * 60_000;
/** Stripe won't open a payment page that closes sooner than this. */
const MIN_PAGE_MS = 31 * 60_000;

type ChargeRow = {
  id: string;
  event_id: string;
  cart_id: string;
  gift_id: string;
  amount_cents: number;
  tax_cents: number;
  tax_calc_id: string | null;
  tax_txn_id: string | null;
  kind: string;
  description: string;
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
const ms = (d: Date | string | null) => (d ? new Date(d).getTime() : 0);
const total = (r: Pick<ChargeRow, "amount_cents" | "tax_cents">) => r.amount_cents + r.tax_cents;

const refuse = (error: string): NoticeResult => ({ status: 422, outcome: "charge refused", body: { error: error.slice(0, 300) } });
const later = (error: string, outcome = "charge not finished"): NoticeResult => ({ status: 503, outcome, body: { error: error.slice(0, 300) } });
const charged = (row: ChargeRow, again: boolean): NoticeResult => ({
  status: 200,
  outcome: again ? "already_charged" : "charged",
  body: {
    result: again ? "already_charged" : "charged",
    chargeId: row.payment_intent,
    amountCents: row.amount_cents,
    taxCents: row.tax_cents,
  },
});
const waiting = (row: ChargeRow): NoticeResult => ({
  status: 200,
  outcome: "needs_customer_action",
  body: {
    result: "needs_customer_action",
    amountCents: row.amount_cents,
    ...(row.link_expires_at ? { expiresAt: new Date(row.link_expires_at).toISOString() } : {}),
  },
});

async function giftIs(db: Db, giftId: string, ref: string): Promise<boolean> {
  return !!(await db.query(`select 1 from builder_multi_gifts where id = $1 and ref = $2`, [giftId, ref])).rows[0];
}

async function rowByEvent(db: Db, eventId: string): Promise<ChargeRow | null> {
  return (await db.query<ChargeRow>(`select * from builder_multi_charges where event_id = $1`, [eventId])).rows[0] ?? null;
}

async function fail(db: Db, row: ChargeRow, why: string): Promise<NoticeResult> {
  await db.query(`update builder_multi_charges set status = 'failed', error = $2, updated_at = $3 where id = $1 and status <> 'charged'`, [
    row.id, why.slice(0, 300), nowIso(),
  ]);
  return refuse(why);
}

/** A refunded piñata or a disputed payment: nothing more is charged. */
async function blocked(db: Db, cart: CartRow, gift: GiftRow): Promise<string | null> {
  if (gift.refund_status !== "none") return "This piñata was refunded (or a refund is under way); it can't be charged for a change.";
  const disputed = await db.query(`select 1 from builder_multi_log where cart_id = $1 and action = 'dispute' limit 1`, [cart.id]);
  if (disputed.rows[0]) return "The buyer's bank has opened a dispute on this order. Don't charge it; answer the dispute in Stripe.";
  return null;
}

/** Sales tax on the change, as at checkout: the piñata's delivery address;
 *  a shipping upgrade is taxed as shipping, anything else as the piñata. */
async function taxFor(gift: GiftRow, cents: number, kind: string): Promise<{ cents: number; calcId: string | null }> {
  const a = gift.recipient;
  const shipping = kind === "shipping_upgrade";
  try {
    const calc = await stripe().taxCalculation({
      address: { line1: a.address1, line2: a.address2 || undefined, city: a.city, state: a.province, postal_code: a.zip },
      lines: [{ amount: shipping ? 0 : cents, reference: "change", tax_code: taxCodeProduct() }],
      shipping: { amount: shipping ? cents : 0, tax_code: taxCodeShipping() },
    });
    return { cents: Math.max(0, calc.tax_amount_exclusive ?? 0), calcId: calc.id };
  } catch (e) {
    // An address Stripe Tax can't place (a military address, say): no tax
    // is collected there, as at checkout.
    if (e instanceof StripeError && e.code === "customer_tax_location_invalid") return { cents: 0, calcId: null };
    throw e;
  }
}

async function sendReceipt(db: Db, cart: CartRow, gift: GiftRow, row: ChargeRow): Promise<void> {
  if (row.receipt_status === "sent") return;
  let status: "sent" | "failed" = "sent";
  try {
    await mail().send(cart.buyer_email, chargeReceiptEmail(cart, gift, total(row), row.tax_cents, row.description), `ma-charge-receipt-${row.id}`);
  } catch (e) {
    status = "failed";
    console.error(`multi: charge receipt for ${gift.ref} didn't go: ${e instanceof Error ? e.message : e}`);
    await alertStaff(`ma-charge-receipt-${row.id}`, `Order ${cart.ref}: a change was charged but its receipt didn't go`, [
      `${usd(total(row))} was charged for a change to ${gift.ref}, and the receipt email failed.`,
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
  if (!r.rows[0]) return done;
  await logEvent(db, {
    cartId: cart.id, giftId: gift.id, actor: "stripe", action: "change_charged",
    detail: { cents: row.amount_cents, taxCents: row.tax_cents, paymentIntent: pi, via, paperEvent: row.event_id },
  });
  // The tax collected is recorded once, like a piñata's.
  if (row.tax_calc_id && row.tax_cents > 0) {
    try {
      const txn = await stripe().taxTransaction(row.tax_calc_id, `${gift.ref}-chg-${row.id.slice(-10)}`, {
        cart_ref: cart.ref, gift_ref: gift.ref, charge_id: row.id,
      });
      await db.query(`update builder_multi_charges set tax_txn_id = $2 where id = $1`, [row.id, txn.id]);
    } catch (e) {
      console.error(`multi: tax record for a change to ${gift.ref} failed: ${e instanceof Error ? e.message : e}`);
      await alertStaff(`ma-charge-tax-${row.id}`, `Order ${cart.ref}: a change's sales-tax record wasn't made`, [
        `${usd(row.tax_cents)} sales tax was collected on a change to ${gift.ref}, but recording it in Stripe Tax failed.`,
        `Record it by hand (Stripe Tax, calculation ${row.tax_calc_id}).`,
      ]);
    }
  }
  await sendReceipt(db, cart, gift, done);
  return done;
}

/** The saved card can't be used: ONE Stripe payment page per request (the
 *  same key and the same closing time on every try), emailed to the buyer. */
async function offerLink(db: Db, cart: CartRow, gift: GiftRow, row: ChargeRow, card: SavedCard | null, why: string): Promise<NoticeResult> {
  const closes = ms(row.created_at) + CHARGE_LINK_HOURS * 3_600_000;
  if (closes - Date.now() < MIN_PAGE_MS) {
    return fail(db, row, "Too late to send the buyer a payment page for this request (it is almost a day old). Nothing was charged; ask again as a new request.");
  }
  let session: StripeSession;
  try {
    session = await stripe().createChargeSession({
      chargeId: row.id,
      customer: card?.customer ?? cart.stripe_customer,
      email: cart.buyer_email,
      name: `Change to your Piñatagrams order ${cart.ref}`,
      description: row.description,
      cents: total(row),
      successUrl: `https://${cart.host}/send/thanks?c=${cart.token}`,
      cancelUrl: `https://${cart.host}/send/thanks?c=${cart.token}`,
      expiresAt: Math.floor(closes / 1000),
      key: `ma-chs-${row.id}`,
      meta: { cart_id: cart.id, cart_ref: cart.ref, unit_ref: gift.ref, paper_event: row.event_id },
    });
  } catch (e) {
    console.error(`multi: couldn't open a payment page for a change to ${gift.ref}: ${e instanceof Error ? e.message : e}`);
    return later("Stripe didn't answer; nothing was charged. Ask again in a minute.");
  }
  if (!session.url || session.amount_total !== total(row)) {
    return later("Stripe's payment page didn't match the amount; nothing was charged. Ask again in a minute.");
  }
  const r = await db.query<ChargeRow>(
    `update builder_multi_charges
        set status = 'needs_customer_action', link_session_id = $2, payment_url = $3, link_expires_at = $4,
            error = $5, updated_at = $6
      where id = $1 and status = 'charging' returning *`,
    [row.id, session.id, session.url, new Date(closes).toISOString(), why.slice(0, 200), nowIso()],
  );
  const now = r.rows[0];
  if (!now) {
    const fresh = (await rowByEvent(db, row.event_id))!;
    return fresh.status === "charged" ? charged(fresh, true) : fresh.status === "needs_customer_action" ? waiting(fresh) : later("Ask again in a minute.");
  }
  await logEvent(db, {
    cartId: cart.id, giftId: gift.id, actor: "paper", action: "change_needs_buyer",
    detail: { cents: row.amount_cents, taxCents: row.tax_cents, why, paperEvent: row.event_id },
  });
  try {
    await mail().send(
      cart.buyer_email,
      chargeLinkEmail(cart, gift, total(row), row.description, session.url, !!card),
      `ma-charge-link-${row.id}`,
    );
  } catch (e) {
    console.error(`multi: the payment link for ${gift.ref} wasn't emailed: ${e instanceof Error ? e.message : e}`);
    await alertStaff(`ma-charge-link-${row.id}`, `Order ${cart.ref}: a payment link for a change wasn't emailed`, [
      `The buyer must pay ${usd(total(row))} for a change to ${gift.ref}, and the email with the link failed.`,
      `Send them the link by hand (open until ${new Date(closes).toISOString()}): ${session.url}`,
    ]);
  }
  return waiting(now);
}

/** What happened to a payment already made (a charge still processing, or
 *  one taken over): read it, never ask Stripe to make it again. */
function settledBy(pi: StripePaymentIntent): "charged" | "declined" | "processing" {
  if (pi.status === "succeeded") return "charged";
  if (pi.status === "processing") return "processing";
  return "declined";
}

export async function handleChargeRequested(db: Db, n: PaperNotice): Promise<NoticeResult> {
  const eventId = n.rawEventId ?? "";
  if (!eventId || eventId.length > 200) return refuse("The request has no eventId (or one over 200 characters). Nothing was charged.");
  const cents = n.amountCents;

  // A repeated eventId answers from what is stored FIRST, before the switch
  // or any other check: a charge that went through always answers
  // already_charged, never a refusal (Paper's rule, channel-charges.md).
  let row = await rowByEvent(db, eventId);
  let gift: GiftRow;
  let cart: CartRow;
  if (row) {
    if (row.status === "charged") {
      if (row.amount_cents !== cents || !(await giftIs(db, row.gift_id, n.unitRef ?? ""))) {
        console.error(`multi: charge request ${eventId} came again for a different piñata or amount; answered with the charge made`);
      }
      return charged(row, true);
    }
    gift = (await db.query<GiftRow>(`select * from builder_multi_gifts where id = $1`, [row.gift_id])).rows[0];
    cart = (await cartById(db, row.cart_id))!;
    if (gift.ref !== n.unitRef || cart.ref !== n.reference || row.amount_cents !== cents) {
      return refuse("That eventId was already used for a different piñata or amount. Nothing was charged.");
    }
  } else {
    if (!paperChargesOn()) return refuse("Charging the buyer from Paper is switched off on the builder (PAPER_CHARGES). Nothing was charged.");
    if (!n.unitRef || !n.reference) return refuse("The request names no piñata. Nothing was charged.");
    const found = await db.query<GiftRow>(
      `select g.* from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
        where g.ref = $1 and c.ref = $2 and c.fulfillment = 'paper' and c.status = 'paid'`,
      [n.unitRef, n.reference],
    );
    if (!found.rows[0]) return refuse("No paid builder piñata has that reference.");
    gift = found.rows[0];
    cart = (await cartById(db, gift.cart_id))!;
  }

  if (row) {
    // The same eventId again: the charge's state now, never a second charge.
    if (row.status === "failed") return refuse(row.error ?? "This charge ended without payment.");
    const stop = row.payment_intent ? null : await blocked(db, cart, gift);
    if (row.status === "needs_customer_action") {
      if (row.link_session_id) {
        try {
          const s = await stripe().retrieveSession(row.link_session_id);
          if (s.payment_status === "paid" && s.payment_intent && s.amount_total === total(row)) {
            return charged(await markCharged(db, cart, gift, row, String(s.payment_intent), "link"), true);
          }
          if (stop) {
            // Close the page first; only a page Stripe says is closed (and
            // unpaid) ends the request. A page paid meanwhile stays a charge.
            const closed = s.status === "open" ? await stripe().expireSession(s.id) : s;
            if (closed.status === "expired" && closed.payment_status !== "paid") return fail(db, row, stop);
            return later("Couldn't close the payment page just now; ask again in a minute.");
          }
          if (s.status === "expired" && s.payment_status !== "paid") {
            return fail(db, row, "The buyer didn't pay the payment page before it closed. Nothing was charged.");
          }
        } catch {
          /* Stripe silent: answer with what we know */
        }
      }
      if (ms(row.link_expires_at) && ms(row.link_expires_at) < Date.now()) {
        return later("Couldn't check whether the buyer paid before the page closed; ask again in a minute.");
      }
      return waiting(row);
    }
    // status charging: under way, or cut off
    if (Date.now() - ms(row.claimed_at) < STALE_CLAIM_MS) return later("This charge is already under way. Ask again in a minute.", "charge under way");
    // A cut-off attempt may have reached Stripe. With the piñata now refunded
    // or disputed, or Stripe's key memory nearly gone, trying again could
    // charge a second time, and refusing could deny a charge that went
    // through: a person checks Stripe. Until then the answer is "not known".
    const tooOld = Date.now() - ms(row.created_at) > KEY_SAFE_MS;
    if (!row.payment_intent && (tooOld || stop || !paperChargesOn())) {
      const why = `Unknown whether ${usd(total(row))} was charged for ${gift.ref} (request ${row.event_id}): check Stripe (metadata paper_event = ${row.event_id}).`;
      await alertStaff(`ma-charge-unknown-${row.id}`, `Order ${cart.ref}: a change charge needs checking in Stripe`, [
        why,
        stop ?? (tooOld ? "Stripe no longer protects a retry from charging twice." : "PAPER_CHARGES is off, so it isn't tried again."),
        `Charges on this order: ${staffUrl(cart.host, cart.id)}`,
      ]);
      return later("It isn't known whether this charge went through; a person is checking it in Stripe. Ask again later.", "charge unknown");
    }
    const took = await db.query<ChargeRow>(
      `update builder_multi_charges set claimed_at = $2, updated_at = $2 where id = $1 and status = 'charging' and claimed_at = $3 returning *`,
      [row.id, nowIso(), row.claimed_at],
    );
    if (!took.rows[0]) return later("This charge is already under way. Ask again in a minute.", "charge under way");
    row = took.rows[0];
  } else {
    const stop = await blocked(db, cart, gift);
    if (stop) return refuse(stop);
    if (!Number.isInteger(cents) || (cents as number) <= 0) return refuse("The amount to charge must be a whole number of cents above zero.");
    const kind = n.kind === "shipping_upgrade" ? "shipping_upgrade" : "other";
    let tax: { cents: number; calcId: string | null };
    try {
      tax = await taxFor(gift, cents as number, kind);
    } catch (e) {
      console.error(`multi: no sales tax for a change to ${gift.ref}: ${e instanceof Error ? e.message : e}`);
      return later("Sales tax couldn't be worked out just now; nothing was charged. Ask again in a minute.");
    }
    const now = nowIso();
    const ins = await db.query<ChargeRow>(
      `insert into builder_multi_charges
         (id, event_id, cart_id, gift_id, amount_cents, tax_cents, tax_calc_id, kind, description, reason, requested_by,
          status, claimed_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'charging', $12, $12, $12)
       on conflict (event_id) do nothing returning *`,
      [newId("mch"), eventId, cart.id, gift.id, cents, tax.cents, tax.calcId, kind,
        clean(n.description, 200) || "A change you asked us to make", clean(n.reason, 500) || "(none)",
        clean(n.requestedBy, 60) || null, now],
    );
    if (!ins.rows[0]) return later("This charge is already under way. Ask again in a minute.", "charge under way");
    row = ins.rows[0];
  }

  // A payment Stripe already made for this request (it was processing):
  // read it, don't make it again.
  if (row.payment_intent) {
    try {
      const pi = await stripe().paymentIntent(row.payment_intent);
      const state = settledBy(pi);
      if (state === "charged") return charged(await markCharged(db, cart, gift, row, pi.id, "saved card"), false);
      if (state === "processing") return later("Stripe is still processing this charge. Ask again in a few minutes.");
      if (!paperChargesOn()) return fail(db, row, `The card wasn't charged (the payment ended ${pi.status}) and charging from Paper is now switched off on the builder.`);
      return offerLink(db, cart, gift, row, null, `the saved card's payment ended ${pi.status}`);
    } catch {
      return later("Stripe didn't answer; ask again in a minute (it can't be charged twice).");
    }
  }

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
      cents: total(row),
      // one key per request: a retry (or a cut-off call taken over) gets
      // Stripe's first answer, never a second charge
      key: `ma-charge-${row.id}`,
      description: `Piñatagrams order ${cart.ref}: ${row.description}`.slice(0, 300),
      meta: {
        cart_id: cart.id, cart_ref: cart.ref, unit_ref: gift.ref, paper_event: row.event_id,
        charge_id: row.id, source: "builder-multi-charge",
      },
    });
    if (pi.status === "succeeded" && pi.amount === total(row)) {
      return charged(await markCharged(db, cart, gift, row, pi.id, "saved card"), false);
    }
    if (pi.status === "processing") {
      // Remember the payment: the next ask reads it instead of replaying the request.
      await db.query(`update builder_multi_charges set payment_intent = $2, updated_at = $3 where id = $1 and status = 'charging'`, [
        row.id, pi.id, nowIso(),
      ]);
      return later("Stripe is still processing this charge. Ask again in a few minutes.");
    }
    if (pi.status === "requires_action" || pi.status === "requires_payment_method") {
      return offerLink(db, cart, gift, row, card, `the bank wants the buyer (${pi.status})`);
    }
    console.error(`multi: charge for ${gift.ref} came back ${pi.status} (${pi.amount} cents)`);
    return later("Stripe's answer wasn't clear. Ask again in a few minutes (it can't be charged twice).");
  } catch (e) {
    // Only a card decline (or the bank wanting the buyer) sends the buyer a
    // payment page. Anything else — Stripe busy, a key in use, a set-up
    // problem — is "not known yet": nothing is decided on it.
    if (e instanceof StripeError && (e.type === "card_error" || e.status === 402)) {
      return offerLink(db, cart, gift, row, card, `card not charged: ${e.declineCode ?? e.code ?? e.status}`);
    }
    console.error(`multi: charge for ${gift.ref} got no clear answer: ${e instanceof Error ? e.message : e}`);
    return later("Stripe didn't give a clear answer, so it isn't known yet whether the card was charged. Ask again in a minute (it can't be charged twice).");
  }
}

/** Stripe's webhook: a change's payment page was paid. */
export async function chargeLinkPaid(db: Db, session: StripeSession): Promise<"charged" | "not ours" | "not paid"> {
  const id = session.client_reference_id;
  if (!id || !id.startsWith("mch_")) return "not ours";
  const row = (await db.query<ChargeRow>(`select * from builder_multi_charges where id = $1`, [id])).rows[0];
  if (!row) return "not ours";
  if (session.payment_status !== "paid" || !session.payment_intent || session.amount_total !== total(row)) return "not paid";
  const cart = (await cartById(db, row.cart_id))!;
  const gift = (await db.query<GiftRow>(`select * from builder_multi_gifts where id = $1`, [row.gift_id])).rows[0];
  if (row.link_session_id !== session.id) {
    // Paid through a page this request no longer points at: the money is
    // real, so it counts — and a person checks nothing else was paid.
    await alertStaff(`ma-charge-otherpage-${row.id}`, `Order ${cart.ref}: a change was paid through an unexpected page`, [
      `Stripe page ${session.id} paid ${usd(total(row))} for a change to ${gift.ref}; the builder expected ${row.link_session_id ?? "none"}.`,
      `Check Stripe for a second payment for the same change: ${staffUrl(cart.host, cart.id)}`,
    ]);
  }
  if (row.status === "charged" && row.payment_intent && row.payment_intent !== String(session.payment_intent)) {
    await flagForReview(db, cart.id, `A change to ${gift.ref} was paid twice in Stripe (${row.payment_intent} and ${session.payment_intent}): refund one`);
    return "charged";
  }
  await markCharged(db, cart, gift, row, String(session.payment_intent), "link");
  return "charged";
}

/** Stripe's webhook about a payment that is a change's (dispute, refund in
 *  the dashboard): the cart it belongs to, or null. */
export async function cartOfChargePayment(db: Db, paymentIntent: string): Promise<{ cartId: string; giftRef: string } | null> {
  const r = await db.query<{ cart_id: string; ref: string }>(
    `select c.cart_id, g.ref from builder_multi_charges c join builder_multi_gifts g on g.id = c.gift_id where c.payment_intent = $1`,
    [paymentIntent],
  );
  return r.rows[0] ? { cartId: r.rows[0].cart_id, giftRef: r.rows[0].ref } : null;
}

/** The sweep: a charge left "under way" for hours (Paper stopped asking).
 *  A person is told once; nothing is charged from here. */
export async function staleCharges(db: Db): Promise<number> {
  const r = await db.query<ChargeRow & { cart_ref: string; host: string }>(
    `select ch.*, c.ref as cart_ref, c.host from builder_multi_charges ch join builder_multi_carts c on c.id = ch.cart_id
      where ch.status = 'charging' and ch.created_at < $1::timestamptz`,
    [new Date(Date.now() - 2 * 3_600_000).toISOString()],
  );
  for (const row of r.rows) {
    await alertStaff(`ma-charge-stuck-${row.id}`, `Order ${row.cart_ref}: a change charge is stuck`, [
      `Paper asked to charge ${usd(total(row))} (request ${row.event_id}) and it isn't known whether the card was charged.`,
      `Check Stripe (metadata paper_event = ${row.event_id}), then ask Paper's staff to press Ask again: ${staffUrl(row.host, row.cart_id)}`,
    ]);
  }
  return r.rows.length;
}
