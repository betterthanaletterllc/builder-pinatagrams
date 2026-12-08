"use client";

import { useEffect, useRef, useState } from "react";
import { formatCents } from "@/lib/hub";
import { loadMultiCart, saveMultiCart } from "@/lib/multi/cart-client";
import type { PublicCart } from "@/lib/multi/status";
import { ButtonLink } from "@/v2/ui/controls";
import { Callout } from "@/v2/ui/feedback";
import s from "../send.module.css";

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
    if (!(settling || waiting) || polls.current >= 30) return;
    const t = setTimeout(async () => {
      polls.current++;
      try {
        const r = await fetch(`/api/multi/status?c=${encodeURIComponent(token)}`, { cache: "no-store" });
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
      {paid ? (
        <>
          <h1>Thank you! Your piñatas are on their way.</h1>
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
              If you just paid, give it a moment — this page updates by itself. If you didn&apos;t finish paying, nothing
              was charged.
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
            Arrives {g.arrives} · {g.carrier}
          </p>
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
                <strong>Order received — we&apos;re making it.</strong>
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
        </dl>
      </div>

      {paid && settling && polls.current >= 30 && (
        <p className={s.note}>
          Some piñatas are still being set up on our side. You don&apos;t need to do anything — your payment is
          recorded and every piñata will ship.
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
