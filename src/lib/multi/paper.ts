import { createHmac, timingSafeEqual } from "node:crypto";
import { paperSecret, paperUrl } from "./config";
import type { PaperUnit } from "./types";

/**
 * Paper Next, for carts paid through Stripe: the builder is one of its
 * channels (`builder-multi`), like Shopify is another. A paid cart is sent
 * as ONE order with a unit per piñata; Paper schedules, prints and labels
 * each unit, and tells the builder when one ships.
 *
 * The contract is docs/overnight/intake-orders.md, written by the Paper
 * side once its half was built; lib/multi/paper-contract is that document
 * as code. Paper refuses unknown fields, so only documented ones are sent;
 * and it refuses the same Idempotency-Key with a different body, so the
 * body for a cart is built from saved values only and is the same on every
 * try.
 *
 * Still never CALLED from here: built and tested against a stand-in
 * (tests/helpers/multi.ts) that applies the contract's rules.
 */

export type PaperIntakeBody = {
  channel: "builder-multi";
  reference: string;
  placedAt: string;
  buyer: { name: string; email: string; phone?: string; marketingOptIn?: boolean | null };
  payment: { provider: "stripe"; paymentIntentId: string; paidCents: number; currency: "usd" };
  discount: { code: string; cents: number } | null;
  units: PaperUnit[];
};

export type PaperIntakeResult =
  | {
      ok: true;
      orderId: string;
      /** carrierChanged: Paper moved this FedEx piñata to USPS Priority (a
       *  PO box or military address it caught), once its own switch is on. */
      units: {
        unitRef: string;
        paperUnitId: string;
        shipDay: string | null;
        carrierChanged?: { reason: string; reasonText: string; service: string };
      }[];
    }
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

/** What Paper takes right now (GET /api/intake/catalog) — only the parts
 *  the builder acts on. */
export type PaperCatalog = {
  /** Every body Paper knows, each under its one name ("PINK UNICORN"). */
  bodies: string[];
  /** false: Paper has a number of its own for a FedEx label, so a FedEx
   *  piñata may come without a phone. */
  fedexNeedsRecipientPhone: boolean;
  /** What a FedEx label without a recipient phone carries: "settings" (the
   *  company's FedEx label phone) or "shipstation" (none set). null = not said. */
  fedexLabelPhone: "settings" | "shipstation" | null;
  /** How long Paper says the answer may be kept (at most 300 s). */
  cacheSeconds: number;
};

/** The dry run (POST /api/intake/orders?dryRun=1): every check of the real
 *  call that needs nothing fetched or stored. */
export type PaperDryRun =
  | { ok: true }
  /** refused = Paper read it and said no; otherwise it couldn't be asked. */
  | { ok: false; refused: boolean; status: number | null; field: string | null; error: string };

