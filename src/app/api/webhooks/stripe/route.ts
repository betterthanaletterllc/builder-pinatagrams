import { NextResponse } from "next/server";
import { multiBackendReady, stripeWebhookSecret } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { verifyStripeWebhook, type StripeEvent } from "@/lib/multi/stripe";
import { handleStripeEvent } from "@/lib/multi/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Stripe → the builder: "this payment succeeded" (and its expiry, refund
 * and dispute cousins). The signature is checked against
 * STRIPE_WEBHOOK_SECRET on the RAW body before a byte is believed; an
 * unsigned, stale or tampered call is refused with 400.
 *
 * Point a Stripe webhook endpoint at
 *   https://builder.pinatagrams.com/api/webhooks/stripe
 * with these events: checkout.session.completed,
 * checkout.session.async_payment_succeeded,
 * checkout.session.async_payment_failed, checkout.session.expired,
 * charge.refunded, refund.updated, refund.failed, charge.dispute.created.
 *
 * Works whatever MULTI_ADDRESS_CHECKOUT says: turning the feature off must
 * never strand a cart that was already paid.
 */
export async function POST(req: Request) {
  const secret = stripeWebhookSecret();
  if (!secret || !multiBackendReady()) {
    return NextResponse.json({ error: "Not configured." }, { status: 503 });
  }
  const raw = await req.text();
  let event: StripeEvent;
  try {
    event = verifyStripeWebhook(raw, req.headers.get("stripe-signature"), secret);
  } catch (e) {
    console.error(`stripe webhook refused: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }
  try {
    const r = await handleStripeEvent(await getDb(), event);
    return NextResponse.json({ received: true, outcome: r.outcome }, { status: r.status });
  } catch (e) {
    // Our trouble (database, Stripe read): ask Stripe to send it again.
    console.error(`stripe webhook ${event.id} (${event.type}) failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json({ error: "Try again." }, { status: 500 });
  }
}
