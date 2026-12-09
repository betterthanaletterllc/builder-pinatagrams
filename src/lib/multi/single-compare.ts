import type { Db } from "./db";

/**
 * The share setting's comparison (lib/multi/single-share): single-piñata
 * checkouts on the Stripe path against those on Shopify, from the builder's
 * own record of each checkout (builder_pay_checkouts).
 *
 * Two ways to read it:
 *   by assignment — every visitor drawn for Stripe against every visitor
 *     drawn for Shopify, wherever their cart really went. This is the fair
 *     test: carts that fell back to Shopify (a code, a PO box, a buyer who
 *     came back for a gift card) stay on the side they were drawn for.
 *   by path taken — what each checkout page did with the carts it got.
 *
 * Paid: Stripe carts from the builder's cart table; Shopify carts from the
 * orders/paid webhook (order attribute _payCheckout). Refunds and problems
 * are known for the Stripe path only: Shopify refunds are in Shopify admin
 * (orders whose additional details carry _payPath = shopify).
 */

export type PathStats = {
  /** Different visitors (each counted once, whatever they pressed). */
  visitors: number;
  /** Visitors with at least one paid checkout, ÷ visitors (0–1). */
  visitorConversion: number | null;
  checkouts: number;
  paid: number;
  /** paid / checkouts, 0–1 (null with no checkouts) */
  conversion: number | null;
  /** average paid order, tax and delivery included, cents */
  averageCents: number | null;
  /** Stripe path only (null = not known here) */
  refundedOrders: number | null;
  refundedCents: number | null;
  /** paid Stripe carts waiting on a person (needs_review) */
  problems: number | null;
};

export type Comparison = {
  since: string;
  byAssignment: { stripe: PathStats; shopify: PathStats };
  byPath: { stripe: PathStats; shopify: PathStats };
  /** Why carts drawn for Stripe went to Shopify. */
  fellBack: { reason: string; count: number }[];
};

type Row = {
  visitor: string | null;
  assigned: "stripe" | "shopify";
  path: "stripe" | "shopify";
  reason: string | null;
  paid: boolean;
  cents: number | null;
  needs_review: string | null;
  refunded_count: number | string | null;
  refunded_cents: number | string | null;
};

function stats(rows: Row[]): PathStats {
  const paid = rows.filter((r) => r.paid);
  const sum = paid.reduce((s, r) => s + (r.cents ?? 0), 0);
  const stripePaid = paid.filter((r) => r.path === "stripe");
  // Refunds and problems are known for Stripe carts only: a side made only
  // of Shopify carts says "not known here" (null); a mixed side counts its
  // Stripe carts (the page says so).
  const onlyShopify = rows.length > 0 && rows.every((r) => r.path === "shopify");
  const who = (r: Row) => r.visitor ?? `row:${rows.indexOf(r)}`;
  const visitors = new Set(rows.map(who));
  const paidVisitors = new Set(paid.map(who));
  return {
    visitors: visitors.size,
    visitorConversion: visitors.size ? paidVisitors.size / visitors.size : null,
    checkouts: rows.length,
    paid: paid.length,
    conversion: rows.length ? paid.length / rows.length : null,
    averageCents: paid.length ? Math.round(sum / paid.length) : null,
    refundedOrders: onlyShopify ? null : stripePaid.filter((r) => Number(r.refunded_count) > 0).length,
    refundedCents: onlyShopify ? null : stripePaid.reduce((s, r) => s + Number(r.refunded_cents ?? 0), 0),
    problems: onlyShopify ? null : stripePaid.filter((r) => r.needs_review).length,
  };
}

export async function compareSinglePaths(db: Db, days = 30, nowMs = Date.now()): Promise<Comparison> {
  const since = new Date(nowMs - days * 86_400_000).toISOString();
  const r = await db.query<Row>(
    `select pc.visitor, pc.assigned, pc.path, pc.reason,
            case when pc.path = 'stripe' then coalesce(c.status = 'paid', false) else pc.paid_at is not null end as paid,
            case when pc.path = 'stripe' then c.paid_cents else pc.paid_cents end as cents,
            c.needs_review,
            (select count(*) from builder_multi_gifts g where g.cart_id = c.id and g.refund_status = 'refunded') as refunded_count,
            (select coalesce(sum(g.refund_cents), 0) from builder_multi_gifts g where g.cart_id = c.id and g.refund_status = 'refunded') as refunded_cents
       from builder_pay_checkouts pc
       left join builder_multi_carts c on c.id = pc.cart_id
      where pc.at >= $1::timestamptz`,
    [since],
  );
  const rows = r.rows;
  const on = (k: "assigned" | "path", v: "stripe" | "shopify") => rows.filter((x) => x[k] === v);
  const reasons = new Map<string, number>();
  for (const x of rows) {
    if (x.assigned === "stripe" && x.path === "shopify") {
      const why = x.reason ?? "unknown";
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
    }
  }
  return {
    since,
    byAssignment: { stripe: stats(on("assigned", "stripe")), shopify: stats(on("assigned", "shopify")) },
    byPath: { stripe: stats(on("path", "stripe")), shopify: stats(on("path", "shopify")) },
    fellBack: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

/** What each fall-back reason means, for the staff page. */
export const REASON_TEXT: Record<string, string> = {
  came_back: "came back from Stripe's page (gift card, Shop Pay, PayPal…)",
  invoice: "asked for Shopify's emailed invoice",
  replaces_shopify_draft: "was replacing an unpaid Shopify checkout",
  code_without_email: "had a discount code and no email yet",
  stripe_code_not_taken: "a discount code the Stripe path doesn't take",
  stripe_priority_unconfirmed: "FedEx to a PO box or military address (needs the Priority confirmation)",
  stripe_fedex_unavailable: "FedEx off at Paper",
  stripe_style_unavailable: "a body Paper can't take right now",
  stripe_paper_unavailable: "Paper's dry run didn't answer",
  stripe_art_unavailable: "the design file couldn't be checked",
  stripe_tax_unavailable: "sales tax couldn't be worked out",
  stripe_not_ready: "the piñata wasn't ready (date, address, design…)",
  stripe_unavailable: "the hub didn't answer",
  stripe_error: "an error on the Stripe path",
  stripe_slow: "the Stripe path took too long (Paper or sales tax slow)",
  stripe_code_refused: "a code this buyer can't use (once per customer)",
};
