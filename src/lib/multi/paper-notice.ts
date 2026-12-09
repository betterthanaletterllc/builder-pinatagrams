import { createHash } from "node:crypto";
import { handleChargeRequested } from "./charge";
import { alertStaff, staffUrl } from "./alert";
import { KEY_MEMORY_MS } from "./settle";
import type { Db } from "./db";
import { PRIORITY_LABEL, serviceLabel, switchNotice } from "./carrier-label";
import { paper, type PaperNotice, type PaperUnitStatus } from "./paper";
import { fedexCannotDeliver } from "./paper-contract";
import { carrierChangedEmail, mail, shippedEmail } from "./receipt";
import { refundedOutside, refundGift } from "./refund";
import { cartById, giftsOf, logEvent, nowIso } from "./store";
import type { CartRow, GiftRow } from "./types";

/**
 * Shipping news for carts that went to Paper Next: save each piñata's
 * tracking and send the BUYER its shipped email — one per piñata and
 * tracking number. Shopify sent these for Shopify orders; for carts that go
 * straight to Paper nobody else will.
 *
 * The rule everything here follows: the buyer is only ever told what Paper
 * says RIGHT NOW. Paper announces a shipment ("unit.shipped") but never a
 * label being voided, so a notice is only a hint to go and ask
 * (GET /api/intake/orders/{reference}); what that answers is what is saved
 * and emailed. The daily sweep asks too, for every cart with a piñata that
 * hasn't shipped — so a notice that never arrives, or arrives before Paper
 * can answer, is caught up within a day.
 *
 * To Paper's notice: 200 = dealt with; 500 = "send it again" (Paper keeps
 * notices in a durable outbox and retries).
 */

export type NoticeResult = {
  status: 200 | 422 | 500 | 503;
  outcome: string;
  /** When set, the exact answer Paper's contract asks for (refund requests). */
  body?: Record<string, unknown>;
};

const https = (u: string | null) => (u && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : "");
/** Paper's word for "it has gone" (docs/overnight/intake-orders.md). A unit
 *  that is only `labelled` has a tracking number but has NOT shipped yet —
 *  its label was bought ahead of its ship day — and the buyer isn't told. */
const SHIPPED = "shipped";

