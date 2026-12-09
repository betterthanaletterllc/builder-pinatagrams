import { hubDiscountToken } from "./config";
import { formatCents, HUB_URL, type HubDiscount } from "../hub";
import { HUB_TIMEOUT_MS } from "../order-core";
import type { Db } from "./db";
import type { CodeLine } from "./types";

/**
 * Discount codes on a several-recipient cart.
 *
 * The codes are the store's own Shopify codes. On the one-recipient
 * checkout Shopify applies them itself; a cart paid through Stripe never
 * reaches Shopify, so the builder asks the hub what a code is worth
 * (GET /api/public/discount — the same answer the journey's own code box
 * previews with) and takes that off before tax and payment. Nothing is
 * copied into Stripe: no coupon, no promotion code — Stripe is simply
 * charged the lower total.
 *
 * Shopify's own counters never see these uses, so the builder keeps its
 * own ledger (builder_multi_redemptions: code, cart, buyer email, amount,
 * time).
 *
 * FAIL CLOSED. A Shopify code can carry restrictions (a usage cap, once
 * per customer, dates, only certain customers, only certain products). On
 * the one-person checkout Shopify enforces them; here nobody would, unless
 * the hub says what they are. So on a group order a code is honoured only
 * if the hub's answer STATES every one of them (GROUP_FIELDS below; null
 * where there is none), and is refused with a plain sentence if any is
 * missing or is a rule this code can't enforce. As of this writing the hub
 * states none of them, so every code is refused on group orders until it
 * does. docs/overnight/REPORT.md (3.4) says exactly what the hub must send.
 *
 * The rules, the same ones the cart preview on the journey applies
 * (lib/hub discountAmountCents), over the WHOLE cart:
 *   - a code needs the cart's piñatas (before delivery) to reach its minimum;
 *   - an order code takes a percentage or a fixed amount off the piñatas;
 *   - a shipping code makes delivery free — every piñata's — except, when
 *     the code only covers delivery under a cap, a piñata whose own delivery
 *     reaches it;
 *   - at most one order code and one shipping code; the first of each wins.
 */

