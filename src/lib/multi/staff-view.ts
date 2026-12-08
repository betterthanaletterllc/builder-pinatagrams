import type { Db } from "./db";
import { needsPaperCancel } from "./deliver";
import { cartProgress } from "./settle";
import { cartById, giftsOf } from "./store";
import type { CartRow, GiftRow } from "./types";

/** What the staff pages read. */

export type CartLine = {
  cart: CartRow;
  gifts: number;
  made: number;
  refunded: number;
  /** Why it's on the "needs attention" list ("" = it isn't). */
  attention: string;
};

function attentionFor(cart: CartRow, gifts: GiftRow[]): string {
  if (cart.status !== "paid") return "";
  if (cart.needs_review) return cart.needs_review;
  const p = cartProgress(cart, gifts);
  const mailStuck = gifts.some((g) => g.shipped_at && g.order_status === "created" && g.shipped_mail !== "sent");
  const started = gifts.filter((g) => g.refund_status === "started").length;
  const atPaper = gifts.some(
    (g) => (g.paper_status === "cancelled" || g.paper_status === "held") && g.refund_status === "none" && g.order_status === "created",
  );
  if (p.complete && !mailStuck && !started && !atPaper) return "";
  const live = gifts.filter((g) => g.refund_status === "none" && g.order_status !== "canceled");
  const missing = live.filter((g) => g.order_status !== "created").length;
  const parts = [
    missing
      ? cart.fulfillment === "shopify"
        ? `${missing} of ${gifts.length} Shopify orders not created`
        : "PAID, NOT DELIVERED — the workshop (Paper) doesn't have this order yet"
      : "",
    live.some((g) => g.tax_txn_status !== "recorded") ? "tax record missing" : "",
    cart.receipt_status !== "sent" ? "receipt not sent" : "",
    mailStuck ? "a shipped email didn't go out" : "",
    started ? `${started} refund${started === 1 ? "" : "s"} not finished` : "",
    gifts.some(needsPaperCancel) ? "a refunded piñata is still in Paper — being cancelled there" : "",
    gifts.some((g) => g.paper_status === "cancelled" && g.refund_status === "none" && g.order_status === "created")
      ? "a piñata was CANCELLED in Paper but NOT refunded"
      : "",
    gifts.some((g) => g.paper_status === "held" && g.refund_status === "none" && g.order_status === "created")
      ? "a piñata is HELD at Paper (its design file couldn't be copied)"
      : "",
  ].filter(Boolean);
  return parts.join(" · ") || "not finished";
}

/** Every paid cart that isn't finished (however old), then recent carts. */
export async function staffCarts(db: Db, limit = 60): Promise<CartLine[]> {
  const unfinished = (
    await db.query<CartRow>(
      `select c.* from builder_multi_carts c
        where c.status = 'paid'
          and (c.needs_review is not null or c.receipt_status <> 'sent'
               or exists (select 1 from builder_multi_gifts g
                           where g.cart_id = c.id
                             and (g.refund_status = 'started'
                                  or (g.order_status not in ('created', 'canceled'))
                                  or (g.refund_status = 'none' and g.tax_txn_status <> 'recorded')
                                  or (g.shipped_at is not null and g.shipped_mail <> 'sent' and g.order_status = 'created')
                                  or (g.order_status = 'created' and g.paper_cancel is null and g.refund_status = 'refunded')
                                  or (g.order_status = 'created' and g.refund_status = 'none' and g.paper_status in ('cancelled', 'held')))))
        order by c.paid_at limit 500`,
    )
  ).rows;
  const recent = (
    await db.query<CartRow>(
      `select * from builder_multi_carts
        where status = 'paid' or created_at > $1
        order by (status = 'paid') desc, created_at desc limit $2`,
      [new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString(), limit],
    )
  ).rows;
  const seen = new Set<string>();
  const out: CartLine[] = [];
  for (const cart of [...unfinished, ...recent]) {
    if (seen.has(cart.id)) continue;
    seen.add(cart.id);
    const gifts = await giftsOf(db, cart.id);
    out.push({
      cart,
      gifts: gifts.length,
      made: gifts.filter((g) => g.order_status === "created").length,
      refunded: gifts.filter((g) => g.refund_status === "refunded").length,
      attention: attentionFor(cart, gifts),
    });
  }
  return out.sort((a, b) => Number(!!b.attention) - Number(!!a.attention));
}

export type LogLine = { at: Date | string; actor: string; action: string; gift_id: string | null; detail: unknown };

export async function staffCart(
  db: Db,
  id: string,
): Promise<{ cart: CartRow; gifts: GiftRow[]; log: LogLine[]; attention: string } | null> {
  const cart = await cartById(db, id);
  if (!cart) return null;
  const gifts = await giftsOf(db, id);
  const log = (
    await db.query<LogLine>(
      `select at, actor, action, gift_id, detail from builder_multi_log where cart_id = $1 order by id desc limit 100`,
      [id],
    )
  ).rows;
  return { cart, gifts, log, attention: attentionFor(cart, gifts) };
}