/** Send one piñata's shipped email (once per tracking number). true = sent. */
export async function sendShippedEmail(db: Db, cart: CartRow, gift: GiftRow): Promise<boolean> {
  if (gift.shipped_mail === "sent") return true;
  // Nothing to say about a piñata that was cancelled before it shipped.
  if (!gift.shipped_at || gift.order_status === "canceled") return true;
  if (gift.shipped_mail_hold) return false; // a person decides (staffResendShipped)
  const now = nowIso();
  // Resend remembers a key for 24 hours. A send whose outcome is unclear
  // (no answer, or the server stopped mid-send) is retried with the same
  // key only within 23 hours of its FIRST try; after that nobody can know
  // whether it went, so it is held for a person instead of risking a
  // second copy (lib/multi/settle KEY_MEMORY_MS).
  const held = await db.query(
    `update builder_multi_gifts
        set shipped_mail = 'failed', updated_at = $3,
            shipped_mail_hold = 'not sure whether it was sent (no answer from the mailer) — check, then send it again'
      where id = $1 and shipped_mail in ('sending', 'failed') and shipped_mail_hold is null
        and shipped_mail_first_at < $2::timestamptz
      returning id`,
    [gift.id, new Date(Date.now() - KEY_MEMORY_MS).toISOString(), now],
  );
  if (held.rows[0]) {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "system", action: "shipped_email_held" });
    return false;
  }
  const claim = await db.query<GiftRow>(
    `update builder_multi_gifts
        set shipped_mail = 'sending', shipped_mail_at = $2, updated_at = $2,
            shipped_mail_first_at = coalesce(shipped_mail_first_at, $2)
      where id = $1 and shipped_mail_hold is null
        and (shipped_mail in ('none', 'failed')
             or (shipped_mail = 'sending' and shipped_mail_at < $3::timestamptz))
      returning *`,
    [gift.id, now, new Date(Date.now() - 10 * 60_000).toISOString()],
  );
  const mine = claim.rows[0];
  if (!mine) return false;
  const tracking = mine.tracking_number ?? "";
  // What the buyer was told before decides what this email says:
  //   nothing yet                      → "has shipped"
  //   "has shipped", no number          → here is its tracking number
  //   a number that no longer works     → here is the new one
  // and a repeat of what they already have is not sent at all.
  const told = mine.shipped_mails > 0;
  const kind = !told ? "first" : !mine.mailed_tracking ? "added" : "replaced";
  if (told && (!tracking || tracking === mine.mailed_tracking)) {
    await db.query(
      `update builder_multi_gifts set shipped_mail = 'sent', updated_at = $2 where id = $1 and shipped_mail = 'sending'`,
      [gift.id, nowIso()],
    );
    return true;
  }
  try {
    // The key carries the tracking number: the same shipment is never
    // emailed twice, and a replaced label gets its own email.
    await mail().send(
      cart.buyer_email,
      shippedEmail(cart, mine, { kind }),
      `ma-shipped-${gift.id}-${tracking || "no-tracking"}${mine.shipped_mail_resends > 0 ? `-r${mine.shipped_mail_resends}` : ""}`.slice(0, 200),
    );
    // Recorded as sent for THE NUMBER IN THIS EMAIL. If a newer number
    // arrived while it was being sent, it stays owed, and goes next.
    await db.query(
      `update builder_multi_gifts
          set shipped_mails = shipped_mails + 1, mailed_tracking = $3, shipped_mail_at = $2, updated_at = $2,
              shipped_mail = case when coalesce(tracking_number, '') = $4 then 'sent' else 'none' end,
              shipped_mail_first_at = case when coalesce(tracking_number, '') = $4 then shipped_mail_first_at else null end
        where id = $1`,
      [gift.id, nowIso(), tracking || null, tracking],
    );
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "system", action: "shipped_email_sent" });
    return true;
  } catch (e) {
    await db.query(
      `update builder_multi_gifts set shipped_mail = 'failed', updated_at = $2 where id = $1 and shipped_mail = 'sending'`,
      [gift.id, nowIso()],
    );
    console.error(`multi: shipped email for ${gift.ref} failed: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/**
 * Keep what Paper says about a unit, and tell a person when it needs one:
 *   - "cancelled" by someone in Paper while the buyer was NOT refunded —
 *     the buyer paid for something that won't be made;
 *   - "held": Paper couldn't copy its design file, so it won't be printed
 *     until that is sorted out (Paper retries hourly; it is on Paper's own
 *     Home page too).
 * The staff page shows both, with the refund button beside them.
 */
async function notePaperStatus(db: Db, cart: CartRow, gift: GiftRow, status: string): Promise<void> {
  const st = status.slice(0, 40);
  if (gift.paper_status === st) return;
  await db.query(`update builder_multi_gifts set paper_status = $2, updated_at = $3 where id = $1`, [gift.id, st, nowIso()]);
  gift.paper_status = st;
  const unrefunded = gift.refund_status === "none" && gift.order_status === "created";
  if (st === "cancelled" && unrefunded) {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "paper", action: "cancelled_in_paper_not_refunded" });
    await alertStaff(`ma-paper-cancelled-${gift.id}`, `Group order ${cart.ref}: a piñata was cancelled in Paper but not refunded`, [
      `${gift.ref} was cancelled in Paper, so it won't be made — but the buyer has NOT been refunded.`,
      "Refund it (or ask Paper why it was cancelled) on its staff page:",
      staffUrl(cart.host, cart.id),
    ]);
  }
  if (st === "held" && unrefunded) {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "paper", action: "held_in_paper" });
    await alertStaff(`ma-paper-held-${gift.id}`, `Group order ${cart.ref}: a piñata is held at Paper`, [
      `${gift.ref} is held at Paper: it couldn't copy its design file, so it won't be printed until that is sorted out. Paper tries again every hour.`,
      "Its staff page:",
      staffUrl(cart.host, cart.id),
    ]);
  }
}

/**
 * Make one piñata agree with what Paper says about it now, then send any
 * email that is due. Returns what was found.
 */
/* --- Paper moved a FedEx piñata to USPS Priority ------------------------------ */

/** One recipient's address, as a short fingerprint (an email key; never shown). */
const RECIPIENT_FIELDS = ["name", "address1", "address2", "city", "province", "zip"] as const;
const recipientKey = (g: GiftRow) =>
  createHash("sha256")
    .update(JSON.stringify(RECIPIENT_FIELDS.map((k) => String(g.recipient[k] ?? "").trim().toLowerCase())))
    .digest("hex")
    .slice(0, 24);

