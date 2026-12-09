import { rateLimit } from "../rate-limit";
import { alertStaff } from "./alert";
import { createHash, randomBytes } from "node:crypto";
import type { DeliveryAddress } from "../flow";
import { taxCodeProduct, taxCodeShipping } from "./config";
import type { Db } from "./db";
import {
  stripe,
  STRIPE_API_VERSION,
  StripeError,
  type StripeTaxBreakdown,
  type StripeTaxCalculation,
  type TaxCalculationInput,
} from "./stripe";
import type { GiftTax, TaxLine } from "./types";

/**
 * Sales tax for ONE piñata going to ONE address, from Stripe Tax.
 *
 * Why one calculation per piñata: Stripe works tax out for a single
 * customer address per calculation (and per Checkout page) — it has no way
 * to say "this line ships to Texas, that one to Ohio". So the cart asks
 * once per delivery address, adds the answers up, and charges the sum as
 * its own "Sales tax" line. Stripe only charges tax in states the business
 * is registered in (Stripe → Tax → Registrations, kept by the staff tool in
 * the portal); everywhere else it answers zero ("not collecting").
 *
 * Every amount is integer cents, tax is added on top (never included).
 */

/** Stripe couldn't be asked, or answered something this code can't trust.
 *  The cart then refuses to take payment: it never charges without tax. */
export class TaxUnavailable extends Error {}

export type TaxAnswer = { ok: true; tax: GiftTax } | { ok: false; invalidAddress: true };

export type TaxRequest = {
  address: DeliveryAddress;
  /** Priced lines: the piñata first, then each add-on. */
  lines: { reference: string; cents: number }[];
  shippingCents: number;
};

function rateString(percent: string | undefined): string | null {
  const n = Number(percent);
  if (!Number.isFinite(n) || n < 0) return null;
  // "8.25" (percent) → "0.0825": Shopify's tax lines take a fraction.
  return String(Number((n / 100).toFixed(6)));
}

/** A line's tax as Shopify tax lines (name, rate, amount) that add up to
 *  exactly `taxCents`. Stripe's per-jurisdiction detail when it adds up;
 *  otherwise one plain "Sales tax" line at the effective rate. */
export function taxLinesFor(
  breakdown: StripeTaxBreakdown[] | null | undefined,
  taxCents: number,
  baseCents: number,
): TaxLine[] {
  if (taxCents <= 0) return [];
  const parts: TaxLine[] = [];
  for (const b of breakdown ?? []) {
    if (!(b.amount > 0)) continue;
    const rate = rateString(b.tax_rate_details?.percentage_decimal);
    if (rate === null) continue;
    const title = [b.jurisdiction?.display_name, b.tax_rate_details?.display_name || "Sales Tax"]
      .filter(Boolean)
      .join(" ")
      .slice(0, 80);
    parts.push({ title, rate, cents: b.amount });
  }
  if (parts.length && parts.reduce((s, p) => s + p.cents, 0) === taxCents) return parts;
  const effective = baseCents > 0 ? Number((taxCents / baseCents).toFixed(6)) : 0;
  return [{ title: "Sales tax", rate: String(effective), cents: taxCents }];
}

/** Turn Stripe's answer into ours, refusing anything that doesn't add up. */
export function giftTaxFromCalculation(calc: StripeTaxCalculation, req: TaxRequest): GiftTax {
  const fail = (why: string): never => {
    throw new TaxUnavailable(`unexpected tax answer from Stripe: ${why}`);
  };
  const int = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (!int(calc.tax_amount_exclusive) || !int(calc.amount_total)) fail("amounts missing");
  if (calc.tax_amount_inclusive) fail("tax came back included in the price");
  const data = calc.line_items?.data;
  if (!Array.isArray(data) || data.length !== req.lines.length) fail("line detail missing");
  const lines = req.lines.map((want) => {
    const got = data!.find((d) => d.reference === want.reference);
    if (!got || got.amount !== want.cents || !int(got.amount_tax)) fail(`line ${want.reference}`);
    return {
      reference: want.reference,
      cents: got!.amount_tax,
      taxLines: taxLinesFor(got!.tax_breakdown, got!.amount_tax, want.cents),
    };
  });
  const ship = calc.shipping_cost;
  if (!ship || ship.amount !== req.shippingCents || !int(ship.amount_tax)) fail("shipping detail missing");
  const shipping = {
    cents: ship!.amount_tax,
    taxLines: taxLinesFor(ship!.tax_breakdown, ship!.amount_tax, req.shippingCents),
  };
  const taxCents = lines.reduce((s, l) => s + l.cents, 0) + shipping.cents;
  const goods = req.lines.reduce((s, l) => s + l.cents, 0) + req.shippingCents;
  if (taxCents !== calc.tax_amount_exclusive) fail("line taxes don't add up to the total tax");
  if (calc.amount_total !== goods + taxCents) fail("total doesn't equal goods plus tax");
  const reasons = (calc.tax_breakdown ?? []).map((b) => b.taxability_reason);
  return {
    calculationId: calc.id ?? null,
    taxCents,
    lines,
    shipping,
    label: taxCents > 0 ? `Sales tax (${req.address.province})` : "",
    notCollecting: taxCents === 0 && reasons.every((r) => r === "not_collecting"),
  };
}

