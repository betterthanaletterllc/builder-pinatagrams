import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { setKill } from "@/lib/multi/single-share";
import { staffActionAllowed } from "@/lib/multi/staff-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The share setting's kill switch (lib/multi/single-share): `{ on: true }`
 * sends every single piñata to Shopify from the next checkout on, with no
 * redeploy; `{ on: false }` lets the share setting work again. Signed-in
 * staff only; a name is required (it is kept with the switch).
 */
export async function POST(req: Request) {
  if (!multiBackendReady()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!staffActionAllowed(req)) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const actor = String(body?.actor ?? "").trim();
  if (!actor) return NextResponse.json({ error: "Type your name first." }, { status: 400 });
  if (typeof body?.on !== "boolean") return NextResponse.json({ error: "Say on or off." }, { status: 400 });
  try {
    await setKill(await getDb(), body.on, actor);
    return NextResponse.json({
      ok: true,
      message: body.on
        ? "Done: every single piñata goes to Shopify's checkout from now on."
        : "Done: the share setting works again.",
    });
  } catch (e) {
    console.error(`single kill switch: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "Couldn't save the switch — try again." }, { status: 500 });
  }
}