/**
 * The owner's rule (2026-12-08): FedEx can't reach a PO box or a military
 * address, so Paper ships such a piñata by USPS Priority Mail and says so
 * ("unit.carrier_changed"). The cart page already switches the ones it can
 * see before payment; this is for the ones Paper catches after. Saved on the
 * gift (so the confirmation page and staff page say Priority) and the buyer
 * gets ONE email for that recipient. Returns false only when that email is
 * still owed (it is tried again by the next notice or the daily sweep).
 */
export async function noteCarrierChange(
  db: Db,
  cart: CartRow,
  gift: GiftRow,
  /** Paper's reason, from its notice: "po_box", "military" or another code. */
  paperSaid: { reason?: string; reasonText?: string; service?: string } = {},
): Promise<boolean> {
  let row = gift;
  if (gift.carrier === "fedex") {
    const a = gift.recipient;
    // Paper's reason when it gave a known one; else what the builder sees;
    // else Paper's own sentence (shown only for a reason code it has no words for).
    const known = paperSaid.reason === "po_box" || paperSaid.reason === "military" ? paperSaid.reason : null;
    const why = known ?? (paperSaid.reason ? "other" : (fedexCannotDeliver({ ...a, state: a.province }) ?? "other"));
    // What the buyer sees from now on: the service Paper named (plain
    // "USPS" when it named none), not "FedEx delivery".
    const label = serviceLabel(paperSaid.service);
    const rows = (gift.summary.rows ?? []).map((x) => (x.label === "FedEx delivery" ? { ...x, label } : x));
    const guaranteeCents = rows.find((x) => x.label === "Guaranteed delivery date")?.cents ?? 0;
    const switched = await db.query<GiftRow>(
      `update builder_multi_gifts
          set carrier = 'usps', carrier_changed_at = $2, updated_at = $2,
              summary = summary || $3::jsonb
        where id = $1 and carrier = 'fedex'
        returning *`,
      [gift.id, nowIso(), JSON.stringify({ carrierLabel: label, notice: switchNotice(why, why === "other" ? (paperSaid.reasonText ?? "") : "", label), rows })],
    );
    if (switched.rows[0]) {
      row = switched.rows[0];
      await logEvent(db, {
        cartId: cart.id, giftId: gift.id, actor: "paper", action: "carrier_changed",
        detail: { to: "usps", why, ...(paperSaid.reason ? { reason: paperSaid.reason.slice(0, 40) } : {}) },
      });
      // A paid guaranteed date can't be kept by Priority: a person decides
      // the refund of that fee (the builder refunds whole piñatas only).
      if (guaranteeCents > 0) {
        await alertStaff(`ma-carrier-guarantee-${gift.id}`, `Group order ${cart.ref}: refund a guaranteed-date fee`, [
          `Paper moved piñata ${gift.ref} from FedEx to ${label}. The buyer paid $${(guaranteeCents / 100).toFixed(2)} for a guaranteed date, which USPS can't keep.`,
          `Refund that amount in Stripe: ${staffUrl(cart.host, cart.id)}`,
        ]);
      }
    } else {
      row = (await giftsOf(db, cart.id)).find((g) => g.id === gift.id) ?? gift;
    }
  }
  // Told before payment (the cart switched it) or told already: nothing to send.
  if (!row.carrier_changed_at || row.carrier_mail === "sent") return true;
  // Nothing to say about a piñata that is being refunded or was cancelled.
  if (row.order_status === "canceled" || row.refund_status !== "none" || row.paper_status === "cancelled") return true;
  // One email per RECIPIENT: two piñatas to the same address that Paper
  // both moved are one explanation (same key, and skipped once one went).
  const same = (await giftsOf(db, cart.id)).filter((g) => g.id !== row.id && recipientKey(g) === recipientKey(row));
  if (same.some((g) => g.carrier_mail === "sent" && g.carrier_changed_at)) {
    await db.query(`update builder_multi_gifts set carrier_mail = 'sent', carrier_mail_at = $2 where id = $1`, [row.id, nowIso()]);
    return true;
  }
  const now = nowIso();
  // Same rule as every other email: one key, and only within the mailer's
  // memory. Past that, a person is told and the builder stops trying
  // ('sent' here means "no longer the builder's to send").
  const held = await db.query(
    `update builder_multi_gifts set carrier_mail = 'sent', updated_at = $3
      where id = $1 and carrier_mail in ('sending', 'failed') and carrier_mail_first_at < $2::timestamptz
      returning id`,
    [row.id, new Date(Date.now() - KEY_MEMORY_MS).toISOString(), now],
  );
  if (held.rows[0]) {
    await alertStaff(`ma-carrier-mail-${row.id}`, `Group order ${cart.ref}: Priority email may not have gone`, [
      `Paper moved piñata ${row.ref} from FedEx to ${row.summary.carrierLabel ?? "USPS"}, and the builder couldn't tell whether the email telling the buyer went out.`,
      `Check the mailer's log and, if needed, write to the buyer yourself: ${staffUrl(cart.host, cart.id)}`,
    ]);
    await logEvent(db, { cartId: cart.id, giftId: row.id, actor: "system", action: "carrier_email_unclear" });
    return true;
  }
  const claim = await db.query<GiftRow>(
    `update builder_multi_gifts
        set carrier_mail = 'sending', carrier_mail_at = $2, updated_at = $2,
            carrier_mail_first_at = coalesce(carrier_mail_first_at, $2)
      where id = $1 and (carrier_mail in ('none', 'failed')
                         or (carrier_mail = 'sending' and carrier_mail_at < $3::timestamptz))
      returning *`,
    [row.id, now, new Date(Date.now() - 10 * 60_000).toISOString()],
  );
  const mine = claim.rows[0];
  if (!mine) return false;
  try {
    await mail().send(cart.buyer_email, carrierChangedEmail(cart, mine), `ma-carrier-${cart.id}-${recipientKey(mine)}`.slice(0, 200));
    await db.query(`update builder_multi_gifts set carrier_mail = 'sent', carrier_mail_at = $2 where id = $1`, [mine.id, nowIso()]);
    await logEvent(db, { cartId: cart.id, giftId: mine.id, actor: "system", action: "carrier_email_sent" });
    return true;
  } catch (e) {
    console.error(`multi: Priority email for ${mine.ref} failed: ${e instanceof Error ? e.message : e}`);
    await db.query(`update builder_multi_gifts set carrier_mail = 'failed', carrier_mail_at = $2 where id = $1`, [mine.id, nowIso()]);
    return false;
  }
}

