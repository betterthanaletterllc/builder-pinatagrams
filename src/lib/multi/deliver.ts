import { alertStaff, staffUrl } from "./alert";
import type { Db } from "./db";
import { paper, type PaperIntakeBody } from "./paper";
import { paperSendsOptIn } from "./config";
import { paperCatalog } from "./paper-catalog";
import { noteCarrierChange } from "./paper-notice";
import { intakeProblem } from "./paper-contract";
import { orderCreateVariables, shopifyOrders } from "./shopify-orders";
import { flagForReview, giftsOf, logEvent, nowIso } from "./store";
import type { CartRow, GiftRow } from "./types";

/**
 * deliverPaidCart — the ONE step that hands a paid cart to whoever makes
 * and ships it. Everything before it (pricing, tax, payment) and after it
 * (receipt, tax record, refunds) is the same whatever sits behind it.
 *
 *   paper    WIRED IN. The cart goes to Paper Next as one order with a unit
 *            per piñata (channel `builder-multi`). No Shopify order exists.
 *            This is what every cart the app creates uses.
 *
 *   shopify  NOT WIRED IN. One already-paid Shopify order per piñata — the
 *            first design, built and tested before the owner chose Paper
 *            (2026-12-08). Nothing in the app creates a cart on this route;
 *            it is kept, with its tests, so it could be switched on later.
 *
 * Rules both keep: nothing is delivered for a cart that isn't paid (the
 * caller checks); it can be called again at any time, by several servers
 * at once, and a piñata is never handed over twice.
 */

/** How long a try with no known outcome is left alone before the next. */
export const UNKNOWN_WAIT_MS = 10 * 60_000;
/** Automatic tries before a step is left for a person. */
export const MAX_AUTO_ATTEMPTS = 6;
/** A step that just failed is not tried again automatically for this long:
 *  the buyer's confirmation page asks every few seconds, and a two-minute
 *  outage must not use up every automatic try. (A staff retry ignores it.) */
export const RETRY_GAP_MS = 3 * 60_000;
/** Paper being unreachable is the one failure that fixes itself, and
 *  sending again is always safe (same key, same order): keep trying far
 *  longer — Stripe's redeliveries for three days, then the daily sweep.
 *  A REFUSAL jumps straight to this limit. */
export const MAX_PAPER_ATTEMPTS = 30;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

export type DeliverOpts = { force: boolean; deadline: number };

/** Returns how many piñatas were handed over by this call. */
export async function deliverPaidCart(db: Db, cart: CartRow, opts: DeliverOpts): Promise<number> {
  return cart.fulfillment === "shopify" ? deliverAsShopifyOrders(db, cart, opts) : deliverToPaper(db, cart, opts);
}

/* --- Paper Next (wired in) --------------------------------------------------- */

/** The order as Paper takes it — built ONLY from what was saved at payment,
 *  so every try sends the same bytes (Paper refuses a changed body under
 *  the same Idempotency-Key). Every piñata is in it, always. */
export function paperIntakeBody(cart: CartRow, gifts: GiftRow[]): PaperIntakeBody {
  return {
    channel: "builder-multi",
    reference: cart.ref,
    placedAt: new Date(cart.paid_at ?? cart.created_at).toISOString(),
    buyer: {
      name: (cart.buyer_name || cart.buyer_email).slice(0, 120),
      email: cart.buyer_email,
      ...(cart.buyer_phone ? { phone: cart.buyer_phone } : {}),
      // (round 2) only once Paper takes the field: see config paperSendsOptIn.
      // A boolean only; an order from before it was asked leaves it out
      // (Paper's "did not say").
      ...(paperSendsOptIn() && typeof cart.marketing_opt_in === "boolean" ? { marketingOptIn: cart.marketing_opt_in } : {}),
    },
    payment: {
      provider: "stripe",
      paymentIntentId: cart.stripe_payment_intent ?? "",
      paidCents: cart.paid_cents ?? cart.total_cents,
      currency: "usd",
    },
    // (Paper takes one code field of up to 80 characters; two codes go in it, comma-separated.)
    discount: cart.discount_cents > 0 ? { code: cart.discount_codes.slice(0, 80), cents: cart.discount_cents } : null,
    units: gifts.flatMap((g) => (g.order_input.kind === "paper" ? [g.order_input.unit] : [])),
  };
}

