import type { Metadata } from "next";
import Link from "next/link";
import { formatCents } from "@/lib/hub";
import { multiFlagOn, multiMissing } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { staffCarts, type CartLine } from "@/lib/multi/staff-view";
import { StaffGate } from "./gate";
import { SignOut } from "./staff-ui";
import s from "./staff.module.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Group orders — staff",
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

function Row({ c }: { c: CartLine }) {
  const { cart } = c;
  return (
    <tr>
      <td>
        <Link href={`/staff/multi/${cart.id}`}>
          <strong>{cart.ref}</strong>
        </Link>
        <div className={s.small}>{when(cart.paid_at ?? cart.created_at)} CT</div>
      </td>
      <td>
        {cart.buyer_name ?? "—"}
        <div className={s.small}>{cart.buyer_email}</div>
      </td>
      <td>
        {cart.status === "paid" ? (
          <span className={`${s.pill} ${c.attention ? s.pillBad : s.pillGood}`}>
            {c.attention ? "Needs attention" : "Done"}
          </span>
        ) : (
          <span className={s.pill}>{cart.status === "expired" ? "Not paid (closed)" : "Not paid yet"}</span>
        )}
        {c.attention && <div className={s.err}>{c.attention}</div>}
      </td>
      <td>
        {c.made} of {c.gifts} orders
        {c.refunded > 0 && <div className={s.small}>{c.refunded} refunded</div>}
      </td>
      <td className={s.num}>{formatCents(cart.total_cents)}</td>
    </tr>
  );
}

async function List() {
  const carts = await staffCarts(await getDb());
  const attention = carts.filter((c) => c.attention);
  const rest = carts.filter((c) => !c.attention);
  const missing = multiMissing();
  const on = multiFlagOn();
  const head = (
    <thead>
      <tr>
        <th>Group</th>
        <th>Buyer</th>
        <th>Where it stands</th>
        <th>At the workshop</th>
        <th className={s.num}>Paid</th>
      </tr>
    </thead>
  );
  return (
    <main className={s.wrap}>
      <div className={s.row} style={{ justifyContent: "space-between" }}>
        <h1>Group orders</h1>
        <SignOut />
      </div>
      <p className={s.sub}>
        Carts with several recipients, paid through Stripe. After payment the whole cart goes straight to Paper
        (the workshop system) as one order — there is no Shopify order for these.
      </p>

      <div className={`${s.card} ${on && !missing.length ? s.ok : s.warn}`}>
        <strong>
          {on && !missing.length
            ? "Switched on: shoppers can send to several people."
            : on
              ? "Switched on, but not fully set up — shoppers don't see it yet."
              : "Switched off: shoppers don't see it. Carts already paid are still finished."}
        </strong>
        {missing.length > 0 && (
          <ul className={s.list}>
            {missing.map((m) => (
              <li key={m}>
                Missing setting: <code>{m}</code>
              </li>
            ))}
          </ul>
        )}
      </div>

      <h2>Needs attention ({attention.length})</h2>
      {attention.length === 0 ? (
        <p className={s.sub}>Nothing. Every paid cart has its orders, tax record and receipt.</p>
      ) : (
        <table className={s.table}>
          {head}
          <tbody>
            {attention.map((c) => (
              <Row key={c.cart.id} c={c} />
            ))}
          </tbody>
        </table>
      )}

      <h2>Recent</h2>
      {rest.length === 0 ? (
        <p className={s.sub}>No carts yet.</p>
      ) : (
        <table className={s.table}>
          {head}
          <tbody>
            {rest.map((c) => (
              <Row key={c.cart.id} c={c} />
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}

export default function StaffMultiPage() {
  return (
    <StaffGate>
      <List />
    </StaffGate>
  );
}