async function syncGift(
  db: Db,
  cart: CartRow,
  gift: GiftRow,
  unit: PaperUnitStatus,
  shippedAtHint?: string,
): Promise<"shipped" | "not shipped" | "email pending"> {
  const tracking = (unit.trackingNumber ?? "").slice(0, 80);
  await notePaperStatus(db, cart, gift, unit.status);
  // Paper says it goes USPS while the cart says FedEx: Paper switched it.
  // (Also catches up a "unit.carrier_changed" notice that never arrived,
  // and an email about it that didn't go.)
  if ((gift.carrier === "fedex" && unit.carrier === "usps") || (gift.carrier_changed_at && gift.carrier_mail !== "sent")) {
    await noteCarrierChange(db, cart, gift);
    gift = (await giftsOf(db, cart.id)).find((g) => g.id === gift.id) ?? gift;
  }
  if (unit.status !== SHIPPED) {
    // Not shipped at Paper now (scheduled, being made, labelled ahead of
    // its day, held, cancelled — or shipped and then un-shipped by a voided
    // label). If we were holding a shipment the buyer was never told about,
    // forget it.
    if (gift.shipped_at && gift.shipped_mails === 0 && gift.shipped_mail !== "sending") {
      await db.query(
        `update builder_multi_gifts
            set tracking_carrier = null, tracking_number = null, tracking_url = null, shipped_at = null,
                shipped_mail = 'none', updated_at = $2
          where id = $1`,
        [gift.id, nowIso()],
      );
      await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "paper", action: "label_voided_before_email" });
    }
    return "not shipped";
  }
  // Shipped. (A person in Paper can mark a piñata shipped without a
  // tracking number: the buyer is still told it is on its way.)
  let row = gift;
  if (!gift.shipped_at || (gift.tracking_number ?? "") !== tracking) {
    const at = shippedAtHint && Number.isFinite(Date.parse(shippedAtHint)) ? new Date(shippedAtHint).toISOString() : nowIso();
    const saved = await db.query<GiftRow>(
      `update builder_multi_gifts
          set tracking_carrier = $2, tracking_number = $3, tracking_url = $4,
              shipped_at = coalesce(shipped_at, $5), updated_at = $6,
              shipped_mail = case when shipped_mail = 'sending' then 'sending' else 'none' end,
              shipped_mail_first_at = case when shipped_mail = 'sending' then shipped_mail_first_at else null end
        where id = $1 and (shipped_at is null or coalesce(tracking_number, '') <> coalesce($3, ''))
        returning *`,
      [gift.id, (unit.carrier ?? gift.carrier).slice(0, 40), tracking || null, https(unit.trackingUrl).slice(0, 500), at, nowIso()],
    );
    if (saved.rows[0]) {
      row = saved.rows[0];
      await logEvent(db, {
        cartId: cart.id, giftId: gift.id, actor: "paper",
        action: gift.shipped_at ? "tracking_replaced" : "shipped",
        detail: { tracking },
      });
    } else {
      row = (await giftsOf(db, cart.id)).find((g) => g.id === gift.id) ?? gift;
    }
  }
  return (await sendShippedEmail(db, cart, row)) ? "shipped" : "email pending";
}

