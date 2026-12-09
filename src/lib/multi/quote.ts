import { formatWindow, formatYmd, type Carrier } from "../delivery";
import type { CartLine } from "../flow";
import { catalogUrl, type HubCatalog, type HubPrice } from "../hub";
import {
  HUB_PRICE_URL,
  hubGet,
  lineUnitCents,
  orderContext,
  shipRateCents,
  storefrontPrice,
  validateLine,
  type CleanLine,
  type OrderContext,
} from "../order-core";
import { validateAddress } from "../../v2/lib/address";
import { MULTI_MAX_GIFTS } from "./config";
import { PRIORITY_LABEL, priorityNotice } from "./carrier-label";
import { fedexCannotDeliver } from "./paper-contract";
import { applyCodes, type Described, type GiftDiscount } from "./discount";
import { TaxUnavailable, type TaxAnswer, type TaxRequest } from "./tax";
import type { CartQuote, CodeLine, GiftInput, GiftQuote, GiftTax, PriceRow } from "./types";

/**
 * Price a several-recipient cart: every gift checked and priced by the SAME
 * rules as the single-recipient checkout (lib/order-core), each with its own
 * carrier, date and address, plus sales tax per delivery address.
 *
 * The browser sends a selection, never a price. This is the only place a
 * several-recipient price comes from: the cart page shows it, and the
 * payment charges it.
 */

/** The live catalog and price a quote is made from. */
export type World = { ctx: OrderContext; price: HubPrice; catalog: HubCatalog };

export type WorldFailure = { error: string; status: number };

/** Read the hub exactly like checkout does: no cache, a hard deadline, the
 *  profile of the storefront the buyer is on. */
export async function loadWorld(
  reqHost: string,
  previewVariant: string | null,
): Promise<World | WorldFailure> {
  const [catalog, hubPrice] = await Promise.all([
    hubGet<HubCatalog>(catalogUrl({ host: reqHost, previewVariant }), "catalog", "multi"),
    hubGet<HubPrice>(HUB_PRICE_URL, "price", "multi"),
  ]);
  if (!catalog || !Array.isArray(catalog.bodyStyles)) {
    return { error: "The catalog is unavailable right now — try again shortly.", status: 503 };
  }
  const ctx = orderContext(catalog);
  const price = storefrontPrice(hubPrice, ctx.variant);
  if (!price) return { error: "Pricing is unavailable right now — try again shortly.", status: 503 };
  return { ctx, price, catalog };
}

/**
 * The owner's rule (2026-12-08): FedEx can't deliver to a PO box or a
 * military address, so such a piñata is NOT refused — it ships by USPS
 * Priority Mail instead, at the price the buyer chose (the owner's to
 * revisit), and the buyer is told why, beside that recipient, before paying.
 */
export { PRIORITY_LABEL, priorityNotice };

/** A gift that passed every check, with its price worked out (no tax yet). */
export type PricedGift = {
  id: string;
  line: CleanLine;
  /** How it actually travels ("usps" for a switched FedEx piñata). */
  carrier: Carrier;
  /** Switched from FedEx to USPS Priority (a PO box or military address). */
  priority: boolean;
  /** What the buyer is told about it ("" = nothing). */
  notice: string;
  unitCents: number;
  merchCents: number;
  shipRateCents: number;
  guaranteeCents: number;
  shippingCents: number;
  rows: PriceRow[];
  arrives: string;
};

function asLine(g: GiftInput): CartLine {
  return {
    id: g.id,
    styleId: g.styleId,
    styleName: g.styleName ?? "",
    boxImageUrl: null,
    logoZone: null,
    graphic: g.graphic,
    message: g.message,
    filling: g.filling,
    addons: g.addons,
    deliveryDate: g.deliveryDate,
    guaranteed: g.guaranteed,
    address: g.address,
    qty: 1, // a gift is one piñata; two for one person are two gifts
  };
}

