import type { Db } from "./db";
import { cartOfChargePayment, chargeLinkPaid } from "./charge";
import { recordPayment, settleCart } from "./settle";
import { cartById, cartByPaymentIntent, flagForReview, logEvent, nowIso, releaseCodes } from "./store";
import { stripe, type StripeEvent, type StripeSession } from "./stripe";

/**
 * What the builder does with a (signature-checked) Stripe event.
 *
 * The Stripe account is shared with other apps, so most events are not
 * ours: anything that doesn't point at one of our carts is acknowledged
 * and ignored. Stripe sends events more than once and out of order; every
 * step here is a guarded state change, so a repeat does nothing new.
 *
 * The answer's status matters: 200 = done with this event; 500 = "send it
 * again later" — used when a paid cart hasn't reached Paper yet, so
 * Stripe's own retry schedule (minutes, then hours, for three days) keeps
 * finishing the job without any timer of ours.
 */

export type HandleResult = { status: 200 | 500; outcome: string };

async function remember(db: Db, event: StripeEvent, cartId: string | null, outcome: string): Promise<void> {
  await db.query(
    `insert into builder_multi_events (id, type, cart_id, received_at, outcome)
     values ($1, $2, $3, $4, $5)
     on conflict (id) do update set outcome = excluded.outcome, cart_id = coalesce(excluded.cart_id, builder_multi_events.cart_id)`,
    [`stripe:${event.id}`, event.type, cartId, nowIso(), outcome.slice(0, 200)],
  );
}

