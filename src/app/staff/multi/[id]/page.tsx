import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatCents } from "@/lib/hub";
import { getDb } from "@/lib/multi/db";
import { carrierLabel } from "@/lib/multi/carrier-label";
import { staffCart } from "@/lib/multi/staff-view";
import type { GiftRow } from "@/lib/multi/types";
import { StaffGate } from "../gate";
import { CartActions, RefundButton, ResendShippedButton } from "../staff-ui";
import s from "../staff.module.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Group order — staff",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const when = (d: Date | string | null) =>
  d
    ? new Date(d).toLocaleString("en-US", {
        timeZone: "America/Chicago",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "—";

const ORDER_WORDS: Record<GiftRow["order_status"], [string, string]> = {
  pending: ["Not sent yet", "pillWait"],
  creating: ["Being sent…", "pillWait"],
  created: ["Paper has it", "pillGood"],
  unknown: ["No answer — checking again 10 minutes after the try", "pillWait"],
  failed: ["Not delivered — Paper didn't take the order", "pillBad"],
  canceled: ["Not being made (refunded)", "pill"],
};

const REFUND_STEPS: Record<string, string> = {
  claimed: "started; the piñata is NOT cancelled in Paper yet and no money has moved",
  canceled: "money NOT refunded yet",
  money: "money refunded; Stripe Tax record not reversed yet",
  recorded: "money refunded; Stripe Tax record not reversed yet",
  tax: "finishing",
};

type ChargeLine = { id: string; amount_cents: number; reason: string; status: string; payment_url: string | null; payment_intent: string | null; requested_by: string | null; created_at: Date | string };

async function Detail({ id }: { id: string }) {
  const db = await getDb();
  const data = await staffCart(db, id);
  if (!data) notFound();
  // phase 3: changes Paper asked to be paid for (lib/multi/charge)
  const changes = (
    await db.query<ChargeLine>(
      `select id, amount_cents, reason, status, payment_url, payment_intent, requested_by, created_at
         from builder_multi_charges where cart_id = $1 order by created_at`,
      [id],
    )
  ).rows;
  const { cart, gifts, log, attention } = data;
  const paid = cart.status === "paid";
  return (
    <main className={s.wrap}>
      <p className={s.small}>
        <Link href="/staff/multi">← All group orders</Link>
      </p>
      <h1>{cart.ref}</h1>
      <p className={s.sub}>
        {cart.buyer_name ?? "Buyer"} · {cart.buyer_email} ·{" "}
        {paid ? `paid ${formatCents(cart.paid_cents ?? 0)} on ${when(cart.paid_at)} CT` : `not paid (${cart.status})`}
        {paid && cart.livemode === false ? " · TEST payment" : ""}
      </p>

      {(data.cart.kind === "single" || data.cart.save_card) && (
        <p className={s.small}>
          {data.cart.kind === "single" ? "A single piñata sent to Stripe by the share setting. " : ""}
          {data.cart.save_card
            ? data.cart.stripe_payment_method
              ? "Card saved for changes the buyer asks for."
              : "Card to be saved for changes (not confirmed by Stripe yet)."
            : ""}
        </p>
      )}
      {changes.length > 0 && (
        <div className={s.card}>
          <strong>Changes charged from Paper</strong>
          <ul className={s.list}>
            {changes.map((c) => (
              <li key={c.id}>
                {when(c.created_at)} CT · {formatCents(c.amount_cents)} · {c.reason} ·{" "}
                {c.status === "charged"
                  ? `charged (${c.payment_intent})`
                  : c.status === "needs_customer_action"
                    ? "waiting for the buyer to pay the link"
                    : c.status === "charging"
                      ? "under way"
                      : "failed — see Stripe"}
                {c.requested_by ? ` · asked by ${c.requested_by}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      {attention && (
        <div className={`${s.card} ${s.warn}`}>
          <strong>Needs attention:</strong> {attention}
        </div>
      )}

      <div className={s.card}>
        <table className={s.table}>
          <tbody>
            <tr>
              <td>Piñatas</td>
              <td className={s.num}>{formatCents(cart.merch_cents)}</td>
            </tr>
            <tr>
              <td>Delivery</td>
              <td className={s.num}>{formatCents(cart.shipping_cents)}</td>
            </tr>
            {cart.discount_cents > 0 && (
              <tr>
                <td>Discount ({cart.discount_codes})</td>
                <td className={s.num}>−{formatCents(cart.discount_cents)}</td>
              </tr>
            )}
            <tr>
              <td>Sales tax</td>
              <td className={s.num}>{formatCents(cart.tax_cents)}</td>
            </tr>
            <tr>
              <td>
                <strong>Total</strong>
              </td>
              <td className={s.num}>
                <strong>{formatCents(cart.total_cents)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
        <p className={s.small}>
          Stripe payment: {cart.stripe_payment_intent ?? "—"} · Receipt:{" "}
          {cart.receipt_status === "sent" ? `sent ${when(cart.receipt_sent_at)} CT` : cart.receipt_status}
          {cart.receipt_error ? ` (${cart.receipt_error})` : ""} ·{" "}
          {cart.fulfillment === "shopify" ? (
            <>
              Find the orders in Shopify by tag <code>{cart.ref}</code>
            </>
          ) : (
            <>
              In Paper this is order <code>{cart.ref}</code> (channel builder-multi)
              {cart.paper_order_id ? "" : " — NOT there yet"}. There is no Shopify order.
            </>
          )}
        </p>
      </div>

      <CartActions cartId={cart.id} flagged={!!cart.needs_review} paid={paid} />

      <h2>Piñatas ({gifts.length})</h2>
      {gifts.map((g) => {
        const [words, pill] = ORDER_WORDS[g.order_status];
        const a = g.recipient;
        return (
          <div key={g.id} className={s.card}>
            <div className={s.row} style={{ justifyContent: "space-between" }}>
              <strong>
                {g.position}. {a.name}
              </strong>
              <span>{formatCents(g.total_cents)}</span>
            </div>
            <p className={s.small} style={{ margin: "0 0 6px" }}>
              {a.address1}
              {a.address2 ? `, ${a.address2}` : ""}, {a.city}, {a.province} {a.zip} · {g.summary.title} · arrives{" "}
              {g.summary.arrives} · {carrierLabel(g.carrier, g.summary)} · tag <code>{g.ref}</code>
            </p>
            <p style={{ margin: "0 0 4px" }}>
              {cart.fulfillment === "shopify" ? "Shopify order" : "Workshop (Paper)"}:{" "}
              <span className={`${s.pill} ${s[pill] ?? ""}`}>{words}</span>{" "}
              {g.order_name && <strong>{g.order_name}</strong>}{" "}
              {g.ship_day && g.order_status === "created" && !g.shipped_at && (
                <span className={s.small}>ships {g.ship_day}</span>
              )}{" "}
              {g.order_attempts > 0 && g.order_status !== "created" && (
                <span className={s.small}>
                  ({g.order_attempts} {g.order_attempts === 1 ? "try" : "tries"}, last {when(g.order_claimed_at)} CT)
                </span>
              )}
            </p>
            {g.order_error && g.order_status !== "created" && <p className={s.err}>{g.order_error}</p>}
            {g.paper_status && g.order_status === "created" && cart.fulfillment !== "shopify" && (
              <p className={(g.paper_status === "cancelled" || g.paper_status === "held") && g.refund_status === "none" ? s.err : s.small} style={{ margin: "0 0 4px" }}>
                Paper says:{" "}
                {g.paper_status === "cancelled"
                  ? g.refund_status === "none"
                    ? "CANCELLED in Paper — it won't be made, and the buyer has NOT been refunded. Refund it below, or ask Paper why."
                    : "cancelled."
                  : g.paper_status === "held"
                    ? "HELD — Paper couldn't copy its design file, so it won't be printed yet. Paper tries again every hour; check it on Paper's Home page."
                    : ({ scheduled: "scheduled", in_production: "being made", labelled: "label bought", shipped: "shipped" } as Record<string, string>)[g.paper_status] ?? g.paper_status}
              </p>
            )}
            {g.shipped_at && (
              <p style={{ margin: "0 0 4px" }}>
                <span className={`${s.pill} ${s.pillGood}`}>Shipped {when(g.shipped_at)} CT</span>{" "}
                {g.tracking_url ? (
                  <a href={g.tracking_url} rel="noreferrer">
                    {g.tracking_carrier} {g.tracking_number}
                  </a>
                ) : (
                  <>
                    {g.tracking_carrier} {g.tracking_number}
                  </>
                )}{" "}
                <span className={s.small}>
                  · shipped email:{" "}
                  {g.shipped_mail === "sent"
                    ? "sent"
                    : g.shipped_mail_hold
                      ? "NOT SENT AUTOMATICALLY"
                      : g.shipped_mail === "failed"
                        ? "failed — tried again automatically"
                        : g.shipped_mail === "sending"
                          ? "being sent"
                          : "not yet"}
                </span>
              </p>
            )}
            {g.shipped_mail_hold && g.shipped_mail !== "sent" && (
              <div style={{ margin: "0 0 6px" }}>
                <p className={s.err} style={{ margin: "0 0 4px" }}>
                  Shipped email: {g.shipped_mail_hold}. Ask the buyer, or check the mailer&apos;s log, before sending again.
                </p>
                <ResendShippedButton cartId={cart.id} giftId={g.id} />
              </div>
            )}
            <p className={s.small} style={{ margin: "0 0 4px" }}>
              Piñata {formatCents(g.merch_cents)} · delivery {formatCents(g.shipping_cents)}
              {g.discount_cents > 0 ? ` · discount −${formatCents(g.discount_cents)}` : ""} · tax{" "}
              {formatCents(g.tax_cents)}
              {g.tax.notCollecting ? " (no tax collected in this state)" : ""} · Stripe Tax record:{" "}
              {g.tax_txn_status === "recorded" ? "recorded" : g.tax_txn_status === "failed" ? "failed" : "not yet"}
              {g.tax_txn_error && g.tax_txn_status !== "recorded" ? ` — ${g.tax_txn_error}` : ""}
            </p>
            {g.refund_status !== "none" && cart.fulfillment !== "shopify" && (
              <p className={g.order_status === "created" ? s.err : s.small} style={{ margin: "0 0 4px" }}>
                {g.order_status === "canceled"
                  ? g.paper_cancel === "cancelled"
                    ? "Cancelled in Paper — it will not be made."
                    : "Never sent to Paper — it will not be made."
                  : g.paper_cancel === "too_late"
                    ? "NOT cancelled in Paper: it was already labelled or shipped, so it will still arrive."
                    : g.paper_cancel === "paper_decides"
                      ? "Refunded at Paper's request — Paper cancels it there if its staff chose to."
                    : g.order_status === "created"
                      ? "Still in Paper — it has not been cancelled there yet."
                      : "Not at Paper yet; it will be cancelled there when the order arrives."}
              </p>
            )}
            {g.refund_status === "refunded" ? (
              <p>
                <span className={s.pill}>Refunded {formatCents(g.refund_cents ?? 0)}</span>{" "}
                <span className={s.small}>
                  by {g.refund_by}: {g.refund_reason}
                </span>
              </p>
            ) : paid ? (
              <>
                {g.refund_status === "started" && (
                  <p className={s.err}>
                    Refund not finished — {REFUND_STEPS[g.refund_step ?? "claimed"]}.
                    {g.refund_error ? ` ${g.refund_error}` : ""}
                  </p>
                )}
                <RefundButton
                  giftId={g.id}
                  label={a.name}
                  amount={formatCents(g.refund_cents ?? g.total_cents)}
                  started={g.refund_status === "started"}
                />
              </>
            ) : null}
          </div>
        );
      })}

      <h2>What happened</h2>
      <table className={s.table}>
        <tbody>
          {log.map((l, i) => (
            <tr key={i}>
              <td className={s.small}>{when(l.at)} CT</td>
              <td>{l.actor}</td>
              <td>{l.action.replace(/_/g, " ")}</td>
              <td className={s.small}>{l.detail && Object.keys(l.detail as object).length ? JSON.stringify(l.detail) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

export default async function StaffCartPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <StaffGate>
      <Detail id={id} />
    </StaffGate>
  );
}