export async function handlePaperNotice(db: Db, n: PaperNotice): Promise<NoticeResult> {
  if (n.event === "unit.refund_requested") return handleRefundRequested(db, n);
  // phase 3: charge the saved card for a change (lib/multi/charge)
  if (n.event === "unit.charge_requested") return handleChargeRequested(db, n);
  if (n.event === "unit.carrier_changed" && n.unitRef && n.reference) return handleCarrierChanged(db, n);
  if (n.event !== "unit.shipped" || !n.unitRef || !n.reference) return { status: 200, outcome: "ignored" };
  const found = await db.query<GiftRow>(
    `select g.* from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
      where g.ref = $1 and c.ref = $2 and c.fulfillment = 'paper' and c.status = 'paid'`,
    [n.unitRef, n.reference],
  );
  const gift = found.rows[0];
  if (!gift) return { status: 200, outcome: "not ours" };
  const cart = (await cartById(db, gift.cart_id))!;
  await db.query(
    `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ($1, $2, $3, $4, 'received')
     on conflict (id) do nothing`,
    [`paper:${n.eventId}`.slice(0, 200), n.event, cart.id, nowIso()],
  );

  // What does Paper say about this unit right now?
  let unit: PaperUnitStatus | null;
  try {
    unit = (await paper().status(n.reference))?.find((u) => u.unitRef === n.unitRef) ?? null;
  } catch (e) {
    console.error(`multi: couldn't confirm ${n.unitRef} with Paper: ${e instanceof Error ? e.message : e}`);
    return { status: 500, outcome: "couldn't confirm with Paper" };
  }
  // Paper announced a unit its own status page doesn't show: never guess,
  // and never drop it — ask to be told again.
  if (!unit) return { status: 500, outcome: "couldn't confirm with Paper" };

  const state = await syncGift(db, cart, gift, unit, n.shippedAt);
  if (state === "not shipped") {
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "paper", action: "shipped_notice_out_of_date",
      detail: { noticeTracking: n.trackingNumber },
    });
    return { status: 200, outcome: "out of date" };
  }
  // The shipment is saved either way; an email that didn't go is retried
  // by the daily sweep, so Paper needn't keep re-sending.
  return { status: 200, outcome: state === "shipped" ? "shipped" : "shipped, email pending" };
}

/* --- Refunds started in Paper (round 2, contract C) ------------------------- */

/** A payment older than this can't be refunded through Stripe reliably. */
export const REFUND_MAX_AGE_DAYS = 180;

/**
 * "unit.refund_requested": staff refunded a piñata from Paper's order page.
 * Refunded here through Stripe with the same code as the staff page
 * (lib/multi/refund), and the buyer gets the usual refund email. Answers:
 *   200 { result: "refunded", refundId, amountCents }        — done now (the
 *       same answer again for the same eventId);
 *   200 { result: "already_refunded", refundId, amountCents } — refunded before;
 *   422 { error } — no such piñata, more than was paid, a part of it (only a
 *       whole piñata, for now), a disputed payment, or too old;
 *   503 { error } — not now (someone else is refunding it, Stripe didn't
 *       answer): ask again.
 * Paper cancels the piñata itself if its staff chose "cancel and refund";
 * nothing is cancelled at Paper from here.
 */
