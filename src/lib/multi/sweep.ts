import type { Db } from "./db";
import { checkPayment, settleCart } from "./settle";
import { logEvent, nowIso } from "./store";
import type { CartRow } from "./types";

/**
 * The safety net, run on a timer (GET /api/cron/multi-sweep):
 *
 *   - a cart that still reads "awaiting payment" long after its page was
 *     made: ask Stripe whether it was paid after all (a webhook that never
 *     arrived) and, if so, finish it;
 *   - a paid cart that isn't finished: try again;
 *   - an unpaid cart older than a week: delete it. It holds recipients'
 *     names and addresses, and nobody is coming back for it.
 */

const UNPAID_KEEP_DAYS = 7;

export type SweepResult = { checked: number; settled: number; incomplete: number; purged: number };

export async function sweep(db: Db, opts: { budgetMs?: number } = {}): Promise<SweepResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 45_000);
  const out: SweepResult = { checked: 0, settled: 0, incomplete: 0, purged: 0 };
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
        and (c.receipt_status <> 'sent'
             or exists (select 1 from builder_multi_gifts g
                         where g.cart_id = c.id and g.refund_status = 'none'
                           and (g.shopify_status not in ('created', 'canceled') or g.tax_txn_status <> 'recorded')))
      order by c.paid_at limit 50`,
  );
  for (const { id } of open.rows) {
    if (Date.now() > deadline) break;
    const r = await settleCart(db, id, { budgetMs: Math.max(1_000, deadline - Date.now()) });
    if (r.complete) out.settled++;
    else out.incomplete++;
  }

  const purged = await db.query<{ id: string }>(
    `delete from builder_multi_carts where status in ('awaiting_payment', 'expired') and created_at < $1 returning id`,
    [ago(UNPAID_KEEP_DAYS * 24 * 60 * 60_000)],
  );
  out.purged = purged.rows.length;
  await db.query(`delete from builder_multi_tax_cache where created_at < $1`, [ago(2 * 24 * 60 * 60_000)]);
  if (out.purged) console.log(`multi sweep: deleted ${out.purged} unpaid carts older than ${UNPAID_KEEP_DAYS} days at ${nowIso()}`);
  return out;
}