export async function handleStripeEvent(db: Db, event: StripeEvent): Promise<HandleResult> {
  const obj = event.data.object as Record<string, unknown>;
  const done = async (cartId: string | null, outcome: string, status: 200 | 500 = 200) => {
    await remember(db, event, cartId, outcome);
    return { status, outcome };
  };

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const cartId = typeof obj.client_reference_id === "string" ? obj.client_reference_id : null;
      // (phase 3) a payment page for a change Paper asked to be paid for
      if (cartId?.startsWith("mch_")) {
        const r = await chargeLinkPaid(db, await stripe().retrieveSession(String(obj.id)));
        return done(null, `change payment: ${r}`);
      }
      const known = cartId ? await cartById(db, cartId) : null;
      if (!known) return done(null, "not ours");
      // Read the session from Stripe itself: the amount and the paid flag
      // that orders are created on never come from the event's own copy.
      const session = await stripe().retrieveSession(String(obj.id));
      const paid = await recordPayment(db, session, event.type);
      if (!paid) return done(null, "not ours");
      if (!paid.proceed) {
        return done(paid.cart.id, session.payment_status === "paid" ? "paid, needs review" : "not paid yet");
      }
      const r = await settleCart(db, paid.cart.id);
      if (r.complete) return done(paid.cart.id, "complete");
      return done(paid.cart.id, r.retryLater ? "incomplete, retry" : "incomplete, needs staff", r.retryLater ? 500 : 200);
    }

    case "checkout.session.expired":
    case "checkout.session.async_payment_failed": {
      const cartId = typeof obj.client_reference_id === "string" ? obj.client_reference_id : null;
      const cart = cartId ? await cartById(db, cartId) : null;
      if (!cart || cart.stripe_session_id !== obj.id) return done(null, "not ours");
      await db.query(
        `update builder_multi_carts set status = 'expired', updated_at = $2 where id = $1 and status = 'awaiting_payment'`,
        [cart.id, nowIso()],
      );
      await releaseCodes(db, cart.id);
      return done(cart.id, "expired");
    }

    case "charge.refunded": {
      // A refund made in Stripe's dashboard, around the staff page:
      // fulfillment knows nothing of it. Say so.
      const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : null;
      const cart = pi ? await cartByPaymentIntent(db, pi) : null;
      if (!cart) {
        // (phase 3) a change's payment refunded in Stripe: a person checks it
        const change = pi ? await cartOfChargePayment(db, pi) : null;
        if (!change) return done(null, "not ours");
        const why = `A payment for a change to ${change.giftRef} was refunded in Stripe directly — check whether the change should still be made`;
        await flagForReview(db, change.cartId, why);
        await logEvent(db, { cartId: change.cartId, actor: "stripe", action: "needs_review", detail: { why } });
        return done(change.cartId, "change refund outside builder");
      }
      // Every refund made from the staff page carries its piñata's
      // reference in Stripe. Count those, in Stripe itself — not in our
      // rows, which may not have heard back from Stripe yet.
      let known: number;
      try {
        known = (await stripe().listRefunds(pi!))
          .filter((r) => r.metadata?.gift_ref && r.status !== "failed" && r.status !== "canceled")
          .reduce((sum, r) => sum + r.amount, 0);
      } catch (e) {
        console.error(`multi: couldn't list refunds for ${cart.ref}: ${e instanceof Error ? e.message : e}`);
        return done(cart.id, "couldn't check refunds, retry", 500);
      }
      const refunded = Number(obj.amount_refunded ?? 0);
      if (refunded > known) {
        const why = `Stripe shows ${refunded} cents refunded but the staff page refunded ${known} — a refund was made in Stripe directly; Paper was not told to cancel anything`;
        await flagForReview(db, cart.id, why);
        await logEvent(db, { cartId: cart.id, actor: "stripe", action: "needs_review", detail: { why } });
        return done(cart.id, "refund outside staff page");
      }
      return done(cart.id, "refund matches");
    }

    case "refund.failed":
    case "refund.updated": {
      if (obj.status !== "failed" && obj.status !== "canceled") return done(null, "ignored");
      const r = await db.query<{ id: string; cart_id: string; ref: string }>(
        `select id, cart_id, ref from builder_multi_gifts where stripe_refund_id = $1`,
        [String(obj.id)],
      );
      const gift = r.rows[0];
      if (!gift) return done(null, "not ours");
      // The money didn't go back: the piñata is NOT refunded. Put it back
      // to unrefunded (the next try uses a new Stripe key), and hold the
      // cart for a person — Paper may have cancelled the piñata, and its
      // tax record may already have been reversed.
      await db.query(
        `update builder_multi_gifts
            set refund_status = 'none', refund_step = null, refund_claimed_at = null, stripe_refund_id = null,
                refund_event_id = null, refund_attempts = refund_attempts + 1,
                refund_error = $2, updated_at = $3
          where id = $1 and stripe_refund_id = $4`,
        [gift.id, `Stripe says the refund ${obj.status}: the buyer has NOT been paid back. Refund again once the cart is checked.`, nowIso(), String(obj.id)],
      );
      const why = `Stripe says the refund for ${gift.ref} ${obj.status} — the buyer has NOT been paid back. The piñata is back to "not refunded" (check whether Paper cancelled it and whether its tax record was reversed), then refund it again`;
      await flagForReview(db, gift.cart_id, why);
      await logEvent(db, { cartId: gift.cart_id, giftId: gift.id, actor: "stripe", action: "refund_failed", detail: { why, refund: String(obj.id) } });
      return done(gift.cart_id, "refund failed");
    }

    case "charge.dispute.created": {
      const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : null;
      // (phase 3) a dispute on a change's payment counts for the order too:
      // no more charges or refunds from Paper until a person has looked
      const changeOf = pi ? await cartOfChargePayment(db, pi) : null;
      const cart = pi ? ((await cartByPaymentIntent(db, pi)) ?? (changeOf ? await cartById(db, changeOf.cartId) : null)) : null;
      if (!cart) return done(null, "not ours");
      await flagForReview(db, cart.id, "The buyer's bank opened a dispute (chargeback) on this payment — see Stripe");
      await logEvent(db, { cartId: cart.id, actor: "stripe", action: "dispute" });
      return done(cart.id, "dispute");
    }

    default:
      return { status: 200, outcome: "ignored" };
  }
}