async function handleRefundRequested(db: Db, n: PaperNotice): Promise<NoticeResult> {
  // (Paper shows this sentence to its staff; at most 300 characters)
  const refuse = (error: string): NoticeResult => ({ status: 422, outcome: "refund refused", body: { error: error.slice(0, 300) } });
  if (!n.unitRef || !n.reference) return refuse("The request names no piñata.");
  const found = await db.query<GiftRow>(
    `select g.* from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
      where g.ref = $1 and c.ref = $2 and c.fulfillment = 'paper' and c.status = 'paid'`,
    [n.unitRef, n.reference],
  );
  let gift = found.rows[0];
  if (!gift) return refuse("No paid group-order piñata has that reference.");
  const cart = (await cartById(db, gift.cart_id))!;
  const id = `paper:${n.eventId}`.slice(0, 200);
  const done = (result: "refunded" | "already_refunded", refundId: string, cents: number): NoticeResult => ({
    status: 200,
    outcome: result,
    body: { result, refundId, amountCents: cents },
  });

  // The same request again (a person in Paper pressed "Ask again": the same
  // bytes and eventId): the first answer's refund, never a second refund.
  const seen = await db.query<{ outcome: string }>(`select outcome from builder_multi_events where id = $1`, [id]);
  const before = /^refunded:([^:]+):(\d+)$/.exec(seen.rows[0]?.outcome ?? "");
  if (before) return done("already_refunded", before[1], Number(before[2]));
  // This very request claimed the refund before and it didn't finish (Paper
  // heard 503): carry the same refund on. (Recorded with the claim itself:
  // a request that lost the claim to another one is not "ours".)
  const ours = gift.refund_event_id === n.eventId && !!n.eventId;
  if (ours && gift.refund_status === "refunded" && gift.stripe_refund_id) {
    await db.query(`update builder_multi_events set outcome = $2 where id = $1`, [
      id,
      `refunded:${gift.stripe_refund_id}:${gift.refund_cents ?? gift.total_cents}`,
    ]);
    return done("already_refunded", gift.stripe_refund_id, gift.refund_cents ?? gift.total_cents);
  }
  // A NEW request for the whole of a piñata already refunded in full on the
  // staff page: that refund is the answer. (One refunded at another Paper
  // request's asking is refused below: Paper already has its answer.) Paper
  // records it (unit.refunded) and the hub drops a repeat of the same
  // refund id, so the hub's revenue and tax learn of staff-page refunds too.
  if (
    gift.refund_status === "refunded" && !gift.refund_event_id && gift.stripe_refund_id &&
    n.amountCents === gift.total_cents && (gift.refund_cents ?? gift.total_cents) === gift.total_cents
  ) {
    await db.query(
      `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set outcome = excluded.outcome`,
      [id, n.event, cart.id, nowIso(), `refunded:${gift.stripe_refund_id}:${gift.total_cents}`],
    );
    return done("already_refunded", gift.stripe_refund_id, gift.total_cents);
  }
  // A NEW request for a piñata refunded before (from Paper or the staff
  // page): more than was paid, counting that refund.
  if (gift.refund_status !== "none" && !ours) {
    const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
    return refuse(
      gift.refund_status === "refunded"
        ? `This piñata was already refunded in full (${usd(gift.refund_cents ?? gift.total_cents)}${gift.stripe_refund_id ? `, ${gift.stripe_refund_id}` : ""}).`
        : "A refund of this piñata is already under way on the builder's staff page; finish it there.",
    );
  }

  const cents = n.amountCents;
  if (!Number.isInteger(cents) || (cents as number) <= 0) return refuse("The amount to refund must be a whole number of cents above zero.");
  const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
  if ((cents as number) > gift.total_cents) {
    return refuse(`That is more than was paid for this piñata (${usd(gift.total_cents)}).`);
  }
  if ((cents as number) < gift.total_cents) {
    return refuse(`Only a whole piñata can be refunded from Paper for now: ${usd(gift.total_cents)}. For part of it, use Stripe and the builder's staff page.`);
  }
  const disputed = await db.query(`select 1 from builder_multi_log where cart_id = $1 and action = 'dispute' limit 1`, [cart.id]);
  if (disputed.rows[0]) return refuse("The buyer's bank has opened a dispute on this payment. Answer it in Stripe; it can't be refunded here.");
  // Money already went back around the builder (Stripe's dashboard), or the
  // cart waits for a person: refunding now could pay the same piñata twice.
  if (cart.needs_review) return refuse("A refund was made outside the staff page, or this order waits for a person; check Stripe and the builder's staff page.");
  try {
    if ((await refundedOutside(cart.stripe_payment_intent!)) > 0) {
      return refuse("A refund was made outside the staff page; check Stripe.");
    }
  } catch {
    return { status: 503, outcome: "couldn't check refunds", body: { error: "Stripe didn't answer; nothing was refunded. Ask again in a minute." } };
  }
  const paidMs = new Date(cart.paid_at ?? cart.created_at).getTime();
  if (Date.now() - paidMs > REFUND_MAX_AGE_DAYS * 86_400_000) {
    return refuse(`This payment is more than ${REFUND_MAX_AGE_DAYS} days old; refund it in Stripe by hand.`);
  }

  await db.query(
    `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ($1, $2, $3, $4, 'received')
     on conflict (id) do nothing`,
    [id, n.event, cart.id, nowIso()],
  );
  const by = (n.requestedBy ?? "").replace(/[^\w.@+-]/g, "").slice(0, 60);
  const r = await refundGift(db, gift.id, {
    actor: `Paper${by ? ` (${by})` : ""}`,
    reason: (n.reason ?? "").trim() || "Refund requested in Paper",
    fromPaper: true,
    evenIfShipped: true,
    paperEventId: n.eventId,
  });
  gift = (await giftsOf(db, cart.id)).find((g) => g.id === gift.id) ?? gift;
  // Someone else's refund (another request, or the staff page) holds this
  // piñata: not this request's money.
  if (gift.refund_event_id !== n.eventId) {
    return { status: 503, outcome: "refund held by another", body: { error: (r.ok ? r.message : r.error).slice(0, 300) } };
  }
  // The money went back (later steps, like the tax record, finish on the
  // staff page if they stopped): that is Paper's answer.
  if (gift.stripe_refund_id) {
    const c = gift.refund_cents ?? gift.total_cents;
    await db.query(`update builder_multi_events set outcome = $2 where id = $1`, [id, `refunded:${gift.stripe_refund_id}:${c}`]);
    return done("refunded", gift.stripe_refund_id, c);
  }
  console.error(`multi: Paper's refund request for ${gift.ref} didn't finish: ${r.ok ? r.message : r.error}`);
  return { status: 503, outcome: "refund not finished", body: { error: r.ok ? r.message : r.error } };
}