export type PaperPort = {
  intake(body: PaperIntakeBody, idempotencyKey: string): Promise<PaperIntakeResult>;
  /** Throws when Paper can't be reached or answers in a shape this code
   *  doesn't know. */
  catalog(): Promise<PaperCatalog>;
  dryRun(body: PaperIntakeBody): Promise<PaperDryRun>;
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
/** An id or a tracking number: text, or a number written as text. */
const idOf = (v: unknown) =>
  typeof v === "string" && v ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null;

/** Taking an order: Paper copies every design file while it answers and
 *  allows itself 25 seconds for that, so the builder waits a little longer. */
const INTAKE_TIMEOUT_MS = 30_000;

async function call(method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<Response> {
  const base = paperUrl();
  const secret = paperSecret();
  if (!base || !secret) throw new Error("PAPER_INTAKE_URL / PAPER_INTAKE_SECRET are not set");
  // The token never travels in the clear, and never to an address Paper
  // redirects to: https only (plain http only to this machine, for tests).
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base)) {
    throw new Error("PAPER_INTAKE_URL must start with https://");
  }
  return fetch(`${base}${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${secret}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(path === "/api/intake/orders" ? INTAKE_TIMEOUT_MS : TIMEOUT_MS),
  });
}

async function errorOf(res: Response): Promise<string> {
  const j = (await res.json().catch(() => null)) as { error?: unknown; field?: unknown } | null;
  const field = typeof j?.field === "string" ? ` (${j.field})` : "";
  const e = j?.error;
  const said =
    typeof e === "string" && e
      ? e
      : e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string"
        ? (e as { message: string }).message
        : e && typeof e === "object"
          ? JSON.stringify(e)
          : "";
  return `${said ? `${said} — ` : ""}Paper answered HTTP ${res.status}${field}`.replace(/^(.*) — Paper answered HTTP \d+/, "$1").slice(0, 400);
}

/** Paper's `carrierChanged` on a unit: { fromCarrier, toCarrier, service,
 *  reason, reasonText } — read only when it moved the piñata to USPS. */
function changedToUsps(v: unknown): { reason: string; reasonText: string; service: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const to = String(o.toCarrier ?? o.carrier ?? "").toLowerCase();
  if (to !== "usps") return null;
  return {
    reason: typeof o.reason === "string" ? o.reason.slice(0, 40) : "",
    reasonText: typeof o.reasonText === "string" ? o.reasonText.slice(0, 300) : "",
    service: typeof o.service === "string" ? o.service.slice(0, 80) : "",
  };
}

const isRefusal = (status: number) => status >= 400 && status < 500 && ![401, 403, 404, 408, 425, 429].includes(status);

export const realPaper: PaperPort = {
  async catalog() {
    const res = await call("GET", "/api/intake/catalog");
    if (!res.ok) throw new Error(await errorOf(res));
    const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const bodies = Array.isArray(j?.bodies) ? j!.bodies.filter((b): b is string => typeof b === "string" && !!b.trim()) : null;
    const phone = j?.fedexNeedsRecipientPhone;
    // A catalog this code can't read is "couldn't ask", never "Paper takes nothing".
    if (!bodies || bodies.length === 0 || typeof phone !== "boolean") {
      throw new Error("Paper's catalog wasn't in a shape this code knows");
    }
    const secs = typeof j?.cacheSeconds === "number" && Number.isFinite(j.cacheSeconds) ? j.cacheSeconds : 300;
    const lp = j?.fedexPhoneWithoutRecipientPhone;
    return {
      bodies,
      fedexNeedsRecipientPhone: phone,
      fedexLabelPhone: lp === "settings" || lp === "shipstation" ? lp : null,
      cacheSeconds: Math.max(0, Math.min(300, secs)),
    };
  },

  async dryRun(body) {
    let res: Response;
    try {
      res = await call("POST", "/api/intake/orders?dryRun=1", body);
    } catch (e) {
      return { ok: false, refused: false, status: null, field: null, error: `no answer from Paper: ${errText(e)}` };
    }
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as { ok?: unknown } | null;
      if (j?.ok === true) return { ok: true };
      return { ok: false, refused: false, status: res.status, field: null, error: "Paper's dry run answered OK, but not with ok: true" };
    }
    const copy = res.clone();
    const j = (await copy.json().catch(() => null)) as { field?: unknown } | null;
    return {
      ok: false,
      refused: isRefusal(res.status),
      status: res.status,
      field: typeof j?.field === "string" ? j.field : null,
      error: await errorOf(res),
    };
  },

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
        units?: { unitRef?: unknown; paperUnitId?: unknown; shipDay?: unknown; carrierChanged?: unknown }[];
      } | null;
      const units = Array.isArray(j?.units)
        ? j!.units.flatMap((u) =>
            str(u?.unitRef) && idOf(u?.paperUnitId)
              ? [
                  {
                    unitRef: str(u.unitRef)!,
                    paperUnitId: idOf(u.paperUnitId)!,
                    shipDay: str(u.shipDay),
                    ...(changedToUsps(u.carrierChanged) ? { carrierChanged: changedToUsps(u.carrierChanged)! } : {}),
                  },
                ]
              : [],
          )
        : [];
      if (!idOf(j?.orderId) || units.length === 0) {
        return { ok: false, refused: false, error: "Paper answered OK, but not with an order this code can read" };
      }
      return { ok: true, orderId: idOf(j!.orderId)!, units };
    }
    return {
      ok: false,
      // Refused = Paper READ the order and said no. A wrong token (401/403),
      // a wrong address (404) or "slow down" (408/425/429) is a set-up or
      // traffic problem: the same order will go through once it is fixed.
      refused: isRefusal(res.status),
      error: await errorOf(res),
    };
  },

  async status(reference) {
    const res = await call("GET", `/api/intake/orders/${encodeURIComponent(reference)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await errorOf(res));
    const j = (await res.json().catch(() => null)) as { units?: Record<string, unknown>[] } | Record<string, unknown>[] | null;
    const list = Array.isArray(j) ? j : Array.isArray(j?.units) ? j!.units : null;
    // An answer in a shape this code doesn't know is "couldn't ask", never
    // "nothing has shipped".
    if (!list) throw new Error("Paper's status answer wasn't a list of units");
    return list.flatMap((u) =>
      str(u?.unitRef)
        ? [
            {
              unitRef: str(u.unitRef)!,
              status: str(u.status) ?? "",
              shipDay: str(u.shipDay),
              carrier: str(u.carrier),
              trackingNumber: idOf(u.trackingNumber),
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

/** A signed message from Paper. Only "unit.shipped" means anything here;
 *  any other event is acknowledged and ignored (never refused — Paper
 *  would keep re-sending it). */
export type PaperNotice = {
  event: string;
  eventId: string;
  reference: string;
  unitRef: string;
  carrier: string;
  trackingNumber: string;
  trackingUrl: string;
  shippedAt: string;
  /** unit.carrier_changed only: why Paper moved it — "po_box", "military",
   *  or another code — and Paper's one sentence about it. */
  reason?: string;
  reasonText?: string;
  /** unit.carrier_changed: the service it ships by now ("USPS Priority
   *  Mail", "USPS First Class Mail", "FedEx 2Day"). */
  service?: string;
  /** The eventId exactly as sent ("" = none; `eventId` then has a
   *  stand-in made from the unit and tracking number, for shipped notices). */
  rawEventId?: string;
  /** unit.charge_requested (paper-next docs/channel-charges.md): the kind of
   *  change ("shipping_upgrade"; unknown = "other") and Paper's words for
   *  the buyer (≤200). `reason` is staff's words, not for the buyer. */
  kind?: string;
  description?: string;
  /** unit.refund_requested (round 2, contract C) */
  amountCents?: number | null;
  includesShipping?: boolean | null;
  requestedBy?: string;
};
/** @deprecated the old name */
export type PaperShipped = PaperNotice;

/**
 * Check a notice really came from Paper: `X-Paper-Signature: sha256=<hex>`,
 * the HMAC-SHA256 of the RAW body with the channel's notify secret
 * (PAPER_NOTIFY_SECRET — not the intake token). Throws on a bad signature
 * or a body that isn't JSON; a well-signed message of any shape is returned
 * for the handler to act on or ignore.
 */
export function verifyPaperNotice(rawBody: string, header: string | null, secret: string): PaperNotice {
  if (!secret) throw new Error("notify secret not configured");
  const m = /^sha256=([a-f0-9]{64})$/i.exec((header ?? "").trim());
  if (!m) throw new Error("missing or malformed X-Paper-Signature");
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  if (!timingSafeEqual(Buffer.from(m[1], "hex"), expected)) throw new Error("signature does not match");
  const parsed = JSON.parse(rawBody) as unknown;
  const j = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const text = (k: string) => idOf(j[k]) ?? "";
  return {
    event: text("event"),
    // a sender that omits eventId: the unit and its tracking number say
    // which shipment this is just as well
    eventId: text("eventId") || `${text("unitRef")}:${text("trackingNumber")}`,
    reference: text("reference"),
    unitRef: text("unitRef"),
    // unit.carrier_changed names the new carrier `toCarrier` ("carrier" is
    // accepted for it); unit.shipped names the carrier it went by `carrier`
    carrier: text("toCarrier") || text("carrier"),
    trackingNumber: text("trackingNumber"),
    trackingUrl: text("trackingUrl"),
    shippedAt: text("shippedAt"),
    reason: text("reason"),
    reasonText: text("reasonText"),
    service: text("service"),
    amountCents: Number.isInteger(j.amountCents) ? (j.amountCents as number) : null,
    includesShipping: typeof j.includesShipping === "boolean" ? j.includesShipping : null,
    requestedBy: text("requestedBy"),
    rawEventId: text("eventId"),
    kind: text("kind"),
    description: text("description"),
  };
}

export function signPaperNotice(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}
