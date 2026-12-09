import { NextResponse } from "next/server";
import { multiBackendReady, paperNotifySecret } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { verifyPaperNotice, type PaperNotice } from "@/lib/multi/paper";
import { handlePaperNotice } from "@/lib/multi/paper-notice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Paper Next → the builder: "this piñata shipped". Signed
 * (`X-Paper-Signature: sha256=<HMAC of the raw body>`) with
 * PAPER_NOTIFY_SECRET — a different value from the token the builder posts
 * to Paper with. An unsigned or tampered call is refused with 401.
 *
 * Give Paper this address as the `builder-multi` channel's notify URL:
 *   https://builder.pinatagrams.com/api/webhooks/paper
 *
 * Works whatever MULTI_ADDRESS_CHECKOUT says: a cart paid before the
 * feature was turned off still ships, and its buyer still hears.
 */
export async function POST(req: Request) {
  const secret = paperNotifySecret();
  // (Paper refuses a secret under 32 characters; so does the builder)
  if (secret.length < 32 || !multiBackendReady()) {
    return NextResponse.json({ error: "Not configured." }, { status: 503 });
  }
  const raw = await req.text();
  let notice: PaperNotice;
  try {
    notice = verifyPaperNotice(raw, req.headers.get("x-paper-signature"), secret);
  } catch (e) {
    console.error(`paper notice refused: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }
  try {
    const r = await handlePaperNotice(await getDb(), notice);
    // A refund request gets the answer Paper's contract asks for.
    if (r.body) return NextResponse.json(r.body, { status: r.status });
    return NextResponse.json({ received: true, outcome: r.outcome }, { status: r.status });
  } catch (e) {
    console.error(`paper notice ${notice.eventId} failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json({ error: "Try again." }, { status: 500 });
  }
}