/** "unit.carrier_changed": Paper moved a FedEx piñata to USPS (Priority for
 *  a PO box or military address; any service when its staff switch one). */
async function handleCarrierChanged(db: Db, n: PaperNotice): Promise<NoticeResult> {
  const found = await db.query<GiftRow>(
    `select g.* from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
      where g.ref = $1 and c.ref = $2 and c.fulfillment = 'paper' and c.status = 'paid'`,
    [n.unitRef, n.reference],
  );
  const gift = found.rows[0];
  if (!gift) return { status: 200, outcome: "not ours" };
  const cart = (await cartById(db, gift.cart_id))!;
  // The same notice twice (Paper retries until it hears 200) does nothing new.
  const id = `paper:${n.eventId}`.slice(0, 200);
  const seen = await db.query<{ outcome: string }>(`select outcome from builder_multi_events where id = $1`, [id]);
  if (seen.rows[0]?.outcome === "handled") return { status: 200, outcome: "duplicate" };
  await db.query(
    `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ($1, $2, $3, $4, 'received')
     on conflict (id) do nothing`,
    [id, n.event, cart.id, nowIso()],
  );
  const to = (n.carrier || "usps").toLowerCase();
  // Back to FedEx after Paper's own switch (an address corrected to one
  // FedEx delivers to): the record says FedEx again. No email — FedEx is
  // what the buyer chose and paid for.
  if (to === "fedex" && gift.carrier === "usps" && gift.carrier_changed_at) {
    const was = gift.summary.carrierLabel ?? PRIORITY_LABEL;
    const rows = (gift.summary.rows ?? []).map((x) => (x.label === was || x.label === PRIORITY_LABEL ? { ...x, label: "FedEx delivery" } : x));
    const { carrierLabel: _l, notice: _n, ...rest } = gift.summary;
    await db.query(
      `update builder_multi_gifts set carrier = 'fedex', carrier_changed_at = null, updated_at = $2, summary = $3::jsonb
        where id = $1 and carrier = 'usps' and carrier_changed_at is not null`,
      [gift.id, nowIso(), JSON.stringify({ ...rest, rows })],
    );
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "paper", action: "carrier_changed_back",
      detail: { to: "fedex", reason: (n.reason ?? "").slice(0, 40) },
    });
    await db.query(`update builder_multi_events set outcome = 'handled' where id = $1`, [id]);
    return { status: 200, outcome: "carrier changed back" };
  }
  // Otherwise only the switch the owner allows: FedEx → USPS. Anything else
  // is a person's business, not an email.
  if (to !== "usps") {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "paper", action: "carrier_change_unexpected", detail: { to } });
    await alertStaff(`ma-carrier-odd-${gift.id}`, `Group order ${cart.ref}: Paper changed a carrier unexpectedly`, [
      `Paper says piñata ${gift.ref} now goes by "${to.slice(0, 40)}". The builder only expects FedEx → USPS Priority and sent no email.`,
      staffUrl(cart.host, cart.id),
    ]);
    await db.query(`update builder_multi_events set outcome = 'handled' where id = $1`, [id]);
    return { status: 200, outcome: "unexpected carrier" };
  }
  const done = await noteCarrierChange(db, cart, gift, { reason: n.reason, reasonText: n.reasonText, service: n.service });
  if (!done) return { status: 500, outcome: "email pending" };
  await db.query(`update builder_multi_events set outcome = 'handled' where id = $1`, [id]);
  return { status: 200, outcome: "carrier changed" };
}

