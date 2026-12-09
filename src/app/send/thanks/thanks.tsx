"use client";

import { useEffect, useRef, useState } from "react";
import { formatCents } from "@/lib/hub";
import { loadMultiCart, saveMultiCart } from "@/lib/multi/cart-client";
import type { PublicCart } from "@/lib/multi/status";
import { ButtonLink } from "@/v2/ui/controls";
import { Callout } from "@/v2/ui/feedback";
import s from "../send.module.css";

const POLL_LIMIT = 30;

/** "2026-12-15" → "Tuesday, Dec 15", the same in every time zone. */
function dayText(ymd: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * The confirmation, kept fresh: while the payment is still arriving or the
 * order is still on its way to the workshop, it asks again every few
 * seconds (for a couple of minutes), then leaves it to the emails. Later
 * visits show each piñata's tracking link once it has shipped.
 */
export default function Thanks({ token, initial }: { token: string; initial: PublicCart }) {
  const [cart, setCart] = useState(initial);
  const [left, setLeft] = useState(0);
  const polls = useRef(0);

  const paid = cart.status === "paid";
  const settling = paid && cart.gifts.some((g) => !g.placed && !g.refunded);
  const waiting = cart.status === "awaiting_payment";
  const refundedCents = cart.gifts.filter((g) => g.refunded).reduce((n, g) => n + g.totalCents, 0);
  const allRefunded = cart.gifts.length > 0 && cart.gifts.every((g) => g.refunded);
  const allShipped = !allRefunded && cart.gifts.length > 0 && cart.gifts.every((g) => g.refunded || g.trackingNumber);
  // After a couple of minutes the page stops asking by itself.
  const stopped = polls.current >= POLL_LIMIT;

  // This browser's copy of the cart: once paid, the paid piñatas leave it,
  // so they can never be bought a second time.
  useEffect(() => {
    if (!paid) return;
    const local = loadMultiCart();
    if (local.lastToken !== token) {
      setLeft(local.gifts.length);
      return;
    }
    const rest = local.gifts.filter((g) => !local.lastIds.includes(g.id));
    saveMultiCart({ ...local, gifts: rest, clientKey: null, keyFor: null, lastToken: null, lastIds: [] });
    setLeft(rest.length);
  }, [paid, token]);

  useEffect(() => {
    if (!(settling || waiting) || polls.current >= POLL_LIMIT) return;
    const t = setTimeout(async () => {
      polls.current++;
      try {
        // the token rides in a header (the address keeps it for now)
        const r = await fetch("/api/multi/status", {
          cache: "no-store",
          headers: { "x-cart-token": token },
        });
        const j = (await r.json()) as { cart?: PublicCart };
        if (r.ok && j.cart) setCart(j.cart);
        else setCart((c) => ({ ...c }));
      } catch {
        setCart((c) => ({ ...c })); // try again on the next tick
      }
    }, 4000);
    return () => clearTimeout(t);
  }, [cart, settling, waiting, token]);

  return (
    <main className={s.wrap}>
      {paid && allRefunded ? (
        <>
          <h1>This order was refunded</h1>
          <p className={s.lead}>
            We refunded <strong>{formatCents(refundedCents)}</strong>. If a piñata had already been sent, it may
            still arrive. Order reference: <strong>{cart.ref}</strong>
          </p>
        </>
      ) : paid ? (
        <>
          <h1>{allShipped
              ? `Thank you! Your piñata${cart.gifts.length === 1 ? " is" : "s are"} on ${cart.gifts.length === 1 ? "its" : "their"} way.`
              : "Thank you! We\u2019ve got your order."}</h1>
          <p className={s.lead}>
            We received your payment of <strong>{formatCents(cart.totalCents)}</strong>. Your receipt is going to{" "}
            <span className="ph-sensitive" data-ph-mask>
              {cart.email}
            </span>
            , and we&apos;ll email you a tracking link as each piñata ships. Order reference:{" "}
            <strong>{cart.ref}</strong>
          </p>
        </>
      ) : waiting ? (
        <>
          <h1>We haven&apos;t seen your payment yet</h1>
          <Callout tone="info" role="status">
            <p>
              {stopped
                ? "If you just paid, reload this page to check again."
                : "If you just paid, give it a moment — this page updates by itself."}{" "}
              If you didn&apos;t finish paying, nothing was charged.
            </p>
          </Callout>
          <p className={s.rowBtns} style={{ marginTop: 16 }}>
            {cart.payUrl && <ButtonLink href={cart.payUrl}>Go back to payment</ButtonLink>}
            <ButtonLink href="/send" variant="secondary">
              Back to my piñatas
            </ButtonLink>
          </p>
        </>
      ) : (
        <>
          <h1>That payment page closed</h1>
          <Callout tone="info">
            <p>It wasn&apos;t paid, so nothing was charged. Your piñatas are still saved on this device.</p>
          </Callout>
          <p style={{ marginTop: 16 }}>
            <ButtonLink href="/send">Back to my piñatas</ButtonLink>
          </p>
        </>
      )}

      <h2 className={s.h2}>
        {cart.gifts.length} piñata{cart.gifts.length === 1 ? "" : "s"}
      </h2>
      {cart.gifts.map((g) => (
        <section key={g.position} className={s.gift}>
          <div className="ph-sensitive" data-ph-mask>
            <p className={s.giftTitle}>
              {g.position}. For {g.name}
            </p>
            <p className={`${s.giftMeta} ${s.muted}`}>{g.where}</p>
          </div>
          <p className={s.giftMeta}>
            {g.title}
            <br />
            {g.arrival ?? `Arrives ${g.arrives}`} · {g.carrier}
          </p>
          {g.notice && <p className={s.notice}>{g.notice}</p>}
          {paid && (
            <p className={s.giftMeta}>
              {g.refunded ? (
                <strong>Refunded</strong>
              ) : g.trackingNumber ? (
                <>
                  <strong>Shipped.</strong>{" "}
                  {g.trackingUrl ? (
                    <a href={g.trackingUrl} rel="noreferrer">
                      Track it ({g.trackingNumber})
                    </a>
                  ) : (
                    <>Tracking number {g.trackingNumber}</>
                  )}
                </>
              ) : g.placed ? (
                <strong>
                  {g.shipDay && dayText(g.shipDay)
                    ? `Order received — planned to ship ${dayText(g.shipDay)}`
                    : "Order received — we\u2019re making it."}
                </strong>
              ) : (
                <span className={s.muted}>Setting up its order…</span>
              )}
            </p>
          )}
          <dl className={s.rows}>
            {g.rows.map((r) => (
              <div key={r.label} className={s.kv}>
                <dt>{r.label}</dt>
                <dd>{r.cents === 0 ? "Free" : formatCents(r.cents)}</dd>
              </div>
            ))}
            {g.discountCents > 0 && (
              <div className={s.kv}>
                <dt>{g.discountLabel || "Discount"}</dt>
                <dd>−{formatCents(g.discountCents)}</dd>
              </div>
            )}
            <div className={s.kv}>
              <dt>{g.taxCents > 0 ? g.taxLabel || "Sales tax" : "Sales tax"}</dt>
              <dd>{g.taxCents > 0 ? formatCents(g.taxCents) : "None"}</dd>
            </div>
            <div className={`${s.kv} ${s.kvTotal}`}>
              <dt>This piñata</dt>
              <dd>{formatCents(g.totalCents)}</dd>
            </div>
          </dl>
        </section>
      ))}

      <div className={s.totals}>
        <dl style={{ margin: 0 }}>
          <div className={s.kv}>
            <dt>Piñatas</dt>
            <dd>{formatCents(cart.merchCents)}</dd>
          </div>
          <div className={s.kv}>
            <dt>Delivery</dt>
            <dd>{formatCents(cart.shippingCents)}</dd>
          </div>
          {cart.discountCents > 0 && (
            <div className={s.kv}>
              <dt>Discount ({cart.discountCodes})</dt>
              <dd>−{formatCents(cart.discountCents)}</dd>
            </div>
          )}
          <div className={s.kv}>
            <dt>Sales tax</dt>
            <dd>{formatCents(cart.taxCents)}</dd>
          </div>
          <div className={`${s.kv} ${s.grand}`}>
            <dt>{paid ? "Total paid" : "Total"}</dt>
            <dd>{formatCents(cart.totalCents)}</dd>
          </div>
          {paid && refundedCents > 0 && (
            <div className={s.kv}>
              <dt>Refunded</dt>
              <dd>{formatCents(refundedCents)}</dd>
            </div>
          )}
        </dl>
      </div>

      {paid && settling && stopped && (
        <p className={s.note}>
          Your payment is recorded. We&apos;re setting up the order — you don&apos;t need to do anything. Reload
          this page to check again.
        </p>
      )}
      {paid && !allRefunded && (
        <p className={s.note} style={{ marginTop: 20 }}>
          {cart.fixBy
            ? `Spotted a mistake in an address or message? Reply to your confirmation email before ${cart.fixBy} and we'll fix it.`
            : "Spotted a mistake in an address or message? Reply to your confirmation email right away and we'll do our best to fix it."}
        </p>
      )}
      {paid && (
        <p style={{ marginTop: 20 }} className={s.rowBtns}>
          {left > 0 ? (
            <ButtonLink href="/send" variant="secondary">
              Back to my other piñatas ({left})
            </ButtonLink>
          ) : (
            <ButtonLink href="/" variant="secondary">
              Send another
            </ButtonLink>
          )}
        </p>
      )}
    </main>
  );
}
