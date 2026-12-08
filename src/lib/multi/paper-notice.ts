import type { Db } from "./db";
import { MAX_AUTO_ATTEMPTS } from "./deliver";
import { paper, type PaperShipped } from "./paper";
import { mail, shippedEmail } from "./receipt";
import { cartById, logEvent, nowIso } from "./store";
import type { CartRow, GiftRow } from "./types";

/**
 * "A unit shipped", from Paper Next (signature already checked): save the
 * tracking on that piñata and send the BUYER its shipped email — one per
 * piñata, once. Shopify sent these for Shopify orders; for carts that go
 * straight to Paper nobody else will.
 *
 * Paper only announces a label being bought, never one being voided, so
 * before the buyer is told anything the builder asks Paper what that unit's
 * tracking is NOW; a notice that no longer matches is recorded and not
 * emailed.
 *
 * 200 = done with this notice; 500 = "send it again" (Paper keeps notices
 * in a durable outbox and retries).
 */

export type NoticeResult = { status: 200 | 500; outcome: string };

const https = (u: string) => (/^https:\/\/[^\s"'<>]+$/.test(u) ? u : "");

/** Send one piñata's shipped email, once. true = it has been sent. */
export async function sendShippedEmail(db: Db, cart: CartRow, gift: GiftRow): Promise<boolean> {
  if (gift.shipped_mail === "sent") return true;
  if (!gift.shipped_at || gift.refund_status !== "none") return true; // nothing to say
  const now = nowIso();
  const claim = await db.query<GiftRow>(
    `update builder_multi_gifts set shipped_mail = 'sending', shipped_mail_at = $2, updated_at = $2
      where id = $1 and (shipped_mail in ('none', 'failed')
                         or (shipped_mail = 'sending' and shipped_mail_at < $3::timestamptz))
      returning *`,
    [gift.id, now, new Date(Date.now() - 10 * 60_000).toISOString()],
  );
  const mine = claim.rows[0];
  if (!mine) return false;
  try {
    await mail().send(cart.buyer_email, shippedEmail(cart, mine), `ma-shipped-${gift.id}`);
    await db.query(`update builder_multi_gifts set shipped_mail = 'sent', shipped_mail_at = $2, updated_at = $2 where id = $1`, [
      gift.id,
      nowIso(),
    ]);
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "system", action: "shipped_email_sent" });
    return true;
  } catch (e) {
    await db.query(`update builder_multi_gifts set shipped_mail = 'failed', updated_at = $2 where id = $1`, [
      gift.id,
      nowIso(),
    ]);
    console.error(`multi: shipped email for ${gift.ref} failed: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

export async function handlePaperNotice(db: Db, n: PaperShipped): Promise<NoticeResult> {
  if (n.event !== "unit.shipped") return { status: 200, outcome: "ignored" };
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
  let current;
  try {
    current = (await paper().status(n.reference))?.find((u) => u.unitRef === n.unitRef) ?? null;
  } catch (e) {
    console.error(`multi: couldn't confirm ${n.unitRef} with Paper: ${e instanceof Error ? e.message : e}`);
    return { status: 500, outcome: "couldn't confirm with Paper" };
  }
  if (!current || !current.trackingNumber || (n.trackingNumber && current.trackingNumber !== n.trackingNumber)) {
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "paper", action: "shipped_notice_out_of_date",
      detail: { noticeTracking: n.trackingNumber, nowTracking: current?.trackingNumber ?? null },
    });
    return { status: 200, outcome: "out of date" };
  }

  const shippedAt = Number.isFinite(Date.parse(n.shippedAt)) ? new Date(n.shippedAt).toISOString() : nowIso();
  const saved = await db.query<GiftRow>(
    `update builder_multi_gifts
        set tracking_carrier = $2, tracking_number = $3, tracking_url = $4,
            shipped_at = coalesce(shipped_at, $5), updated_at = $6
      where id = $1 returning *`,
    [gift.id, (current.carrier ?? n.carrier).slice(0, 40), current.trackingNumber.slice(0, 80),
      https(current.trackingUrl ?? n.trackingUrl).slice(0, 500), shippedAt, nowIso()],
  );
  await logEvent(db, {
    cartId: cart.id, giftId: gift.id, actor: "paper", action: "shipped",
    detail: { tracking: current.trackingNumber },
  });
  const sent = await sendShippedEmail(db, cart, saved.rows[0]);
  return sent ? { status: 200, outcome: "shipped" } : { status: 500, outcome: "email not sent yet" };
}

/** The sweep's part: shipped emails that didn't go out the first time. */
export async function retryShippedEmails(db: Db): Promise<number> {
  const due = await db.query<GiftRow>(
    `select g.* from builder_multi_gifts g
      where g.shipped_at is not null and g.refund_status = 'none' and g.shipped_mail in ('none', 'failed', 'sending')
      order by g.shipped_at limit $1`,
    [MAX_AUTO_ATTEMPTS * 10],
  );
  let n = 0;
  for (const g of due.rows) {
    const cart = await cartById(db, g.cart_id);
    if (cart && (await sendShippedEmail(db, cart, g))) n++;
  }
  return n;
}