/**
 * The sweep's part: ask Paper about every cart that still has a piñata on
 * its way out (not shipped yet, or shipped with its email still owed), and
 * catch up. Earliest delivery dates first. Returns emails sent.
 */
export async function reconcileShipping(db: Db, opts: { limit?: number; deadline?: number } = {}): Promise<number> {
  // Every cart gets its turn: the one asked about longest ago goes first,
  // so carts that can never finish (a buyer address the mailer refuses, a
  // piñata a person cancelled in Paper) can't crowd the others out.
  const due = await db.query<{ cart_id: string }>(
    `select g.cart_id from builder_multi_gifts g join builder_multi_carts c on c.id = g.cart_id
      where c.status = 'paid' and c.fulfillment = 'paper' and g.order_status = 'created'
        and (g.shipped_at is null or (g.shipped_mail <> 'sent' and g.shipped_mail_hold is null))
      group by g.cart_id, c.shipping_checked_at
      order by c.shipping_checked_at nulls first, min(g.delivery_date) limit $1`,
    [opts.limit ?? 60],
  );
  let sent = 0;
  let asked = 0;
  let failed = 0;
  for (const { cart_id } of due.rows) {
    if (opts.deadline && Date.now() > opts.deadline) break;
    const cart = await cartById(db, cart_id);
    if (!cart) continue;
    await db
      .query(`update builder_multi_carts set shipping_checked_at = $2 where id = $1`, [cart.id, nowIso()])
      .catch(() => {});
    let units: PaperUnitStatus[] | null;
    asked++;
    try {
      units = await paper().status(cart.ref);
    } catch (e) {
      failed++;
      console.error(`multi: couldn't ask Paper about ${cart.ref}: ${e instanceof Error ? e.message : e}`);
      continue;
    }
    if (!units) continue;
    for (const gift of await giftsOf(db, cart.id)) {
      if (gift.order_status !== "created") continue;
      const unit = units.find((u) => u.unitRef === gift.ref);
      if (!unit) continue;
      const before = gift.shipped_mails;
      const state = await syncGift(db, cart, gift, unit);
      if (state === "shipped" && (gift.shipped_mail !== "sent" || before === 0)) sent++;
    }
  }
  // Paper's status page failing for every cart means nobody is being told
  // their piñatas shipped. Say so (once a day).
  if (asked > 0 && failed === asked) {
    await alertStaff(`ma-paper-status-${new Date().toISOString().slice(0, 10)}`, "Group orders: Paper's status page isn't answering", [
      `The builder asked Paper where ${asked} group order${asked === 1 ? "" : "s"} stand, and every request failed.`,
      "Until it answers, buyers are not being emailed when their piñatas ship. Check that Paper is up and that its intake settings match the builder's.",
    ]);
  }
  return sent;
}

/** Staff: send a piñata's shipped email again, on purpose (a new key, so it
 *  is really sent — the person has checked it didn't arrive). */
export async function staffResendShipped(db: Db, giftId: string, actor: string): Promise<boolean> {
  const r = await db.query<GiftRow>(
    `update builder_multi_gifts
        set shipped_mail_hold = null, shipped_mail = 'none', shipped_mail_first_at = null,
            shipped_mail_resends = shipped_mail_resends + 1, updated_at = $2
      where id = $1 and shipped_at is not null and shipped_mail <> 'sent' and shipped_mail <> 'sending'
      returning *`,
    [giftId, nowIso()],
  );
  const gift = r.rows[0];
  if (!gift) return false;
  const cart = (await cartById(db, gift.cart_id))!;
  await logEvent(db, { cartId: cart.id, giftId, actor, action: "shipped_email_resend" });
  return sendShippedEmail(db, cart, gift);
}
