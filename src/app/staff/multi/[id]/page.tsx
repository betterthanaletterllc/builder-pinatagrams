import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatCents } from "@/lib/hub";
import { getDb } from "@/lib/multi/db";
import { staffCart } from "@/lib/multi/staff-view";
import type { GiftRow } from "@/lib/multi/types";
import { StaffGate } from "../gate";
import { CartActions, RefundButton } from "../staff-ui";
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

const ORDER_WORDS: Record<GiftRow["shopify_status"], [string, string]> = {
  pending: ["Not created yet", "pillWait"],
  creating: ["Being created…", "pillWait"],
  created: ["Created", "pillGood"],
  unknown: ["Shopify didn't answer — checking again 10 minutes after the try", "pillWait"],
  failed: ["Shopify refused it", "pillBad"],
  canceled: ["Never created (refunded first)", "pill"],
};

const REFUND_STEPS: Record<string, string> = {
  claimed: "started; Shopify order not cancelled yet",
  canceled: "order cancelled; money NOT refunded yet",
  money: "money refunded; not yet recorded on the Shopify order",
  recorded: "refunded and recorded; Stripe Tax record not reversed yet",
  tax: "finishing",
};

async function Detail({ id }: { id: string }) {
  const data = await staffCart(await getDb(), id);
  if (!data) notFound();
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
          {cart.receipt_error ? ` (${cart.receipt_error})` : ""} · Find the orders in Shopify by tag <code>{cart.ref}</code>
        </p>
      </div>

      <CartActions cartId={cart.id} flagged={!!cart.needs_review} paid={paid} />

      <h2>Piñatas ({gifts.length})</h2>
      {gifts.map((g) => {
        const [words, pill] = ORDER_WORDS[g.shopify_status];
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
              {g.summary.arrives} · {g.carrier === "usps" ? "USPS First Class" : "FedEx"} · tag <code>{g.ref}</code>
            </p>
            <p style={{ margin: "0 0 4px" }}>
              Shopify order: <span className={`${s.pill} ${s[pill] ?? ""}`}>{words}</span>{" "}
              {g.shopify_order_name && <strong>{g.shopify_order_name}</strong>}{" "}
              {g.shopify_attempts > 0 && g.shopify_status !== "created" && (
                <span className={s.small}>
                  ({g.shopify_attempts} {g.shopify_attempts === 1 ? "try" : "tries"}, last {when(g.shopify_claimed_at)} CT)
                </span>
              )}
            </p>
            {g.shopify_error && g.shopify_status !== "created" && <p className={s.err}>{g.shopify_error}</p>}
            <p className={s.small} style={{ margin: "0 0 4px" }}>
              Piñata {formatCents(g.merch_cents)} · delivery {formatCents(g.shipping_cents)} · tax{" "}
              {formatCents(g.tax_cents)}
              {g.tax.notCollecting ? " (no tax collected in this state)" : ""} · Stripe Tax record:{" "}
              {g.tax_txn_status === "recorded" ? "recorded" : g.tax_txn_status === "failed" ? "failed" : "not yet"}
              {g.tax_txn_error && g.tax_txn_status !== "recorded" ? ` — ${g.tax_txn_error}` : ""}
            </p>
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