function calculationInput(req: TaxRequest): TaxCalculationInput {
  return {
    address: {
      line1: req.address.address1,
      line2: req.address.address2 || undefined,
      city: req.address.city,
      state: req.address.province,
      postal_code: req.address.zip,
    },
    lines: req.lines.map((l) => ({
      amount: l.cents,
      reference: l.reference,
      tax_code: taxCodeProduct(),
    })),
    shipping: { amount: req.shippingCents, tax_code: taxCodeShipping() },
  };
}

/** Ask Stripe (always). Used at payment time: each piñata gets a
 *  calculation of its own, which Stripe later lets us record exactly once. */
export async function freshGiftTax(req: TaxRequest): Promise<TaxAnswer> {
  const input = calculationInput(req);
  let calc: StripeTaxCalculation;
  try {
    calc = await stripe().taxCalculation(input);
  } catch (e) {
    if (e instanceof StripeError && e.code === "customer_tax_location_invalid") {
      return { ok: false, invalidAddress: true };
    }
    throw new TaxUnavailable(e instanceof Error ? e.message : String(e));
  }
  return { ok: true, tax: giftTaxFromCalculation(calc, req) };
}

const CACHE_MS = 24 * 60 * 60 * 1000;
/**
 * Every tax answer the cart PAGE doesn't already remember costs a paid
 * Stripe call, and the page can be asked by anyone. Three limits, so that
 * one visitor can neither run up the bill nor switch tax off for everyone:
 *
 *   - each visitor gets at most PER_VISITOR new answers an hour (a buyer
 *     re-pricing a full 20-piñata cart several times stays well inside);
 *   - the site as a whole makes at most MULTI_TAX_PREVIEWS_PER_HOUR new
 *     ones an hour (default 3000) — but that ceiling only ever stops a
 *     visitor who has ALREADY used LIGHT_VISITOR of their own this hour. An
 *     ordinary buyer is never turned away because somebody else used it up;
 *   - reaching the ceiling emails the alert address (once an hour).
 *
 * Paying for a cart is held to none of this.
 */