/** Check and price one gift. */
export function priceGift(
  g: GiftInput,
  index: number,
  world: World,
): { ok: true; gift: PricedGift } | { ok: false; id: string; carrier: Carrier; problems: { code: string; message: string }[] } {
  const { ctx, price } = world;
  const id = typeof g?.id === "string" && g.id.trim() ? g.id.trim().slice(0, 64) : `gift-${index + 1}`;
  const carrier: Carrier = g?.carrier === "usps" ? "usps" : "fedex";
  const problems: { code: string; message: string }[] = [];
  if (carrier === "usps" && !ctx.uspsOffered) {
    problems.push({ code: "carrier_unavailable", message: "USPS isn't offered on this store — choose FedEx." });
  }
  const checked = validateLine(asLine({ ...g, id }), index, ctx, carrier, { bareMessages: true });
  if (!checked.ok) {
    problems.push(...checked.problems.map(({ code, message }) => ({ code, message })));
    return { ok: false, id, carrier, problems };
  }
  const line = checked.line;
  // FedEx to a PO box or military address: goes by USPS Priority instead.
  const a = line.address;
  const noFedex = carrier === "fedex" ? fedexCannotDeliver({ ...a, state: a.province }) : null;
  const priority = noFedex !== null;
  const travels: Carrier = priority ? "usps" : carrier;
  // The form's own checks (5-digit ZIP, a real state), here too: a pasted
  // list never went through the form. (Checked for how it really travels,
  // so a PO box by Priority is fine.)
  const addr = validateAddress(line.address, travels, ctx.uspsOffered, { military: true });
  for (const message of Object.values(addr)) {
    if (message) problems.push({ code: "address_invalid", message });
  }
  // What the workshop could not put a label on (docs/overnight/
  // intake-orders.md) — said here, before anyone pays.
  if (a.address1.length > 100 || a.address2.length > 100) {
    problems.push({ code: "address_invalid", message: "That address line is too long for a shipping label — shorten it to 100 characters." });
  }
  if (travels === "usps" && /chonky/i.test(`${line.styleId} ${line.styleName}`)) {
    problems.push({
      code: "carrier_unavailable",
      message: priority
        ? "The Chonky piñata can only go by FedEx, and FedEx can't deliver to a PO box or military address — use a street address."
        : "The Chonky piñata can't go by USPS — choose FedEx.",
    });
  }
  if (problems.length) return { ok: false, id, carrier, problems };

  const unitCents = lineUnitCents(line, price);
  const addonCents = line.addons.reduce((s, a) => s + a.priceCents, 0);
  // The price is the one the buyer chose (FedEx), even when it goes by Priority.
  const rate = shipRateCents(carrier, ctx, price);
  // Priority has no guaranteed date, so a guarantee can't be sold with it.
  const guarantee = line.guaranteed && !priority ? (ctx.guaranteeCents ?? 0) : 0;
  const cents = [unitCents, addonCents, rate, guarantee, ...line.addons.map((a) => a.priceCents)];
  if (!cents.every((c) => Number.isInteger(c) && c >= 0)) {
    // A hub number that isn't whole cents must never become a charge.
    return {
      ok: false,
      id,
      carrier,
      problems: [{ code: "price_unavailable", message: "This piñata can't be priced right now — try again shortly." }],
    };
  }
  const rows: PriceRow[] = [
    { label: `${line.styleName} piñata`, cents: unitCents },
    ...line.addons.map((a) => ({ label: a.label, cents: a.priceCents })),
    { label: priority ? PRIORITY_LABEL : carrier === "usps" ? "USPS First Class" : "FedEx delivery", cents: rate },
    ...(guarantee > 0 ? [{ label: "Guaranteed delivery date", cents: guarantee }] : []),
  ];
  return {
    ok: true,
    gift: {
      id,
      line,
      carrier: travels,
      priority,
      notice: noFedex ? priorityNotice(noFedex) : "",
      unitCents,
      merchCents: unitCents + addonCents,
      shipRateCents: rate,
      guaranteeCents: guarantee,
      shippingCents: rate + guarantee,
      rows,
      arrives: line.window ? formatWindow(line.window) : formatYmd(line.deliveryDate),
    },
  };
}

/** What Stripe Tax is asked about one gift — AFTER its discount: tax is
 *  worked out on what the buyer actually pays for each line. */
export function taxRequest(g: PricedGift, off?: GiftDiscount): TaxRequest {
  const cents = lineCents(g);
  return {
    address: g.line.address,
    lines: [
      { reference: "pinata", cents: cents[0] - (off?.lines[0] ?? 0) },
      ...g.line.addons.map((a, i) => ({
        reference: `addon:${a.id}`,
        cents: cents[i + 1] - (off?.lines[i + 1] ?? 0),
      })),
    ],
    shippingCents: g.shippingCents - (off?.shippingCents ?? 0),
  };
}

/** A gift's priced lines: the piñata, then each add-on. */
export function lineCents(g: PricedGift): number[] {
  return [g.unitCents, ...g.line.addons.map((a) => a.priceCents)];
}

export type QuoteResult = {
  quote: CartQuote;
  /** Same order as the input; null where the gift has problems. */
  priced: (PricedGift | null)[];
  taxes: (GiftTax | null)[];
  /** What the codes take off each gift (zeros when none apply). */
  discounts: GiftDiscount[];
};

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
    }),
  );
  return out;
}

const NO_CODES: Described = { rules: [], unknown: [], unchecked: [], refused: [], limits: {} };

/**
 * The whole cart, priced. `taxFor` is how tax is asked (cached for the cart
 * page, fresh for the charge); pass null to price without tax. `codes` are
 * the discount codes as the hub described them just now. Throws
 * TaxUnavailable when Stripe can't be asked — the caller says so and takes
 * no payment.
 */
