import type { Metadata } from "next";
import Link from "next/link";
import { formatCents } from "@/lib/hub";
import { multiFlagOn, multiMissing } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { staffCarts, type CartLine } from "@/lib/multi/staff-view";
import { StaffGate } from "./gate";
import { SignOut, SingleKill } from "./staff-ui";
import { compareSinglePaths, REASON_TEXT, type PathStats } from "@/lib/multi/single-compare";
import { envKill, killedByStaff, shareBasisPoints } from "@/lib/multi/single-share";
import type { Db } from "@/lib/multi/db";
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
        {cart.kind === "single" && <div className={s.small}>single piñata (share setting)</div>}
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

const pct = (x: number | null) => (x === null ? "—" : `${(x * 100).toFixed(1)}%`);
const money = (x: number | null) => (x === null ? "—" : formatCents(x));
const known = (x: number | null) => (x === null ? "not known here" : String(x));

function StatsRow({ label, p }: { label: string; p: PathStats }) {
  return (
    <tr>
      <td>{label}</td>
      <td className={s.num}>
        {p.visitors}
        <div className={s.small}>{pct(p.visitorConversion)} paid</div>
      </td>
      <td className={s.num}>{p.checkouts}</td>
      <td className={s.num}>{p.paid}</td>
      <td className={s.num}>{pct(p.conversion)}</td>
      <td className={s.num}>{money(p.averageCents)}</td>
      <td className={s.num}>
        {known(p.refundedOrders)}
        {p.refundedCents ? <div className={s.small}>{formatCents(p.refundedCents)}</div> : null}
      </td>
      <td className={s.num}>{known(p.problems)}</td>
    </tr>
  );
}

/** Phase 3: the share of single piñatas that pays on Stripe, its kill
 *  switch, and how the two paths compare (lib/multi/single-share). */
async function SingleShare({ db }: { db: Db }) {
  const bp = shareBasisPoints();
  const staffKilled = await killedByStaff(db);
  const working = bp > 0 && !envKill() && !staffKilled && multiMissing().length === 0;
  const cmp = await compareSinglePaths(db, 30);
  const head = (
    <thead>
      <tr>
        <th></th>
        <th className={s.num}>Visitors</th>
        <th className={s.num}>Checkouts</th>
        <th className={s.num}>Paid</th>
        <th className={s.num}>Conversion</th>
        <th className={s.num}>Average order</th>
        <th className={s.num}>Refunded</th>
        <th className={s.num}>Needs a person</th>
      </tr>
    </thead>
  );
  return (
    <>
      <h2>Single piñatas on Stripe</h2>
      <div className={`${s.card} ${working ? s.ok : ""}`}>
        <strong>
          {working
            ? `On: ${bp / 100}% of visitors pay for a single piñata on Stripe.`
            : bp === 0
              ? "Off (SINGLE_STRIPE_SHARE is 0 or unset): every single piñata goes to Shopify."
              : envKill()
                ? "Stopped by SINGLE_STRIPE_KILL: every single piñata goes to Shopify."
                : staffKilled
                  ? "Stopped from this page: every single piñata goes to Shopify."
                  : "Set, but group orders aren't fully set up (see above): every single piñata goes to Shopify."}
        </strong>
        <SingleKill killed={staffKilled} />
      </div>
      <p className={s.sub}>
        The last 30 days. &ldquo;By assignment&rdquo; is the fair test: each visitor stays on the side they were
        drawn for, even when their cart went to Shopify. Read the visitors&apos; share that paid first (a buyer who
        presses Checkout twice is one visitor); the checkout columns count every press. Refunds and problems are counted for Stripe carts only;
        Shopify&apos;s are in Shopify admin (orders whose additional details say <code>_payPath: shopify</code>).
      </p>
      <table className={s.table}>
        {head}
        <tbody>
          <StatsRow label="Drawn for Stripe" p={cmp.byAssignment.stripe} />
          <StatsRow label="Drawn for Shopify" p={cmp.byAssignment.shopify} />
          <StatsRow label="Paid on Stripe's page" p={cmp.byPath.stripe} />
          <StatsRow label="Paid on Shopify's page" p={cmp.byPath.shopify} />
        </tbody>
      </table>
      {cmp.fellBack.length > 0 && (
        <>
          <p className={s.sub}>Drawn for Stripe but sent to Shopify, and why:</p>
          <ul className={s.list}>
            {cmp.fellBack.map((f) => (
              <li key={f.reason}>
                {f.count} × {REASON_TEXT[f.reason] ?? f.reason}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

async function List() {
  const db = await getDb();
  const carts = await staffCarts(db);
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

      <SingleShare db={db} />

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