const CODE_RE = /^[A-Z0-9 _#-]{2,64}$/;

/** Codes as typed → at most two, cleaned exactly like checkout cleans them. */
export function cleanCodes(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [];
  return [
    ...new Set(
      list
        .map((c) => (typeof c === "string" ? c.slice(0, 64).trim().toUpperCase() : ""))
        .filter((c) => CODE_RE.test(c)),
    ),
  ].slice(0, 2);
}

/**
 * What the hub must state for a code to be used on a group order — every
 * key present, `null` where there is no such restriction:
 *   usageLimit          total uses allowed, or null
 *   timesUsed           uses so far at Shopify (required with a usageLimit)
 *   oncePerCustomer     true / false
 *   customerHasUsed     with oncePerCustomer true: has the email the
 *                       builder sent (`&email=`) used it at Shopify?
 *   startsAt, endsAt    ISO times, or null
 *   customerEligibility "all" (anything else is refused here)
 *   appliesTo           "all" (anything else is refused here)
 */
export const GROUP_FIELDS = [
  "usageLimit", "oncePerCustomer", "startsAt", "endsAt", "customerEligibility", "appliesTo",
] as const;

/** Things this code reads off the hub's answer. */
const KNOWN = new Set([
  "code", "kind", "type", "value", "minSubtotalCents", "freeShipping", "maxShippingCents",
  "usageLimit", "timesUsed", "oncePerCustomer", "customerHasUsed", "startsAt", "endsAt",
  "customerEligibility", "appliesTo",
]);
/** A field that smells like a rule about WHO or WHAT a code is for. If the
 *  hub ever sends one this code doesn't know, the code is refused. */
const RESTRICTION = /customer|eligib|product|collection|segment|applies|usage|limit|once|combin|^start|^end|expir|entitle|prerequisite|minimum|quantity/i;

export const REFUSE_UNKNOWN = "This code can't be used on a group order — use it when sending to one person.";

export type CodeLimits = {
  usageLimit: number | null;
  /** Uses so far at Shopify, as the hub reports them. */
  timesUsed: number;
  oncePerCustomer: boolean;
};

type Parsed =
  | { ok: true; rule: HubDiscount; limits: CodeLimits; customerHasUsed: boolean | null }
  | { ok: false; note: string }
  | null;

function parse(code: string, d: unknown, nowMs: number): Parsed {
  if (!d || typeof d !== "object") return null;
  const o = d as Record<string, unknown>;
  const kind = o.kind === "shipping" ? "shipping" : o.kind === "order" ? "order" : null;
  if (!kind) return { ok: false, note: REFUSE_UNKNOWN };
  // Fail closed: every restriction must be STATED (see GROUP_FIELDS).
  if (GROUP_FIELDS.some((k) => !(k in o))) return { ok: false, note: REFUSE_UNKNOWN };
  if (o.customerEligibility !== "all" || o.appliesTo !== "all") return { ok: false, note: REFUSE_UNKNOWN };
  for (const [k, v] of Object.entries(o)) {
    if (KNOWN.has(k) || v === null || v === undefined || v === false) continue;
    if (RESTRICTION.test(k)) return { ok: false, note: REFUSE_UNKNOWN };
  }
  const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const time = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
  if (o.startsAt != null && (time(o.startsAt) === null || time(o.startsAt)! > nowMs)) {
    return { ok: false, note: "That code isn't active yet." };
  }
  if (o.endsAt != null && (time(o.endsAt) === null || time(o.endsAt)! <= nowMs)) {
    return { ok: false, note: "That code has expired." };
  }
  if (o.usageLimit !== null && int(o.usageLimit) === null) return { ok: false, note: REFUSE_UNKNOWN };
  if (o.usageLimit !== null && int(o.timesUsed) === null) return { ok: false, note: REFUSE_UNKNOWN };
  if (typeof o.oncePerCustomer !== "boolean") return { ok: false, note: REFUSE_UNKNOWN };
  if (o.startsAt !== null && time(o.startsAt) === null) return { ok: false, note: REFUSE_UNKNOWN };
  if (o.endsAt !== null && time(o.endsAt) === null) return { ok: false, note: REFUSE_UNKNOWN };
  if (o.minSubtotalCents != null && int(o.minSubtotalCents) === null) return { ok: false, note: REFUSE_UNKNOWN };
  if (o.maxShippingCents != null && int(o.maxShippingCents) === null) return { ok: false, note: REFUSE_UNKNOWN };
  const min = int(o.minSubtotalCents) ?? 0;
  const cap = int(o.maxShippingCents);
  const base = {
    code,
    kind,
    minSubtotalCents: min,
    ...(o.freeShipping === true ? { freeShipping: true } : {}),
    ...(cap !== null && cap > 0 ? { maxShippingCents: cap } : {}),
  } as const;
  const extra = {
    limits: {
      usageLimit: int(o.usageLimit),
      timesUsed: int(o.timesUsed) ?? 0,
      oncePerCustomer: o.oncePerCustomer === true,
    },
    customerHasUsed: typeof o.customerHasUsed === "boolean" ? o.customerHasUsed : null,
  };
  if (kind === "shipping") return { ok: true, rule: { ...base, type: "fixed", value: 0 }, ...extra };
  const type = o.type === "percent" ? "percent" : o.type === "fixed" ? "fixed" : null;
  const value = int(o.value);
  // A rule the hub sends malformed is no rule: never guess a discount.
  if (!type || value === null || value <= 0 || (type === "percent" && value > 100)) {
    return { ok: false, note: REFUSE_UNKNOWN };
  }
  return { ok: true, rule: { ...base, type, value }, ...extra };
}

export type Described = {
  rules: HubDiscount[];
  /** Codes the hub doesn't know (or that are switched off). */
  unknown: string[];
  /** Codes the hub couldn't be asked about just now. */
  unchecked: string[];
  /** Codes that exist but can't be used here, and why. */
  refused: { code: string; note: string }[];
  /** The limits of each usable code, for the hold taken at Pay. */
  limits: Record<string, CodeLimits>;
};

/**
 * Ask the hub what each code is, and check it against the builder's own
 * ledger of uses. Never throws: a code that can't be checked gives NO
 * discount (fail toward the full price), and says so. `email` is the
 * buyer's, when known (the once-per-customer check needs it).
 */
export async function describeCodes(
  codes: string[],
  opts: { db?: Db; email?: string; nowMs?: number; exceptCartId?: string | null } = {},
): Promise<Described> {
  const out: Described = { rules: [], unknown: [], unchecked: [], refused: [], limits: {} };
  const nowMs = opts.nowMs ?? Date.now();
  // Only a plain address goes to the hub (letters, digits and . _ % + -
  // before the @): anything else can't be looked up, so a once-per-customer
  // code is refused for it (the hub answers "can't tell" the same way).
  const typed = (opts.email ?? "").trim().toLowerCase();
  const email = typed && PLAIN_EMAIL_RE.test(typed) ? typed : "";
  const unlookable = !!typed && !email;
  await Promise.all(
    codes.map(async (code) => {
      try {
        // The buyer's email goes to the hub (our own system) only at Pay, once
        // the total matches, so it can say whether this buyer used a
        // once-per-customer code at Shopify — in a POST body, never in an
        // address (addresses land in request logs). The token lets the hub
        // add each code's limits (GROUP_FIELDS); it is this server's alone.
        const token = hubDiscountToken();
        const r = await fetch(`${HUB_URL}/api/public/discount`, {
          method: "POST",
          cache: "no-store",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ code, ...(email ? { email } : {}) }),
          signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const found = parse(code, ((await r.json()) as { discount?: unknown } | null)?.discount, nowMs);
        if (!found) return void out.unknown.push(code);
        if (!found.ok) return void out.refused.push({ code, note: found.note });
        const { limits } = found;
        if (limits.oncePerCustomer && unlookable) return void out.refused.push({ code, note: REFUSE_UNKNOWN });
        if (limits.oncePerCustomer && email && found.customerHasUsed === null) {
          // the hub didn't answer for this buyer: can't know, so no
          return void out.refused.push({ code, note: REFUSE_UNKNOWN });
        }
        if (limits.usageLimit !== null || limits.oncePerCustomer) {
          // The ledger decides; without it, a limited code can't be honoured.
          if (!opts.db) return void out.refused.push({ code, note: REFUSE_UNKNOWN });
          const taken = await usesOf(opts.db, code, email, nowMs, opts.exceptCartId);
          if (limits.usageLimit !== null && limits.timesUsed + taken.all >= limits.usageLimit) {
            return void out.refused.push({ code, note: "That code has been used up." });
          }
          // Only checkable with an email (at Pay). The same sentence whatever
          // the reason, so it says nothing about where the code was used.
          if (limits.oncePerCustomer && email && (found.customerHasUsed === true || taken.mine > 0)) {
            return void out.refused.push({ code, note: "That code can't be used on this order." });
          }
        }
        out.rules.push(found.rule);
        out.limits[code] = limits;
      } catch (e) {
        console.error(`multi: discount describe failed for a code: ${e instanceof Error ? e.message : e}`);
        out.unchecked.push(code);
      }
    }),
  );
  // keep the order the buyer typed them in
  out.rules.sort((a, b) => codes.indexOf(a.code) - codes.indexOf(b.code));
  return out;
}

/** What may go to the hub as an email: the hub looks up only these. */
export const PLAIN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

/** A payment page lives 60 minutes; a use it holds counts for 70. */
export const HOLD_MS = 70 * 60_000;

/**
 * Uses of a code in the builder's own ledger: paid ones, plus ones held by
 * payment pages still open. `mine` = this email's, paid or held (an unpaid
 * page of the same buyer counts: two pages can't each take a
 * once-per-customer code). `exceptCartId` = the cart this checkout REPLACES
 * (the buyer came back from Stripe and changed something): its hold is the
 * buyer's own and is about to be released, so it doesn't count.
 */
export async function usesOf(
  db: Pick<Db, "query">,
  code: string,
  email: string,
  nowMs = Date.now(),
  exceptCartId: string | null = null,
): Promise<{ all: number; mine: number }> {
  const r = await db.query<{ n: string | number; mine: string | number }>(
    `select count(*) filter (where status = 'used' or at > $3) as n,
            count(*) filter (where buyer_email = $2 and (status = 'used' or at > $3)) as mine
       from builder_multi_redemptions
      where code = $1 and ($4::text is null or cart_id <> $4 or status = 'used')`,
    [code, email, new Date(nowMs - HOLD_MS).toISOString(), exceptCartId],
  );
  return { all: Number(r.rows[0]?.n ?? 0), mine: Number(r.rows[0]?.mine ?? 0) };
}

/** Split `total` across `weights` in whole cents, proportionally, the
 *  leftover cents going to the largest shares first. Never more than a
 *  share's own weight. Sums to exactly `total` (when total ≤ Σ weights). */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const t = Math.min(total, sum);
  const exact = weights.map((w) => (t * w) / sum);
  const out = exact.map((x, i) => Math.min(Math.floor(x), weights[i]));
  let left = t - out.reduce((s, x) => s + x, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length * 2; k++) {
    const { i } = order[k % order.length];
    if (out[i] < weights[i]) {
      out[i]++;
      left--;
    }
  }
  return out;
}

