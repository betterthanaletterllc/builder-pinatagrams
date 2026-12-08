import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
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

/**
 * Wrong keys are counted in the database (the in-memory limit below can be
 * dodged by landing on another server):
 *   - from ONE address: 10 in 15 minutes closes sign-in for that address;
 *   - from everyone together: 300 in 15 minutes closes it for everyone.
 * The first stops a guesser; the second is a ceiling against a guesser with
 * many addresses. Neither can be tripped by a few stray wrong keys, so
 * nobody can keep staff out with a trickle of bad tries. (A long random key
 * is what actually makes guessing hopeless — see .env.example.)
 */
const MAX_FAILS_PER_ADDRESS = 10;
const MAX_FAILS_ALL = 300;
const FAIL_WINDOW_MS = 15 * 60_000;

const addressTag = (ip: string) => createHash("sha256").update(`staff-login:${ip}`).digest("hex").slice(0, 16);

/** Sign in to the staff pages with the shared key (lib/multi/staff-auth).
 *  DELETE signs out. */
export async function POST(req: Request) {
  if (!staffConfigured()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const ip = clientIp(req);
  if (!rateLimit(`staff-login:${ip}`, 5, 60_000)) {
    return NextResponse.json({ error: "Too many tries — wait a minute." }, { status: 429 });
  }
  const tag = addressTag(ip);
  const db = multiBackendReady() ? await getDb().catch(() => null) : null;
  if (db) {
    try {
      const r = await db.query<{ all: string | number; mine: string | number }>(
        `select count(*) as all, count(*) filter (where outcome = $2) as mine
           from builder_multi_events where type = 'staff_login_failed' and received_at > $1`,
        [new Date(Date.now() - FAIL_WINDOW_MS).toISOString(), tag],
      );
      if (Number(r.rows[0]?.mine ?? 0) >= MAX_FAILS_PER_ADDRESS || Number(r.rows[0]?.all ?? 0) >= MAX_FAILS_ALL) {
        return NextResponse.json(
          { error: "Sign-in is closed for a few minutes after too many wrong keys. Try again in 15 minutes." },
          { status: 429 },
        );
      }
    } catch {
      /* can't count: the per-visitor limit still applies */
    }
  }
  const body = (await req.json().catch(() => null)) as { key?: unknown } | null;
  if (!staffKeyMatches(typeof body?.key === "string" ? body.key : "")) {
    console.error(`staff sign-in: wrong key (address ${tag})`);
    if (db) {
      await db
        .query(
          `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ($1, 'staff_login_failed', null, $2, $3)`,
          [`staff-fail:${Date.now()}:${randomBytes(6).toString("hex")}`, new Date().toISOString(), tag],
        )
        .catch(() => {});
    }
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
  if (!staffConfigured()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(STAFF_COOKIE);
  return res;
}
