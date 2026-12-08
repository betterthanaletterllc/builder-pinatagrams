import { NextResponse } from "next/server";
import { releaseCart } from "@/lib/multi/checkout";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The buyer is leaving the group path (one piñata left, going to the
 * regular checkout): close the Stripe page they opened earlier, if any, so
 * it can't also be paid. The private token travels in a header. Answers
 * `{ ok: true }`, or `already_paid` with the token of the paid order.
 */
export async function POST(req: Request) {
  if (!multiBackendReady()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`multi-release:${clientIp(req)}`, 10, 60_000)) {
    return NextResponse.json({ error: "Too many requests — give it a minute." }, { status: 429 });
  }
  const token = req.headers.get("x-cart-token") ?? "";
  try {
    const r = await releaseCart(await getDb(), token);
    if (r.ok) return NextResponse.json({ ok: true });
    const { status, ...rest } = r;
    return NextResponse.json(rest, { status });
  } catch (e) {
    console.error(`multi release failed: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "We couldn't close your earlier payment page just now — try again in a minute." }, { status: 503 });
  }
}