const PER_VISITOR = 120;
const LIGHT_VISITOR = 30;
function previewCap(): number {
  const n = Number((process.env.MULTI_TAX_PREVIEWS_PER_HOUR ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : 3000;
}

function cacheKey(req: TaxRequest): string {
  return createHash("sha256")
    .update(JSON.stringify([STRIPE_API_VERSION, calculationInput(req)]))
    .digest("hex");
}

/**
 * For SHOWING a total on the cart page: yesterday's answer for the same
 * address and amounts is good enough, and saves a paid Stripe call every
 * time the page re-prices. The charge itself never reads this — it asks
 * afresh, and refuses to go on if the total it then gets differs from the
 * one the buyer was shown.
 */
export async function quotedGiftTax(
  db: Db,
  req: TaxRequest,
  nowMs = Date.now(),
  opts: { visitor?: string } = {},
): Promise<TaxAnswer> {
  const key = cacheKey(req);
  try {
    const hit = await db.query<{ result: TaxAnswer; created_at: Date | string }>(
      "select result, created_at from builder_multi_tax_cache where key = $1",
      [key],
    );
    const row = hit.rows[0];
    if (row && nowMs - new Date(row.created_at).getTime() < CACHE_MS) return row.result;
  } catch (e) {
    console.error(`multi: tax cache read failed: ${e instanceof Error ? e.message : e}`);
  }
  // A new answer is needed. (No visitor = an internal caller: held to the
  // site-wide ceiling only.)
  const v = opts.visitor;
  if (v && !rateLimit(`multi-taxnew:${v}`, PER_VISITOR, 60 * 60_000)) {
    throw new TaxUnavailable("this visitor has asked for a lot of tax look-ups this hour");
  }
  const light = v ? rateLimit(`multi-taxlight:${v}`, LIGHT_VISITOR, 60 * 60_000) : false;
  let recent = 0;
  try {
    const r = await db.query<{ n: string | number }>(
      `select count(*) as n from builder_multi_tax_cache where created_at > $1 and key not like 'art:%'`,
      [new Date(nowMs - 60 * 60_000).toISOString()],
    );
    recent = Number(r.rows[0]?.n ?? 0);
  } catch {
    /* can't count: let this one through */
  }
  if (recent >= previewCap()) {
    const hour = new Date(nowMs).toISOString().slice(0, 13);
    await alertStaff(`ma-taxcap-${hour}`, "Group orders: the hourly limit on sales-tax look-ups was reached", [
      `The cart page asked Stripe for ${recent} new sales-tax answers in the last hour, the most allowed (MULTI_TAX_PREVIEWS_PER_HOUR).`,
      "Buyers who have only just started still get their tax worked out; visitors who have asked for many are told to try again later.",
      "If this is real traffic, raise the limit. If not, someone may be running up the Stripe Tax bill.",
    ]);
    if (!light) {
      console.error(`multi: tax preview ceiling reached (${recent} in the last hour) — a heavy visitor was refused`);
      throw new TaxUnavailable("too many tax look-ups this hour");
    }
  }
  const answer = await freshGiftTax(req);
  try {
    await db.query(
      `insert into builder_multi_tax_cache (key, result, created_at) values ($1, $2::jsonb, $3)
       on conflict (key) do update set result = excluded.result, created_at = excluded.created_at`,
      [key, JSON.stringify(answer), new Date(nowMs).toISOString()],
    );
  } catch (e) {
    console.error(`multi: tax cache write failed: ${e instanceof Error ? e.message : e}`);
  }
  return answer;
}

/**
 * Paying asks Stripe Tax afresh (one paid call per piñata). Only after the
 * total matched the cart page's, but still held to the page's limits, so
 * repeated Pay presses can't run up the bill: at most PER_VISITOR fresh
 * answers a visitor an hour (shared with the page's), and past the
 * site-wide ceiling only a light visitor goes on. Each fresh answer is
 * counted in the same table (rows "chk:…", removed by the sweep with the
 * other answers). Throws TaxUnavailable when refused.
 */
export async function freshTaxAllowed(db: Db, visitor: string | null, n: number, nowMs = Date.now()): Promise<void> {
  for (let i = 0; visitor && i < n; i++) {
    if (!rateLimit(`multi-taxnew:${visitor}`, PER_VISITOR, 60 * 60_000)) {
      throw new TaxUnavailable("this visitor has asked for a lot of tax look-ups this hour");
    }
  }
  const light = visitor ? rateLimit(`multi-taxlight:${visitor}`, LIGHT_VISITOR, 60 * 60_000) : false;
  let recent = 0;
  try {
    const r = await db.query<{ n: string | number }>(
      `select count(*) as n from builder_multi_tax_cache where created_at > $1 and key not like 'art:%'`,
      [new Date(nowMs - 60 * 60_000).toISOString()],
    );
    recent = Number(r.rows[0]?.n ?? 0);
  } catch {
    /* can't count: let this one through */
  }
  if (recent >= previewCap() && !light) {
    console.error(`multi: tax ceiling reached (${recent} in the last hour) — a heavy visitor's payment was refused`);
    throw new TaxUnavailable("too many tax look-ups this hour");
  }
  try {
    const at = new Date(nowMs).toISOString();
    for (let i = 0; i < n; i++) {
      await db.query(`insert into builder_multi_tax_cache (key, result, created_at) values ($1, '{}'::jsonb, $2)`, [
        `chk:${randomBytes(12).toString("hex")}`,
        at,
      ]);
    }
  } catch (e) {
    console.error(`multi: couldn't count a checkout's tax look-ups: ${e instanceof Error ? e.message : e}`);
  }
}

/** Drop remembered answers (the charge found one of them out of date). */
export async function forgetQuotedTax(db: Db, reqs: TaxRequest[]): Promise<void> {
  try {
    for (const req of reqs) {
      await db.query("delete from builder_multi_tax_cache where key = $1", [cacheKey(req)]);
    }
  } catch (e) {
    console.error(`multi: tax cache clear failed: ${e instanceof Error ? e.message : e}`);
  }
}
