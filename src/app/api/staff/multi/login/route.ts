import { NextResponse } from "next/server";
import {
  newStaffSession,
  STAFF_COOKIE,
  STAFF_SESSION_MS,
  staffConfigured,
  staffKeyMatches,
} from "@/lib/multi/staff-auth";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Sign in to the staff pages with the shared key (lib/multi/staff-auth).
 *  DELETE signs out. */
export async function POST(req: Request) {
  if (!staffConfigured()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`staff-login:${clientIp(req)}`, 5, 60_000)) {
    return NextResponse.json({ error: "Too many tries — wait a minute." }, { status: 429 });
  }
  const body = (await req.json().catch(() => null)) as { key?: unknown } | null;
  if (!staffKeyMatches(typeof body?.key === "string" ? body.key : "")) {
    return NextResponse.json({ error: "That key isn't right." }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(STAFF_COOKIE, newStaffSession(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: STAFF_SESSION_MS / 1000,
  });
  return res;
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(STAFF_COOKIE);
  return res;
}