/** A minute or two: Paper answers a repeat of the same key with the same
 *  order, so a lost answer needs no long quarantine — only enough to keep
 *  two servers from posting at the same instant. */
const PAPER_CLAIM_MS = 2 * 60_000;

/** Failed tries at cancelling a refunded piñata before a person is asked. */
const CANCEL_TRIES_BEFORE_PERSON = 5;
/** The date `days` from today where the workshop is (Central), YYYY-MM-DD. */
function centralDayPlus(days: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(Date.now() + days * 86_400_000));
}

/** A refunded piñata that Paper still holds and hasn't been asked to
 *  cancel (it was refunded before the cart reached Paper, or the server
 *  stopped between the two). */
export function needsPaperCancel(g: GiftRow): boolean {
  return (
    g.order_status === "created" &&
    g.paper_cancel === null &&
    (g.refund_status === "refunded" || (g.refund_status === "started" && (g.refund_step ?? "claimed") !== "claimed"))
  );
}

async function deliverToPaper(db: Db, cart: CartRow, opts: DeliverOpts): Promise<number> {
  // A Stripe TEST payment must never become a real piñata. On the live site
  // it can only mean a test key was configured there by mistake.
  if (cart.livemode === false && process.env.VERCEL_ENV === "production") {
    await flagForReview(db, cart.id, "This was a Stripe TEST payment on the live site — it has NOT been sent to the workshop");
    return 0;
  }
  const gifts = await giftsOf(db, cart.id);
  const made = await sendToPaper(db, cart, gifts, opts);
  await cancelRefundedAtPaper(db, cart, opts.deadline);
  return made;
}

