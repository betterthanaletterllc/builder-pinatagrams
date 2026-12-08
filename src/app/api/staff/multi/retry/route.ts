import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { staffResendShipped } from "@/lib/multi/paper-notice";
import { staffClearReview, staffResendReceipt, staffRetry } from "@/lib/multi/staff";
import { staffActionAllowed } from "@/lib/multi/staff-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Staff actions on a whole cart: "retry" (create the missing orders, tax
 * records and receipt), "receipt" (send the receipt again), "clear" (a
 * person has checked a flagged cart). Signed-in staff only.
 */
export async function POST(req: Request) {
  if (!multiBackendReady()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!staffActionAllowed(req)) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const cartId = String(body?.cartId ?? "");
  const actor = String(body?.actor ?? "").trim().slice(0, 80);
  const what = String(body?.what ?? "retry");
  if (!actor) return NextResponse.json({ error: "Enter your name — actions are logged." }, { status: 400 });
  try {
    const db = await getDb();
    if (what === "clear") {
      const note = String(body?.note ?? "").trim();
      if (!note) return NextResponse.json({ error: "Say what you checked." }, { status: 400 });
      const ok = await staffClearReview(db, cartId, actor, note);
      return ok
        ? NextResponse.json({ ok: true, message: "Cleared. Press “Try again” to finish the cart." })
        : NextResponse.json({ error: "Nothing to clear on that cart." }, { status: 404 });
    }
    if (what === "shipped") {
      const ok = await staffResendShipped(db, String(body?.giftId ?? ""), actor);
      return ok
        ? NextResponse.json({ ok: true, message: "Shipped email sent." })
        : NextResponse.json({ error: "That email couldn't be sent just now — see the row." }, { status: 409 });
    }
    const r = what === "receipt" ? await staffResendReceipt(db, cartId, actor) : await staffRetry(db, cartId, actor);
    if (!r) return NextResponse.json({ error: "That cart wasn't found (or isn't paid)." }, { status: 404 });
    return NextResponse.json({
      ok: true,
      message: r.complete
        ? "Everything is done for this cart."
        : r.retryLater
          ? "Not finished yet — some steps are waiting (see each row). Try again in a few minutes."
          : "Not finished — see the error on each row.",
    });
  } catch (e) {
    console.error(`staff ${what} failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json({ error: "That didn't work — try again." }, { status: 500 });
  }
}
