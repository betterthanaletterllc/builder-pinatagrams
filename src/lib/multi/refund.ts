import type { Db } from "./db";
import { UNKNOWN_WAIT_MS } from "./deliver";
import { paper } from "./paper";
import { mail, refundEmail } from "./receipt";
import { shopifyOrders } from "./shopify-orders";
import { cartById, flagForReview, giftById, logEvent, nowIso } from "./store";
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
 * each step checks what already exists before acting — and only ONE call
 * works on a piñata at a time (a second press while the first is still
 * running is told to wait).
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
  // The row is no longer a started refund: someone else changed it. Stop —
  // never carry on with a step on a piñata this call doesn't hold.
  if (!r.rows[0]) throw new LostClaim();
  return r.rows[0];
}

class LostClaim extends Error {}
/** How long one call may hold a piñata's refund before another may take over
 *  (a server that died mid-refund). Longer than any call can run. */
const REFUND_LEASE_MS = 2 * 60_000;

async function stop(db: Db, gift: GiftRow, error: string): Promise<RefundResult> {
  await db.query(
    `update builder_multi_gifts set refund_error = $2, refund_claimed_at = null, updated_at = $3 where id = $1`,
    [gift.id, error, nowIso()],
  );
  return { ok: false, code: "stopped", error };
}

export async function refundGift(
  db: Db,
  giftId: string,
  opts: RefundOpts,
): Promise<RefundResult> {
  try {
    return await refundGiftInner(db, giftId, opts);
  } catch (e) {
    if (!(e instanceof LostClaim)) throw e;
    return { ok: false, code: "busy", error: "This refund was changed by someone else while it was running — reload the page to see where it stands." };
  }
}

export type RefundOpts = {
  actor: string;
  reason: string;
  evenIfShipped?: boolean;
  /** Paper asked for this refund (round 2, contract C): Paper cancels the
   *  piñata itself when its staff chose to, so nothing is cancelled at Paper
   *  from here, and a shipped piñata is refunded (Paper's staff decided). */
  fromPaper?: boolean;
  /** Paper's eventId for that request: recorded with the claim itself, so
   *  only the request that claimed the refund can later be told it's done. */
  paperEventId?: string;
  /** A second named person who approved it: required on the staff page once
   *  the cart's refunds, this one counted, pass APPROVAL_OVER_CENTS. */
  approver?: string;
};

/** Over this many cents refunded on one cart (counting the new refund),
 *  a second named person must approve a staff-page refund — the rule Paper
 *  and the Portal apply. Paper applies it to its own requests itself. */
export const APPROVAL_OVER_CENTS = 50_000;

/**
 * Money refunded on this payment that no piñata's refund accounts for:
 * refunds made in Stripe's dashboard (or anywhere else around the staff
 * page and Paper). Every refund the builder makes carries its piñata's
 * reference (metadata gift_ref); anything else counts here. Failed and
 * cancelled refunds don't count.
 */
export async function refundedOutside(paymentIntent: string): Promise<number> {
  const all = (await stripe().listRefunds(paymentIntent)).filter((r) => r.status !== "failed" && r.status !== "canceled");
  return all.filter((r) => !r.metadata?.gift_ref).reduce((sum, r) => sum + r.amount, 0);
}

/** "Check Stripe": a refund was made around the builder, or one failed.
 *  Nothing more is refunded on such a cart until a person has looked. */
export const OUTSIDE_REFUND_TEXT =
  "A refund was made on this payment outside the builder (or a refund failed). Check Stripe before refunding anything more; clear the cart's flag once it adds up.";
/** The two flags that mean money may already have gone back: a refund made
 *  in Stripe directly (lib/multi/webhook, charge.refunded) and a refund
 *  Stripe reported as failed. Other flags (a payment to check, a date that
 *  passed — whose fix may be this very refund) don't stop a staff refund. */
const refundFlag = (why: string | null) => !!why && /made in Stripe directly|NOT been paid back/.test(why);