export async function quoteCart(
  gifts: GiftInput[],
  world: World,
  taxFor: ((req: TaxRequest) => Promise<TaxAnswer>) | null,
  codes: { sent: string[]; described: Described } = { sent: [], described: NO_CODES },
): Promise<QuoteResult> {
  const seen = new Set<string>();
  const checked = gifts.map((g, i) => {
    const r = priceGift(g, i, world);
    const id = r.ok ? r.gift.id : r.id;
    if (seen.has(id)) {
      return { ok: false as const, id: `${id}#${i + 1}`, carrier: "fedex" as Carrier, problems: [{ code: "duplicate", message: "This piñata is in the cart twice — remove one and add it again." }] };
    }
    seen.add(id);
    return r;
  });
  const priced = checked.map((r) => (r.ok ? r.gift : null));
  const allOk = priced.every(Boolean);

  // Codes act on the whole cart, so they wait until every gift is buyable.
  const none: GiftDiscount = { lines: [], shippingCents: 0, totalCents: 0 };
  const applied = allOk
    ? applyCodes(
        (priced as PricedGift[]).map((g) => ({ lines: lineCents(g), shippingCents: g.shippingCents })),
        codes.described,
        codes.sent,
      )
    : { perGift: priced.map(() => none), codes: [] as CodeLine[], totalCents: 0 };
  const off = applied.perGift;
  // A code can lower a piñata's price; it can't make one free here (Stripe
  // takes no $0 lines, and a free piñata is a staff decision, not a code's).
  const free = (i: number) => {
    const g = priced[i]!;
    return g.merchCents + g.shippingCents - off[i].totalCents <= 0;
  };
  const anyFree = allOk && priced.some((_, i) => free(i));

  // Tax only once every gift is buyable: no paid Stripe calls for a cart
  // that can't be bought yet.
  const answers: (TaxAnswer | null)[] =
    taxFor && allOk && !anyFree
      ? await mapLimit(priced as PricedGift[], 4, (g, i) => taxFor(taxRequest(g, off[i])))
      : priced.map(() => null);

  const quotes: GiftQuote[] = checked.map((r, i) => {
    if (!r.ok) {
      return {
        id: r.id,
        problems: r.problems,
        title: "",
        carrier: r.carrier,
        arrives: "",
        rows: [],
        merchCents: 0,
        shippingCents: 0,
        discountCents: 0,
        taxCents: null,
        taxLabel: "",
        totalCents: null,
        notice: "",
      };
    }
    const g = r.gift;
    const a = answers[i];
    const base = {
      id: g.id,
      title: g.line.title,
      carrier: g.carrier,
      notice: g.notice,
      arrives: g.arrives,
      rows: g.rows,
      merchCents: g.merchCents,
      shippingCents: g.shippingCents,
      discountCents: off[i].totalCents,
    };
    const stop = (code: string, message: string) => ({
      ...base,
      problems: [{ code, message }],
      taxCents: null,
      taxLabel: "",
      totalCents: null,
    });
    if (anyFree && free(i)) {
      return stop("discount_too_large", "A code can't cover the whole price of a piñata here — remove the code to continue.");
    }
    if (a && !a.ok) {
      return stop("address_tax", "We couldn't place this address for sales tax — check the street, city, state and ZIP code.");
    }
    return {
      ...base,
      problems: [],
      taxCents: a ? a.tax.taxCents : null,
      taxLabel: a ? a.tax.label : "",
      totalCents: a ? g.merchCents + g.shippingCents - off[i].totalCents + a.tax.taxCents : null,
    };
  });
  const taxes = answers.map((a) => (a && a.ok ? a.tax : null));
  const ready = quotes.length > 0 && quotes.every((q) => q.problems.length === 0 && q.totalCents !== null);
  const sum = (f: (q: GiftQuote) => number) => quotes.reduce((s, q) => s + f(q), 0);
  return {
    quote: {
      gifts: quotes,
      merchCents: sum((q) => q.merchCents),
      shippingCents: sum((q) => q.shippingCents),
      discountCents: sum((q) => q.discountCents),
      codes: applied.codes,
      taxCents: ready ? sum((q) => q.taxCents ?? 0) : null,
      totalCents: ready ? sum((q) => q.totalCents ?? 0) : null,
      ready,
    },
    priced,
    taxes,
    discounts: off,
  };
}

/** Is this a cart the routes should even look at? */
export function giftsProblem(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return "Add a piñata first.";
  if (raw.length > MULTI_MAX_GIFTS) {
    return `One order takes up to ${MULTI_MAX_GIFTS} piñatas — for more, use the corporate order form.`;
  }
  return null;
}

export { TaxUnavailable };
