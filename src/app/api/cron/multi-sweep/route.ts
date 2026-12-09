import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { sweep } from "@/lib/multi/sweep";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily safety net for several-recipient carts (lib/multi/sweep): finds
 * payments whose webhook never arrived, retries paid carts that haven't
 * reached Paper (or lack a receipt, tax record or shipped email), deletes
 * week-old unpaid carts. Does nothing (and says so) while
 * the feature has never been set up.
 *
 * Vercel Cron invokes this with `Authorization: Bearer ${CRON_SECRET}`.
 * Fails closed: no secret configured → 503, nothing touched.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET not configured — refusing to run." },
      { status: 503 },
    );
  }
  // compared in constant time (hashed first, so the lengths match)
  const h = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(h(req.headers.get("authorization") ?? ""), h(`Bearer ${secret}`))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  if (!multiBackendReady()) return NextResponse.json({ skipped: "not set up" });
  try {
    return NextResponse.json(await sweep(await getDb()));
  } catch (e) {
    console.error(`multi sweep failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json({ error: "sweep failed" }, { status: 500 });
  }
}
