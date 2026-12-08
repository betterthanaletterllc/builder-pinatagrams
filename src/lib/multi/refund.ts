import type { Db } from "./db";
import { UNKNOWN_WAIT_MS } from "./deliver";
import { paper } from "./paper";
import { mail, refundEmail } from "./receipt";
import { shopifyOrders } from "./shopify-orders";
import { cartById, giftById, logEvent, nowIso } from "./store";
import { stripe } from "./stripe";
import type { CartRow, GiftRow } from "./types";

/**
 * Refund ONE piñata of a cart paid through Stripe (a staff action).
 *
 * The whole of that piñata comes back: the piñata, its add-ons, its
 * delivery and its sales tax, less any discount it had. In order, so a
 * piñata is never refunded and then shipped anyway:
 *
 *   1. Paper is told to cancel that unit. If Paper has already labelled or
 *      shipped it, Paper says no — and the refund stops there unless staff
 *      ticked "refund even if it has shipped";
 *   2. Stripe refunds the money to the buyer's card;
 *   3. the Stripe Tax record for that piñata is reversed;
 *   4. the buyer gets a short email.
 *
 * A piñata whose cart hasn't reached Paper yet (Paper was down) can be
 * refunded too: the money goes back now, and when the cart does reach
 * Paper that unit is cancelled there (lib/multi/deliver).
 *
 * It can stop part-way (Paper or Stripe down): the staff page shows how far
 * it got and the same button carries on from there. Nothing is done twice —
 * each step checks what already exists before acting.
 *
 * (On the unused Shopify route the order is cancelled in Shopify instead,
 * and the refund is also recorded on the Shopify order.)
 */

export type RefundResult =
  | { ok: true; done: boolean; message: string }
  | { ok: false; code: string; error: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400);

const STEPS = ["claimed", "canceled", "money", "recorded", "tax"] as const;
type Step = (typeof STEPS)[number];
const past = (g: GiftRow, step: Step) =>
  STEPS.indexOf((g.refund_step ?? "claimed") as Step) >= STEPS.indexOf(step);

async function setStep(db: Db, gift: GiftRow, step: Step, extra: Record<string, unknown> = {}): Promise<GiftRow> {
  const r = await db.query<GiftRow>(
    `update builder_multi_gifts
        set refund_step = $2, refund_error = null,
            stripe_refund_id = coalesce($3, stripe_refund_id),
            tax_reversal_id = coalesce($4, tax_reversal_id),
            updated_at = $5
      where id = $1 and refund_status = 'started'
      returning *`,
    [gift.id, step, extra.stripeRefundId ?? null, extra.taxReversalId ?? null, nowIso()],
  );
  return r.rows[0] ?? gift;
}

async function stop(db: Db, gift: GiftRow, error: string): Promise<RefundResult> {
  await db.query(`update builder_multi_gifts set refund_error = $2, updated_at = $3 where id = $1`, [
    gift.id,
    error,
    nowIso(),
  ]);
  return { ok: false, code: "stopped", error };
}

