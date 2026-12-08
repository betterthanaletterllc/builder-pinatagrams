import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { cartStatus } from "@/lib/multi/status";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The confirmation page's poll: where a cart stands, by the token in the
 * buyer's link. Works whatever the switch says (a paid cart must stay
 * visible after the feature is turned off).
 */
export async function GET(req: Request) {
  if (!multiBackendReady()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const ip = clientIp(req);
  if (!rateLimit(`multi-status:${ip}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  // The private token travels in a header (kept out of server logs and
  // anything that records addresses); the query is still read for older pages.
  const token = req.headers.get("x-cart-token") ?? new URL(req.url).searchParams.get("c") ?? "";
  // Asking Stripe / Shopify on the buyer's behalf is rationed harder than
  // reading our own tables.
  const nudge = rateLimit(`multi-nudge:${ip}`, 6, 60_000);
  let cart;
  try {
    cart = await cartStatus(await getDb(), token, { nudge });
  } catch (e) {
    console.error(`multi status failed: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "Try again in a moment." }, { status: 503 });
  }
  if (!cart) return NextResponse.json({ error: "Not found." }, { status: 404 });
  return NextResponse.json({ cart }, { headers: { "Cache-Control": "no-store" } });
}
