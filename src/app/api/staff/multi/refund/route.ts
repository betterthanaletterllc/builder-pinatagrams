import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { refundGift } from "@/lib/multi/refund";
import { staffActionAllowed } from "@/lib/multi/staff-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Refund one piñata of a Stripe-paid group order (lib/multi/refund): cancel
 * it at Paper (refused once labelled or shipped, unless staff tick "refund
 * even if it has shipped"), refund it through Stripe, reverse its Stripe
 * Tax record, email the buyer. Signed-in staff only; name and reason
 * required, and a second person's name ("approver") once the order's
 * refunds pass $500 (lib/multi/refund APPROVAL_OVER_CENTS). Refused when
 * money went back around the builder (Stripe's dashboard): check Stripe.
 */
export async function POST(req: Request) {
  if (!multiBackendReady()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!staffActionAllowed(req)) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    const r = await refundGift(await getDb(), String(body?.giftId ?? ""), {
      actor: String(body?.actor ?? ""),
      reason: String(body?.reason ?? ""),
      evenIfShipped: body?.evenIfShipped === true,
      approver: typeof body?.approver === "string" ? body.approver : undefined,
    });
    return r.ok
      ? NextResponse.json({ ok: true, message: r.message })
      : NextResponse.json({ error: r.error, code: r.code }, { status: r.code === "missing" ? 404 : 409 });
  } catch (e) {
    console.error(`staff refund failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json({ error: "The refund didn't finish — open the cart to see how far it got, then press Refund again." }, { status: 500 });
  }
}
