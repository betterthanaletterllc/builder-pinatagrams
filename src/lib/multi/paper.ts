import { createHmac, timingSafeEqual } from "node:crypto";
import { paperSecret, paperUrl } from "./config";
import type { PaperUnit } from "./types";

/**
 * Paper Next, for carts paid through Stripe: the builder is one of its
 * channels (`builder-multi`), like Shopify is another. A paid cart is sent
 * as ONE order with a unit per piñata; Paper schedules, prints and labels
 * each unit, and tells the builder when one ships.
 *
 * The shape is the contract in docs/overnight/HANDOFF.md ("Builder → Paper
 * Next, paid multi-recipient carts"). Paper refuses unknown fields, so only
 * documented ones are sent; and it refuses the same Idempotency-Key with a
 * different body, so the body for a cart is built from saved values only and
 * is the same on every try.
 *
 * Built against a fake (tests/helpers/multi.ts): the receiving side was
 * being written at the same time and has never been called from here.
 */

export type PaperIntakeBody = {
  channel: "builder-multi";
  reference: string;
  placedAt: string;
  buyer: { name: string; email: string };
  payment: { provider: "stripe"; paymentIntentId: string; paidCents: number; currency: "usd" };
  discount: { code: string; cents: number } | null;
  units: PaperUnit[];
};

export type PaperIntakeResult =
  | { ok: true; orderId: string; units: { unitRef: string; paperUnitId: string; shipDay: string | null }[] }
  /** refused = Paper read it and said no (a 4xx): trying the same thing
   *  again won't help. Otherwise it may simply be down. */
  | { ok: false; refused: boolean; error: string };

export type PaperUnitStatus = {
  unitRef: string;
  status: string;
  shipDay: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
};

export type PaperPort = {
  intake(body: PaperIntakeBody, idempotencyKey: string): Promise<PaperIntakeResult>;
  /** null = Paper has no such order. Throws when Paper can't be reached. */
  status(reference: string): Promise<PaperUnitStatus[] | null>;
  cancelUnit(
    reference: string,
    unitRef: string,
  ): Promise<{ ok: true } | { ok: false; tooLate: boolean; error: string }>;
};

const TIMEOUT_MS = 15_000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

async function call(method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<Response> {
  const base = paperUrl();
  const secret = paperSecret();
  if (!base || !secret) throw new Error("PAPER_INTAKE_URL / PAPER_INTAKE_SECRET are not set");
  return fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function errorOf(res: Response): Promise<string> {
  const j = (await res.json().catch(() => null)) as { error?: unknown; field?: unknown } | null;
  const field = typeof j?.field === "string" ? ` (${j.field})` : "";
  return `${typeof j?.error === "string" ? j.error : `Paper answered HTTP ${res.status}`}${field}`.slice(0, 400);
}

export const realPaper: PaperPort = {
  async intake(body, key) {
    let res: Response;
    try {
      res = await call("POST", "/api/intake/orders", body, key);
    } catch (e) {
      return { ok: false, refused: false, error: `no answer from Paper: ${errText(e)}` };
    }
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as {
        orderId?: unknown;
        units?: { unitRef?: unknown; paperUnitId?: unknown; shipDay?: unknown }[];
      } | null;
      const units = Array.isArray(j?.units)
        ? j!.units.flatMap((u) =>
            str(u?.unitRef) && str(u?.paperUnitId)
              ? [{ unitRef: str(u.unitRef)!, paperUnitId: str(u.paperUnitId)!, shipDay: str(u.shipDay) }]
              : [],
          )
        : [];
      if (!str(j?.orderId) || units.length === 0) {
        return { ok: false, refused: false, error: "Paper answered, but not with an order" };
      }
      return { ok: true, orderId: str(j!.orderId)!, units };
    }
    return {
      ok: false,
      refused: res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
      error: await errorOf(res),
    };
  },

  async status(reference) {
    const res = await call("GET", `/api/intake/orders/${encodeURIComponent(reference)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await errorOf(res));
    const j = (await res.json().catch(() => null)) as { units?: Record<string, unknown>[] } | Record<string, unknown>[] | null;
    const list = Array.isArray(j) ? j : Array.isArray(j?.units) ? j!.units : [];
    return list.flatMap((u) =>
      str(u?.unitRef)
        ? [
            {
              unitRef: str(u.unitRef)!,
              status: str(u.status) ?? "",
              shipDay: str(u.shipDay),
              carrier: str(u.carrier),
              trackingNumber: str(u.trackingNumber),
              trackingUrl: str(u.trackingUrl),
            },
          ]
        : [],
    );
  },

  async cancelUnit(reference, unitRef) {
    let res: Response;
    try {
      res = await call(
        "POST",
        `/api/intake/orders/${encodeURIComponent(reference)}/units/${encodeURIComponent(unitRef)}/cancel`,
      );
    } catch (e) {
      return { ok: false, tooLate: false, error: `no answer from Paper: ${errText(e)}` };
    }
    if (res.ok) return { ok: true };
    // 409 = already labelled or shipped: Paper won't pull it back.
    return { ok: false, tooLate: res.status === 409, error: await errorOf(res) };
  },
};

let override: PaperPort | null = null;
export function setPaperForTests(p: PaperPort | null): void {
  override = p;
}
export function paper(): PaperPort {
  return override ?? realPaper;
}

/* --- "a unit shipped" notices from Paper -------------------------------------- */

export type PaperShipped = {
  event: "unit.shipped";
  eventId: string;
  reference: string;
  unitRef: string;
  carrier: string;
  trackingNumber: string;
  trackingUrl: string;
  shippedAt: string;
};

/**
 * Check a notice really came from Paper: `X-Paper-Signature: sha256=<hex>`,
 * the HMAC-SHA256 of the RAW body with the channel's notify secret
 * (PAPER_NOTIFY_SECRET — not the intake token). Throws on anything wrong.
 */
export function verifyPaperNotice(rawBody: string, header: string | null, secret: string): PaperShipped {
  if (!secret) throw new Error("notify secret not configured");
  const m = /^sha256=([a-f0-9]{64})$/i.exec((header ?? "").trim());
  if (!m) throw new Error("missing or malformed X-Paper-Signature");
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  if (!timingSafeEqual(Buffer.from(m[1], "hex"), expected)) throw new Error("signature does not match");
  const j = JSON.parse(rawBody) as Record<string, unknown>;
  const need = (k: string) => {
    const v = j?.[k];
    if (typeof v !== "string" || !v) throw new Error(`notice has no ${k}`);
    return v;
  };
  return {
    event: need("event") as "unit.shipped",
    // older senders may omit eventId: the unit and its tracking number say
    // which shipment this is just as well
    eventId: typeof j.eventId === "string" && j.eventId ? j.eventId : `${need("unitRef")}:${String(j.trackingNumber ?? "")}`,
    reference: need("reference"),
    unitRef: need("unitRef"),
    carrier: typeof j.carrier === "string" ? j.carrier : "",
    trackingNumber: typeof j.trackingNumber === "string" ? j.trackingNumber : "",
    trackingUrl: typeof j.trackingUrl === "string" ? j.trackingUrl : "",
    shippedAt: typeof j.shippedAt === "string" ? j.shippedAt : "",
  };
}

export function signPaperNotice(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}