export type GiftAmounts = {
  /** Each priced line of the gift (the piñata, then each add-on), cents. */
  lines: number[];
  shippingCents: number;
};

export type GiftDiscount = { lines: number[]; shippingCents: number; totalCents: number };

/**
 * What the codes take off each gift. Pure, whole cents. `codes` gets one
 * line per code sent, in the order sent: its saving, or why it has none.
 */
export function applyCodes(
  gifts: GiftAmounts[],
  described: Described,
  sent: string[],
): { perGift: GiftDiscount[]; codes: CodeLine[]; totalCents: number } {
  const merch = gifts.map((g) => g.lines.reduce((s, c) => s + c, 0));
  const M = merch.reduce((s, c) => s + c, 0);
  const lines = new Map<string, CodeLine>();
  let merchOff = 0;
  /** Which piñatas' delivery is free (each piñata is its own shipment, so
   *  a "delivery under $X" limit is compared with ITS delivery — as
   *  Shopify compares it with the one rate of a one-address order). */
  const freeShip = gifts.map(() => false);
  const covers = (d: HubDiscount, g: GiftAmounts) => d.maxShippingCents == null || g.shippingCents < d.maxShippingCents;
  /** Make delivery free where this code covers it; returns what that saved. */
  const free = (d: HubDiscount): number => {
    let saved = 0;
    gifts.forEach((g, i) => {
      if (!freeShip[i] && g.shippingCents > 0 && covers(d, g)) {
        freeShip[i] = true;
        saved += g.shippingCents;
      }
    });
    return saved;
  };
  let order = false;
  let shipping = false;

  for (const d of described.rules) {
    const taken = d.kind === "order" ? order : shipping;
    if (taken) {
      lines.set(d.code, { code: d.code, cents: 0, note: "Only one code of each kind can be used at a time." });
      continue;
    }
    if (M < d.minSubtotalCents) {
      lines.set(d.code, { code: d.code, cents: 0, note: `Needs ${formatCents(d.minSubtotalCents)} of piñatas.` });
      continue;
    }
    if (d.kind === "shipping") {
      if (freeShip.every((f, i) => f || gifts[i].shippingCents === 0)) {
        lines.set(d.code, { code: d.code, cents: 0, note: "Delivery is already free on this order." });
        continue;
      }
      const saved = free(d);
      if (saved === 0) {
        lines.set(d.code, {
          code: d.code,
          cents: 0,
          note: `Only covers delivery under ${formatCents(d.maxShippingCents!)}.`,
        });
        continue;
      }
      shipping = true;
      lines.set(d.code, { code: d.code, cents: saved, note: "" });
      continue;
    }
    order = true;
    const off = Math.min(d.type === "percent" ? Math.round((M * d.value) / 100) : d.value, M);
    merchOff += off;
    // a paired code: the piñatas off AND free delivery — which then counts
    // as the cart's delivery code too
    const ship = d.freeShipping ? free(d) : 0;
    if (ship > 0) shipping = true;
    lines.set(d.code, { code: d.code, cents: off + ship, note: "" });
  }
  for (const c of described.unknown) lines.set(c, { code: c, cents: 0, note: "That code isn't valid." });
  for (const r of described.refused) lines.set(r.code, { code: r.code, cents: 0, note: r.note });
  for (const c of described.unchecked) {
    lines.set(c, { code: c, cents: 0, note: "We couldn't check that code just now — it hasn't been applied." });
  }

  const perMerch = allocate(merchOff, merch);
  const perGift = gifts.map((g, i) => {
    const l = allocate(perMerch[i], g.lines);
    const ship = freeShip[i] ? g.shippingCents : 0;
    return { lines: l, shippingCents: ship, totalCents: perMerch[i] + ship };
  });
  return {
    perGift,
    codes: sent.flatMap((c) => (lines.has(c) ? [lines.get(c)!] : [])),
    totalCents: perGift.reduce((s, g) => s + g.totalCents, 0),
  };
}