async function sendToPaper(db: Db, cart: CartRow, gifts: GiftRow[], opts: DeliverOpts): Promise<number> {
  const open = gifts.filter((g) => g.order_status !== "created" && g.order_status !== "canceled");
  if (open.length === 0) return 0;
  // Every piñata was refunded before the cart was EVER sent: there is
  // nothing to make, so nothing is sent. (If a send was tried, Paper may
  // hold the order even though no answer came back — then it is sent again,
  // which returns that same order, and the refunded units are cancelled.)
  if (gifts.every((g) => g.refund_status === "refunded" && g.order_attempts === 0)) {
    await db.query(
      `update builder_multi_gifts set order_status = 'canceled', updated_at = $2
        where cart_id = $1 and order_status not in ('created', 'canceled') and order_attempts = 0`,
      [cart.id, nowIso()],
    );
    return 0;
  }
  const stale = new Date(Date.now() - PAPER_CLAIM_MS).toISOString();
  if (!opts.force && open.some((g) => g.order_attempts >= MAX_PAPER_ATTEMPTS)) {
    // Out of automatic tries. A send that was cut off mid-way must not sit
    // at "being sent" for ever: say plainly that it didn't finish.
    await db.query(
      `update builder_multi_gifts
          set order_status = 'failed', order_error = coalesce(order_error, 'the last try was cut off'), updated_at = $2
        where cart_id = $1 and order_status = 'creating' and order_claimed_at < $3::timestamptz`,
      [cart.id, nowIso(), stale],
    );
    return 0;
  }

  const now = nowIso();
  const claim = await db.query<{ id: string }>(
    `update builder_multi_gifts
        set order_status = 'creating', order_attempts = order_attempts + 1, order_claimed_at = $2, updated_at = $2
      where cart_id = $1
        and (order_status = 'pending'
             or (order_status in ('failed', 'unknown')
                 and ($5::boolean or order_claimed_at is null or order_claimed_at < $4::timestamptz))
             or (order_status = 'creating' and order_claimed_at < $3::timestamptz))
      returning id`,
    [cart.id, now, stale, new Date(Date.now() - RETRY_GAP_MS).toISOString(), opts.force],
  );
  if (claim.rows.length === 0) return 0; // another server is sending it, or it is too soon to try again

  const settle = (status: "failed", error: string, giveUp = false) =>
    db.query(
      `update builder_multi_gifts
          set order_status = $2, order_error = $3, updated_at = $4,
              order_attempts = case when $5::boolean then greatest(order_attempts, $6::int) else order_attempts end
        where cart_id = $1 and order_status = 'creating'`,
      [cart.id, status, error, nowIso(), giveUp, MAX_PAPER_ATTEMPTS],
    );

  // Would Paper take it NOW? (A date can pass while Paper was down.) If
  // not, and Paper doesn't already have this order from a try whose answer
  // was lost, sending is pointless: stop and tell a person. If Paper DOES
  // have it, sending again just returns the order it took.
  let body = paperIntakeBody(cart, gifts);
  // Paper's catalog as it stands now. Unreadable: the phone and body rules
  // are left to Paper (it refuses what it can't take, and that is handled).
  const catalog = await paperCatalog();
  const check = (b: PaperIntakeBody) =>
    intakeProblem(b, {
      key: cart.id,
      today: centralDayPlus(0),
      nowMs: Date.now(),
      fedexNeedsPhone: catalog ? catalog.fedexNeedsRecipientPhone : false,
      ...(catalog ? { bodies: catalog.bodies } : {}),
    });
  let problem = check(body);
  if (problem) {
    let held: boolean | null = null;
    try {
      held = (await paper().status(cart.ref)) !== null;
    } catch {
      held = null; // can't tell now: try again later
    }
    if (held === null) {
      await settle("failed", `Paper would refuse this order now (${problem.field}: ${problem.error}) — checking whether it already has it`);
      return 0;
    }
    if (!held) {
      // Paper has never taken this order, so it may be sent in a new form
      // (Paper remembers only orders it took). Leave out the piñatas that
      // were refunded — that is how staff unblock an order one of whose
      // dates has passed: refund that piñata, and the rest goes.
      const refunded = new Set(gifts.filter((g) => g.refund_status !== "none").map((g) => g.ref));
      if (refunded.size > 0 && refunded.size < gifts.length) {
        const trimmed = { ...body, units: body.units.filter((u) => !refunded.has(u.unitRef)) };
        if (!check(trimmed)) {
          await db.query(
            `update builder_multi_gifts set order_status = 'canceled', updated_at = $2
              where cart_id = $1 and refund_status <> 'none' and order_status in ('creating', 'pending', 'failed')`,
            [cart.id, nowIso()],
          );
          await logEvent(db, { cartId: cart.id, actor: "system", action: "sent_without_refunded", detail: { left_out: [...refunded] } });
          body = trimmed;
          problem = null;
        }
      }
    }
    if (problem && !held) {
      const why =
        problem.field.endsWith("requestedDate")
          ? `A requested delivery date (${problem.field}) passed before the order reached Paper, and Paper won't take a date in the past. Refund that piñata: the rest of the order is then sent without it ("Try again" after clearing this flag).`
          : `Paper would refuse this order as it is (${problem.field}: ${problem.error}) — it has NOT been sent`;
      await settle("failed", why, true);
      await flagForReview(db, cart.id, why);
      await logEvent(db, { cartId: cart.id, actor: "system", action: "needs_review", detail: { why } });
      return 0;
    }
  }

  let result;
  try {
    result = await paper().intake(body, cart.id);
  } catch (e) {
    await settle("failed", errText(e));
    return 0;
  }
  if (!result.ok) {
    // Refused = Paper read it and said no: sending the same thing again
    // can't help, so automatic tries stop and a person reads the reason.
    await settle("failed", result.error, result.refused);
    await logEvent(db, {
      cartId: cart.id, actor: "system", action: result.refused ? "paper_refused" : "paper_unreachable",
      detail: { error: result.error },
    });
    console.error(`multi: Paper ${result.refused ? "refused" : "didn't take"} ${cart.ref}: ${result.error}`);
    if (result.refused) {
      await alertStaff(`ma-refused-${cart.id}-${gifts[0]?.order_attempts ?? 0}`, `Group order ${cart.ref} is PAID but was refused by Paper`, [
        `Group order ${cart.ref} is paid, and Paper refused to take it. It will not be retried automatically.`,
        "Paper's reason is on its staff page:",
        staffUrl(cart.host, cart.id),
      ]);
    }
    return 0;
  }

  let made = 0;
  for (const u of result.units) {
    const r = await db.query<{ id: string }>(
      `update builder_multi_gifts
          set order_status = 'created', order_id = $3, ship_day = $4, order_error = null, updated_at = $5
        where cart_id = $1 and ref = $2 and order_status = 'creating'
        returning id`,
      [cart.id, u.unitRef, u.paperUnitId, u.shipDay, nowIso()],
    );
    made += r.rows.length;
  }
  // Paper moved a FedEx piñata to USPS Priority as it took the order: save
  // it and tell the buyer (lib/multi/paper-notice). A failure here is caught
  // up by the notice Paper sends and by the daily status check.
  for (const u of result.units) {
    if (!u.carrierChanged) continue;
    const g = (await giftsOf(db, cart.id)).find((x) => x.ref === u.unitRef);
    if (!g) continue;
    await noteCarrierChange(db, cart, g, u.carrierChanged).catch((e) =>
      console.error(`multi: couldn't record Paper's switch of ${u.unitRef} to Priority: ${errText(e)}`),
    );
  }
  // A unit we sent that Paper didn't answer for: never assume it's there.
  await settle("failed", "Paper took the order but didn't return this piñata");
  await db.query(`update builder_multi_carts set paper_order_id = $2, updated_at = $3 where id = $1`, [
    cart.id,
    result.orderId,
    nowIso(),
  ]);
  await logEvent(db, {
    cartId: cart.id, actor: "system", action: "sent_to_paper",
    detail: { orderId: result.orderId, units: result.units.length },
  });
  return made;
}