async function refundGiftInner(
  db: Db,
  giftId: string,
  opts: RefundOpts,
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
  // Never refund on top of money that went back around the builder: the
  // same piñata could be paid back twice. (A flag about refunds means a
  // person must look first; other flags — a payment to check, say — don't
  // stop a refund.)
  if (refundFlag(cart.needs_review) || (opts.fromPaper && cart.needs_review)) {
    return { ok: false, code: "check_stripe", error: OUTSIDE_REFUND_TEXT };
  }
  try {
    if ((await refundedOutside(cart.stripe_payment_intent)) > 0) {
      return { ok: false, code: "check_stripe", error: OUTSIDE_REFUND_TEXT };
    }
  } catch (e) {
    return { ok: false, code: "stripe_unreachable", error: `Couldn't check the payment's refunds in Stripe: ${errText(e)}` };
  }
  // A second person for big refunds (staff page only; Paper applies the
  // same rule before it asks).
  if (!opts.fromPaper && gift.refund_status === "none") {
    const done = await db.query<{ cents: string | number | null }>(
      `select coalesce(sum(coalesce(refund_cents, total_cents)), 0) as cents from builder_multi_gifts
        where cart_id = $1 and refund_status <> 'none'`,
      [cart.id],
    );
    const total = Number(done.rows[0]?.cents ?? 0) + gift.total_cents;
    if (total > APPROVAL_OVER_CENTS) {
      const approver = (opts.approver ?? "").trim().slice(0, 80);
      if (!approver || approver.toLowerCase() === actor.toLowerCase()) {
        return {
          ok: false,
          code: "approval",
          error: `Refunds on this order would come to $${(total / 100).toFixed(2)}: over $${APPROVAL_OVER_CENTS / 100}, a second person must approve. Enter their name under "Approved by".`,
        };
      }
      opts = { ...opts, reason: `${reason} (approved by ${approver})` };
    }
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
              refund_started_at = $4, refund_claimed_at = $4, refund_cents = total_cents, refund_error = null,
              refund_event_id = $6, updated_at = $4
        where id = $1 and refund_status = 'none'
          and (order_status in ('pending', 'failed', 'created', 'canceled')
               or (order_status in ('creating', 'unknown') and order_claimed_at < $5::timestamptz))
        returning *`,
      [gift.id, opts.reason.trim().slice(0, 300), actor, nowIso(),
        new Date(Date.now() - (viaShopify ? UNKNOWN_WAIT_MS : 2 * 60_000)).toISOString(),
        opts.paperEventId ?? null],
    );
    if (!claim.rows[0]) {
      return { ok: false, code: "busy", error: "This piñata is being worked on — try again in a moment." };
    }
    gift = claim.rows[0];
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor, action: "refund_started",
      detail: { reason, cents: gift.refund_cents, evenIfShipped: opts.evenIfShipped === true, ...(opts.approver ? { approver: opts.approver } : {}) },
    });
  } else {
    // Carrying on a refund someone started: take it over only if nobody is
    // working on it right now.
    const lease = await db.query<GiftRow>(
      `update builder_multi_gifts set refund_claimed_at = $2, updated_at = $2
        where id = $1 and refund_status = 'started'
          and (refund_claimed_at is null or refund_claimed_at < $3::timestamptz)
        returning *`,
      [gift.id, nowIso(), new Date(Date.now() - REFUND_LEASE_MS).toISOString()],
    );
    if (!lease.rows[0]) {
      return { ok: false, code: "busy", error: "This refund is already being worked on — give it a couple of minutes, then reload." };
    }
    gift = lease.rows[0];
  }
  const cents = gift.refund_cents ?? gift.total_cents;
  const note = `Refunded by ${gift.refund_by ?? actor}: ${gift.refund_reason ?? reason}`.slice(0, 255);

  // 1. Fulfillment: stop the piñata being made or shipped.
  if (!past(gift, "canceled")) {
    if (opts.fromPaper) {
      // Paper's own decision, made in Paper: it cancels the piñata itself if
      // its staff chose to, so the sweep must never cancel it from here.
      await db.query(
        `update builder_multi_gifts set paper_cancel = 'paper_decides', updated_at = $2 where id = $1 and paper_cancel is null`,
        [gift.id, nowIso()],
      );
      gift = { ...gift, paper_cancel: gift.paper_cancel ?? "paper_decides" };
      await logEvent(db, { cartId: cart.id, giftId: gift.id, actor, action: "refund_requested_by_paper" });
    } else if (!viaShopify) {
      if (gift.order_status === "created") {
        const c = await paper()
          .cancelUnit(cart.ref, gift.ref)
          .catch((e) => ({ ok: false as const, tooLate: false, error: errText(e) }));
        if (c.ok) {
          await db.query(
            `update builder_multi_gifts set order_status = 'canceled', paper_cancel = 'cancelled', updated_at = $2 where id = $1`,
            [gift.id, nowIso()],
          );
          await logEvent(db, { cartId: cart.id, giftId: gift.id, actor, action: "cancelled_at_paper" });
        } else if (c.tooLate && !opts.evenIfShipped) {
          // Nothing has been done: give the piñata back untouched.
          await db.query(
            `update builder_multi_gifts
                set refund_status = 'none', refund_step = null, refund_reason = null, refund_by = null,
                    refund_started_at = null, refund_claimed_at = null, refund_cents = null, refund_error = null,
                    updated_at = $2
              where id = $1 and refund_status = 'started' and refund_step = 'claimed' and stripe_refund_id is null`,
            [gift.id, nowIso()],
          );
          return {
            ok: false,
            code: "shipped",
            error: "Paper has already labelled or shipped this piñata. Refund it anyway only if that is what you mean.",
          };
        } else if (c.tooLate) {
          // Refunding on purpose although it ships: say so, for good.
          await db.query(`update builder_multi_gifts set paper_cancel = 'too_late', updated_at = $2 where id = $1`, [
            gift.id,
            nowIso(),
          ]);
          await logEvent(db, {
            cartId: cart.id, giftId: gift.id, actor, action: "refund_but_still_ships",
            detail: { note: "Paper had already labelled or shipped it; refunded anyway on request" },
          });
          gift = { ...gift, paper_cancel: "too_late" };
        } else {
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
          // a new key after a refund that failed (Stripe would give the
          // failed one back for the old key for 24 hours)
          key: gift.refund_attempts > 0 ? `ma-refund-${gift.id}-${gift.refund_attempts}` : `ma-refund-${gift.id}`,
          meta: { cart_ref: cart.ref, gift_ref: gift.ref, by: actor },
        }));
      if (refund.amount !== cents) {
        return stop(db, gift, `Stripe refunded ${refund.amount} cents, expected ${cents} — check Stripe before going on.`);
      }
      if (refund.status === "failed" || refund.status === "canceled") {
        return stop(db, gift, `Stripe says the refund ${refund.status}.`);
      }
      // Done only once Stripe says so: a refund still on its way can yet
      // fail. The next press finds it (by the piñata's reference) and goes
      // on when it has succeeded.
      if (refund.status !== "succeeded") {
        return stop(db, gift, `Stripe is still processing the refund (${refund.status}) — press Refund again in a few minutes.`);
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
    // The freshest word on the tax record (it may have been written while
    // this refund was running).
    const fresh = (await giftById(db, gift.id)) ?? gift;
    let txnId = fresh.tax_txn_id;
    if (!txnId && fresh.tax_txn_attempts > 0 && fresh.tax.calculationId) {
      // A record was TRIED and we never learned its id (a lost answer, or
      // it is being written this second). Stripe gives back the same record
      // for the same piñata — ask, so it can be reversed.
      try {
        txnId = (await stripe().taxTransaction(fresh.tax.calculationId, gift.ref, { cart_ref: cart.ref, gift_ref: gift.ref })).id;
        await db.query(
          `update builder_multi_gifts set tax_txn_status = 'recorded', tax_txn_id = $2, tax_txn_error = null, updated_at = $3 where id = $1`,
          [gift.id, txnId, nowIso()],
        );
      } catch (e) {
        // Can't tell whether Stripe Tax holds a record. The refund itself
        // is done; a person checks the tax side.
        const why = `${gift.ref} is refunded, but its Stripe Tax record could not be checked — look for ${gift.ref} in Stripe Tax and reverse it by hand if it is there`;
        await flagForReview(db, cart.id, why);
        await logEvent(db, { cartId: cart.id, giftId: gift.id, actor: "system", action: "needs_review", detail: { why, stripe: errText(e) } });
      }
    }
    if (txnId && !fresh.tax_reversal_id) {
      try {
        const rev = await stripe().taxReversal(txnId, `${gift.ref}-refund`, {
          cart_ref: cart.ref,
          gift_ref: gift.ref,
        });
        gift = await setStep(db, gift, "tax", { taxReversalId: rev.id });
      } catch (e) {
        return stop(db, gift, `The money is refunded, but the Stripe Tax record wasn't reversed: ${errText(e)}`);
      }
    } else {
      gift = await setStep(db, gift, "tax");
    }
  }

  const done = await db.query<GiftRow>(
    `update builder_multi_gifts
        set refund_status = 'refunded', refund_error = null, refund_claimed_at = null, updated_at = $2
      where id = $1 and refund_status = 'started' returning *`,
    [gift.id, nowIso()],
  );
  if (done.rows[0]) {
    await logEvent(db, { cartId: cart.id, giftId: gift.id, actor, action: "refunded", detail: { cents } });
    // 5. Tell the buyer. Best effort: a missed email never undoes a refund.
    try {
      const ships = !viaShopify && gift.paper_cancel === "too_late";
      await mail().send(cart.buyer_email, refundEmail(cart, gift, cents, ships), `ma-refund-mail-${gift.id}`);
    } catch (e) {
      console.error(`multi: refund email for ${gift.ref} failed: ${errText(e)}`);
    }
  }
  const stillShips = !viaShopify && gift.paper_cancel === "too_late";
  return {
    ok: true,
    done: true,
    message: `Refunded $${(cents / 100).toFixed(2)} for ${gift.ref}.${
      stillShips ? " Paper had already labelled or shipped it, so it will still arrive." : ""
    }`,
  };
}