export async function refundGift(
  db: Db,
  giftId: string,
  opts: { actor: string; reason: string; evenIfShipped?: boolean },
): Promise<RefundResult> {
  const actor = opts.actor.trim().slice(0, 80);
  const reason = opts.reason.trim().slice(0, 300);
  if (!actor) return { ok: false, code: "actor", error: "Enter your name — refunds are logged." };
  if (!reason) return { ok: false, code: "reason", error: "Enter a reason for the refund." };

  let gift = await giftById(db, giftId);
  if (!gift) return { ok: false, code: "missing", error: "That piñata wasn't found." };
  const cart = (await cartById(db, gift.cart_id)) as CartRow;
  if (cart.status !== "paid" || !cart.stripe_payment_intent) {
    return { ok: false, code: "not_paid", error: "This cart isn't paid — there is nothing to refund." };
  }
  if (gift.refund_status === "refunded") {
    return { ok: true, done: true, message: "This piñata was already refunded." };
  }
  const viaShopify = cart.fulfillment === "shopify";
  // An order that may be mid-creation is left alone until we know.
  const claimedAt = gift.order_claimed_at ? new Date(gift.order_claimed_at).getTime() : 0;
  if (gift.order_status === "creating" && Date.now() - claimedAt < 2 * 60_000) {
    return { ok: false, code: "busy", error: "This cart is being sent to fulfillment right now — try again in a couple of minutes." };
  }
  if (viaShopify && gift.order_status === "unknown" && Date.now() - claimedAt < UNKNOWN_WAIT_MS) {
    return {
      ok: false,
      code: "busy",
      error: "Its Shopify order may still be being created — wait ten minutes and try again.",
    };
  }
  const orders = shopifyOrders();

  if (gift.refund_status === "none") {
    // Shipped already? Then the piñata is with the carrier; a refund is a
    // decision, not a cancellation.
    if (viaShopify && gift.order_id && !opts.evenIfShipped) {
      try {
        const state = await orders.orderState(gift.order_id);
        if (state?.shipped && !state.cancelled) {
          return {
            ok: false,
            code: "shipped",
            error: "This piñata has already shipped. Refund it anyway only if that is what you mean.",
          };
        }
      } catch (e) {
        return { ok: false, code: "store_unreachable", error: `Couldn't check the order in Shopify: ${errText(e)}` };
      }
    }
    const claim = await db.query<GiftRow>(
      `update builder_multi_gifts
          set refund_status = 'started', refund_step = 'claimed', refund_reason = $2, refund_by = $3,
              refund_started_at = $4, refund_cents = total_cents, refund_error = null, updated_at = $4
        where id = $1 and refund_status = 'none'
          and (order_status in ('pending', 'failed', 'created', 'canceled')
               or (order_status in ('creating', 'unknown') and order_claimed_at < $5::timestamptz))
        returning *`,
      [gift.id, reason, actor, nowIso(),
        new Date(Date.now() - (viaShopify ? UNKNOWN_WAIT_MS : 2 * 60_000)).toISOString()],
    );
    if (!claim.rows[0]) {
      return { ok: false, code: "busy", error: "This piñata is being worked on — try again in a moment." };
    }
    gift = claim.rows[0];
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor, action: "refund_started",
      detail: { reason, cents: gift.refund_cents, evenIfShipped: opts.evenIfShipped === true },
    });
  }
  const cents = gift.refund_cents ?? gift.total_cents;
  const note = `Refunded by ${gift.refund_by ?? actor}: ${gift.refund_reason ?? reason}`.slice(0, 255);

  // 1. Fulfillment: stop the piñata being made or shipped.
  if (!past(gift, "canceled")) {
    if (!viaShopify) {
      if (gift.order_status === "created") {
        const c = await paper()
          .cancelUnit(cart.ref, gift.ref)
          .catch((e) => ({ ok: false as const, tooLate: false, error: errText(e) }));
        if (c.ok) {
          await db.query(`update builder_multi_gifts set order_status = 'canceled', updated_at = $2 where id = $1`, [
            gift.id,
            nowIso(),
          ]);
        } else if (c.tooLate && !opts.evenIfShipped) {
          // Nothing has been done: give the piñata back untouched.
          await db.query(
            `update builder_multi_gifts
                set refund_status = 'none', refund_step = null, refund_reason = null, refund_by = null,
                    refund_started_at = null, refund_cents = null, refund_error = null, updated_at = $2
              where id = $1 and refund_status = 'started' and stripe_refund_id is null`,
            [gift.id, nowIso()],
          );
          return {
            ok: false,
            code: "shipped",
            error: "Paper has already labelled or shipped this piñata. Refund it anyway only if that is what you mean.",
          };
        } else if (!c.tooLate) {
          return stop(db, gift, `Paper didn't cancel the piñata: ${c.error}`);
        }
      }
      // Not at Paper yet: it is cancelled there when its cart arrives.
    } else {
      try {
        if (!gift.order_id && gift.order_attempts > 0) {
          const found = await orders.findByTag(gift.ref);
          if (found) {
            await db.query(
              `update builder_multi_gifts set order_status = 'created', order_id = $2, order_name = $3, updated_at = $4 where id = $1`,
              [gift.id, found.id, found.name, nowIso()],
            );
            gift = { ...gift, order_status: "created", order_id: found.id, order_name: found.name };
          }
        }
        if (gift.order_id) {
          const state = await orders.orderState(gift.order_id);
          if (state && !state.cancelled && !state.shipped) {
            const c = await orders.cancelOrder(gift.order_id, note);
            if (!c.ok) return stop(db, gift, `Shopify wouldn't cancel the order: ${c.error}`);
          }
        } else {
          // Never made: it never will be (delivery skips refunded piñatas,
          // and this marks it plainly).
          await db.query(
            `update builder_multi_gifts set order_status = 'canceled', updated_at = $2 where id = $1 and order_id is null`,
            [gift.id, nowIso()],
          );
        }
      } catch (e) {
        return stop(db, gift, `Couldn't reach Shopify: ${errText(e)}`);
      }
    }
    gift = await setStep(db, gift, "canceled");
  }

  // 2. The money, through Stripe. Look before refunding: if an earlier try
  //    already refunded this piñata, use that refund.
  if (!past(gift, "money")) {
    try {
      const existing = (await stripe().listRefunds(cart.stripe_payment_intent)).find(
        (r) => r.metadata?.gift_ref === gift!.ref && r.status !== "failed" && r.status !== "canceled",
      );
      const refund =
        existing ??
        (await stripe().refund({
          paymentIntent: cart.stripe_payment_intent,
          cents,
          key: `ma-refund-${gift.id}`,
          meta: { cart_ref: cart.ref, gift_ref: gift.ref, by: actor },
        }));
      if (refund.amount !== cents) {
        return stop(db, gift, `Stripe refunded ${refund.amount} cents, expected ${cents} — check Stripe before going on.`);
      }
      if (refund.status === "failed" || refund.status === "canceled") {
        return stop(db, gift, `Stripe says the refund ${refund.status}.`);
      }
      gift = await setStep(db, gift, "money", { stripeRefundId: refund.id });
      await logEvent(db, {
        cartId: cart.id, giftId: gift.id, actor, action: "refund_money",
        detail: { refund: refund.id, cents },
      });
    } catch (e) {
      return stop(db, gift, `Stripe didn't refund: ${errText(e)}`);
    }
  }

  // 3. (Shopify route only) record the refund on the Shopify order.
  if (!past(gift, "recorded")) {
    if (viaShopify && gift.order_id) {
      try {
        const state = await orders.orderState(gift.order_id);
        if (state && state.refundedCents < cents) {
          const r = await orders.recordRefund(state, cents, note, `ma-refund-${gift.id}`);
          if (!r.ok) return stop(db, gift, `The money is refunded, but Shopify didn't record it: ${r.error}`);
        }
      } catch (e) {
        return stop(db, gift, `The money is refunded, but Shopify couldn't be reached to record it: ${errText(e)}`);
      }
    }
    gift = await setStep(db, gift, "recorded");
  }

  // 4. Undo the tax record for this piñata.
  if (!past(gift, "tax")) {
    if (gift.tax_txn_id && !gift.tax_reversal_id) {
      try {
        const rev = await stripe().taxReversal(gift.tax_txn_id, `${gift.ref}-refund`, {
          cart_ref: cart.ref,
          gift_ref: gift.ref,
        });
        gift = await setStep(db, gift, "tax", { taxReversalId: rev.id });
      } catch (e) {
        return stop(db, gift, `Refunded and recorded, but the Stripe Tax record wasn't reversed: ${errText(e)}`);
      }
    } else {
      gift = await setStep(db, gift, "tax");
    }
  }

  const done = await db.query<GiftRow>(
    `update builder_multi_gifts set refund_status = 'refunded', refund_error = null, updated_at = $2
      where id = $1 and refund_status = 'started' returning *`,
    [gift.id, nowIso()],
  );
  if (done.rows[0]) {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor, action: "refunded", detail: { cents } });
    // 5. Tell the buyer. Best effort: a missed email never undoes a refund.
    try {
      await mail().send(cart.buyer_email, refundEmail(cart, gift, cents), `ma-refund-mail-${gift.id}`);
    } catch (e) {
      console.error(`multi: refund email for ${gift.ref} failed: ${errText(e)}`);
    }
  }
  return { ok: true, done: true, message: `Refunded ${(cents / 100).toFixed(2)} for ${gift.ref}.` };
}