/**
 * A piñata refunded BEFORE its cart reached Paper was still sent (the order
 * must be the same on every try) — take it back out. Checked on every pass,
 * not only the one that delivered the cart, so a server that stopped in
 * between is caught up. If Paper can't or won't cancel it, a person is told.
 */
async function cancelRefundedAtPaper(db: Db, cart: CartRow, deadline: number): Promise<void> {
  for (const g of (await giftsOf(db, cart.id)).filter(needsPaperCancel)) {
    if (Date.now() > deadline) return; // the next pass carries on
    const c = await paper().cancelUnit(cart.ref, g.ref).catch((e) => ({ ok: false as const, tooLate: false, error: errText(e) }));
    if (c.ok) {
      await db.query(
        `update builder_multi_gifts set order_status = 'canceled', paper_cancel = 'cancelled', updated_at = $2 where id = $1`,
        [g.id, nowIso()],
      );
      await logEvent(db, { cartId: cart.id, giftId: g.id, actor: "system", action: "cancelled_at_paper" });
      continue;
    }
    if (c.tooLate) {
      await db.query(`update builder_multi_gifts set paper_cancel = 'too_late', updated_at = $2 where id = $1`, [g.id, nowIso()]);
    } else {
      // Paper didn't answer (or said something passing): try again on the
      // next pass. A person is asked only after several failed tries, or
      // once its ship day is near enough that Paper may start making it.
      await logEvent(db, { cartId: cart.id, giftId: g.id, actor: "system", action: "paper_cancel_failed", detail: { paper: c.error } });
      const tries = Number(
        (
          await db.query<{ n: string | number }>(
            `select count(*) as n from builder_multi_log where gift_id = $1 and action = 'paper_cancel_failed'`,
            [g.id],
          )
        ).rows[0]?.n ?? 0,
      );
      const soon = !!g.ship_day && g.ship_day <= centralDayPlus(2);
      if (tries < CANCEL_TRIES_BEFORE_PERSON && !soon) continue;
    }
    const why = c.tooLate
      ? `${g.ref} was refunded, but Paper had already labelled or shipped it — it will still arrive`
      : `${g.ref} was refunded before the order reached Paper, and Paper could not cancel it — cancel it in Paper by hand, then clear this flag`;
    await flagForReview(db, cart.id, why);
    await logEvent(db, { cartId: cart.id, giftId: g.id, actor: "system", action: "needs_review", detail: { why, paper: c.error } });
  }
}

