import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { staffKey } from "./config";

/**
 * Who may open the staff pages (/staff/multi) and press refund or retry.
 *
 * The builder has no accounts, so this is one shared key, MULTI_STAFF_KEY:
 * type it once, and the browser holds a signed, HTTP-only cookie for twelve
 * hours. No key set = the staff pages and their actions are closed to
 * everyone. Every action also asks for the person's name, which goes on the
 * log next to what they did.
 */

export const STAFF_COOKIE = "pg_staff";
export const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest();

export function staffConfigured(): boolean {
  return staffKey().length >= 12;
}

/** Is this the staff key? Constant-time, whatever the lengths. */
export function staffKeyMatches(given: string): boolean {
  if (!staffConfigured() || !given) return false;
  return timingSafeEqual(sha(given), sha(staffKey()));
}

const sign = (exp: number) =>
  createHmac("sha256", staffKey()).update(`staff-session.${exp}`).digest("hex");

/** A new session value for the cookie. */
export function newStaffSession(nowMs = Date.now()): string {
  const exp = nowMs + STAFF_SESSION_MS;
  return `${exp}.${sign(exp)}`;
}

export function staffSessionValid(value: string | undefined | null, nowMs = Date.now()): boolean {
  if (!staffConfigured() || !value) return false;
  const [expRaw, mac] = value.split(".");
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < nowMs || !/^[a-f0-9]{64}$/.test(mac ?? "")) return false;
  return timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(sign(exp), "hex"));
}

/** The cookie value in a request's Cookie header. */
export function staffCookieFrom(req: Request): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === STAFF_COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/**
 * Gate for a staff ACTION: signed in, and the request comes from our own
 * page (the cookie is SameSite=Strict; the Origin check is the second lock
 * against another site posting on a signed-in person's behalf).
 */
export function staffActionAllowed(req: Request): boolean {
  if (!staffSessionValid(staffCookieFrom(req))) return false;
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (!origin || !host) return false;
  try {
    const o = new URL(origin);
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    return o.host === host && (o.protocol === "https:" || local);
  } catch {
    return false;
  }
}
