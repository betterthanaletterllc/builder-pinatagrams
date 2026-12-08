import { createHash } from "node:crypto";
import { alertEmail } from "./config";
import type { Db } from "./db";
import { retryShippedEmails } from "./paper-notice";
import { mail } from "./receipt";
import { staffCarts } from "./staff-view";
import { checkPayment, settleCart } from "./settle";
import { logEvent, nowIso } from "./store";
import type { CartRow } from "./types";

/**
 * The safety net, run on a timer (GET /api/cron/multi-sweep):
 *
 *   - a cart that still reads "awaiting payment" long after its page was
 *     made: ask Stripe whether it was paid after all (a webhook that never
 *     arrived) and, if so, finish it;
 *   - a paid cart that isn't finished (not yet at Paper, no receipt, no
 *     tax record): try again;
 *   - a shipped email that didn't go out: send it;
 *   - an unpaid cart older than a week: delete it. It holds recipients'
 *     names and addresses, and nobody is coming back for it;
 *   - if MULTI_ALERT_EMAIL is set: one email listing the paid carts that
 *     still need a person (paid but not delivered, flagged, a refund left
 *     half-done). References and reasons only — no names or addresses.
 */

const UNPAID_KEEP_DAYS = 7;

export type SweepResult = {
  checked: number;
  settled: number;
  incomplete: number;
  purged: number;
  shippedEmails: number;
  /** Carts named in the "needs a person" email (0 = none sent). */
  alerted: number;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Tell a person about paid carts that are stuck. Once per day per list. */
async function alertStaff(db: Db): Promise<number> {
  const to = alertEmail();
  if (!to) return 0;
  const hourAgo = Date.now() - 60 * 60_000;
  const stuck = (await staffCarts(db, 200)).filter(
    (c) => c.attention && c.cart.paid_at && new Date(c.cart.paid_at).getTime() < hourAgo,
  );
  if (stuck.length === 0) return 0;
  const rows = stuck.map((c) => ({
    ref: c.cart.ref,
    why: c.attention,
    url: `https://${c.cart.host}/staff/multi/${c.cart.id}`,
  }));
  const day = new Date().toISOString().slice(0, 10);
  const key = `ma-alert-${day}-${createHash("sha256").update(rows.map((r) => `${r.ref}:${r.why}`).join("|")).digest("hex").slice(0, 16)}`;
  const subject = `${rows.length} group order${rows.length === 1 ? "" : "s"} need${rows.length === 1 ? "s" : ""} attention`;
  try {
    await mail().send(
      to,
      {
        subject,
        text: `These paid group orders are not finished and need a person:\n\n${rows.map((r) => `${r.ref}: ${r.why}\n${r.url}`).join("\n\n")}\n`,
        html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><p>These paid group orders are not finished and need a person:</p><ul>${rows.map((r) => `<li><a href="${esc(r.url)}">${esc(r.ref)}</a>: ${esc(r.why)}</li>`).join("")}</ul></body></html>`,
      },
      key,
    );
    return rows.length;
  } catch (e) {
    console.error(`multi sweep: couldn't send the staff alert: ${e instanceof Error ? e.message : e}`);
    return 0;
  }
}

export async function sweep(db: Db, opts: { budgetMs?: number } = {}): Promise<SweepResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 45_000);
  const out: SweepResult = { checked: 0, settled: 0, incomplete: 0, purged: 0, shippedEmails: 0, alerted: 0 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  // Still "awaiting payment", with a payment page made more than ten
  // minutes ago. ("expired" is only ever set once Stripe has said so, and
  // an expired page can't be paid — those need no second look.)
  const waiting = await db.query<CartRow>(
    `select * from builder_multi_carts
      where status = 'awaiting_payment' and stripe_session_id is not null and created_at < $1
      order by created_at limit 50`,
    [ago(10 * 60_000)],
  );
  for (const cart of waiting.rows) {
    if (Date.now() > deadline) break;
    out.checked++;
    try {
      const after = await checkPayment(db, cart, "sweep");
      if (after.status === "paid" && cart.status !== "paid") {
        await logEvent(db, { cartId: cart.id, actor: "system", action: "payment_found_by_sweep" });
      }
    } catch (e) {
      console.error(`multi sweep: couldn't check ${cart.ref}: ${e instanceof Error ? e.message : e}`);
    }
  }

  // Paid and not finished (and not waiting on a person).
  const open = await db.query<{ id: string }>(
    `select c.id from builder_multi_carts c
      where c.status = 'paid' and c.needs_review is null
        and (c.receipt_status <> 'sent' or c.paid_event <> 'sent'
             or exists (select 1 from builder_multi_gifts g
                         where g.cart_id = c.id
                           and (g.order_status not in ('created', 'canceled')
                                or (g.refund_status = 'none' and g.tax_txn_status <> 'recorded'))))
      order by c.paid_at limit 50`,
  );
  for (const { id } of open.rows) {
    if (Date.now() > deadline) break;
    const r = await settleCart(db, id, { budgetMs: Math.max(1_000, deadline - Date.now()) });
    if (r.complete) out.settled++;
    else out.incomplete++;
  }

  out.shippedEmails = await retryShippedEmails(db);

  const purged = await db.query<{ id: string }>(
    `delete from builder_multi_carts where status in ('awaiting_payment', 'expired') and created_at < $1 returning id`,
    [ago(UNPAID_KEEP_DAYS * 24 * 60 * 60_000)],
  );
  out.purged = purged.rows.length;
  // tax answers go stale; a design file's fingerprint doesn't
  await db.query(`delete from builder_multi_tax_cache where created_at < $1 and key not like 'art:%'`, [
    ago(2 * 24 * 60 * 60_000),
  ]);
  out.alerted = await alertStaff(db);
  if (out.purged) console.log(`multi sweep: deleted ${out.purged} unpaid carts older than ${UNPAID_KEEP_DAYS} days at ${nowIso()}`);
  return out;
}