/* --- Shopify orders (NOT wired in) ------------------------------------------- */

async function deliverAsShopifyOrders(db: Db, cart: CartRow, opts: DeliverOpts): Promise<number> {
  let made = 0;
  for (const g of await giftsOf(db, cart.id)) {
    if (Date.now() > opts.deadline) break;
    if (g.order_status === "created") continue;
    if (await createShopifyOrder(db, cart, g, opts.force)) made++;
  }
  return made;
}

/**
 * Create (or find) the Shopify order for one piñata. true = it now has one.
 * Shopify has no "same key, same order" promise for order creation, so a
 * try whose outcome is unknown (a timeout, a crash) waits ten minutes, then
 * looks for an order carrying this piñata's tag before creating anything.
 */
async function createShopifyOrder(db: Db, cart: CartRow, gift: GiftRow, force: boolean): Promise<boolean> {
  if (gift.order_input.kind !== "shopify") return false;
  const st = gift.order_status;
  if (st === "created") return true;
  if (st === "canceled" || gift.refund_status !== "none") return false;
  const claimedAt = gift.order_claimed_at ? new Date(gift.order_claimed_at).getTime() : 0;
  // Someone is on it, or its last try has no known outcome yet: wait.
  if ((st === "creating" || st === "unknown") && Date.now() - claimedAt < UNKNOWN_WAIT_MS) return false;
  if (st === "failed" && !force && (gift.order_attempts >= MAX_AUTO_ATTEMPTS || Date.now() - claimedAt < RETRY_GAP_MS)) {
    return false;
  }

  const now = nowIso();
  const claim = await db.query<{ id: string }>(
    `update builder_multi_gifts
        set order_status = 'creating', order_attempts = order_attempts + 1,
            order_claimed_at = $2, updated_at = $2
      where id = $1 and order_status = $3 and order_attempts = $4 and refund_status = 'none'
      returning id`,
    [gift.id, now, st, gift.order_attempts],
  );
  if (!claim.rows[0]) return false; // another server took it

  const set = (status: string, extra: Record<string, unknown> = {}) =>
    db.query(
      `update builder_multi_gifts
          set order_status = $2, order_error = $3, order_id = coalesce($4, order_id),
              order_name = coalesce($5, order_name), updated_at = $6
        where id = $1 and order_status = 'creating'`,
      [gift.id, status, extra.error ?? null, extra.orderId ?? null, extra.orderName ?? null, nowIso()],
    );

  const port = shopifyOrders();
  try {
    // Not the first try: Shopify may already hold this piñata's order.
    if (gift.order_attempts > 0) {
      const found = await port.findByTag(gift.ref);
      if (found) {
        await set("created", { orderId: found.id, orderName: found.name });
        await logEvent(db, {
          cartId: cart.id, giftId: gift.id, actor: "system", action: "order_found",
          detail: { order: found.name },
        });
        return true;
      }
    }
    const out = await port.createOrder(
      orderCreateVariables(
        gift.order_input.order,
        { email: cart.buyer_email, name: cart.buyer_name },
        { paymentIntent: cart.stripe_payment_intent!, livemode: cart.livemode === true },
      ),
    );
    if (out.ok) {
      await set("created", { orderId: out.order.id, orderName: out.order.name });
      await logEvent(db, {
        cartId: cart.id, giftId: gift.id, actor: "system", action: "order_created",
        detail: { order: out.order.name },
      });
      return true;
    }
    await set(out.definite ? "failed" : "unknown", { error: out.error });
    await logEvent(db, {
      cartId: cart.id, giftId: gift.id, actor: "system",
      action: out.definite ? "order_refused" : "order_unknown",
      detail: { error: out.error },
    });
    console.error(`multi: order for ${gift.ref} ${out.definite ? "refused" : "unknown"}: ${out.error}`);
    return false;
  } catch (e) {
    // The lookup failed, or something threw mid-way: outcome unknown.
    await set("unknown", { error: errText(e) }).catch(() => {});
    console.error(`multi: order for ${gift.ref} unknown: ${errText(e)}`);
    return false;
  }
}
