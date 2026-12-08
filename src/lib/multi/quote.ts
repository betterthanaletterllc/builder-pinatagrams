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
import { TaxUnavailable, type TaxAnswer, type TaxRequest } from "./tax";
import type { CartQuote, GiftInput, GiftQuote, GiftTax, PriceRow } from "./types";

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

/** A gift that passed every check, with its price worked out (no tax yet). */
export type PricedGift = {
  id: string;
  line: CleanLine;
  carrier: Carrier;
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
  // The form's own checks (5-digit ZIP, a real state, no PO box by FedEx),
  // here too: a pasted list never went through the form.
  const addr = validateAddress(line.address, carrier, ctx.uspsOffered);
  for (const message of Object.values(addr)) {
    if (message) problems.push({ code: "address_invalid", message });
  }
  if (problems.length) return { ok: false, id, carrier, problems };

  const unitCents = lineUnitCents(line, price);
  const addonCents = line.addons.reduce((s, a) => s + a.priceCents, 0);
  const rate = shipRateCents(carrier, ctx, price);
  const guarantee = line.guaranteed ? (ctx.guaranteeCents ?? 0) : 0;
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
    { label: carrier === "usps" ? "USPS First Class" : "FedEx delivery", cents: rate },
    ...(guarantee > 0 ? [{ label: "Guaranteed delivery date", cents: guarantee }] : []),
  ];
  return {
    ok: true,
    gift: {
      id,
      line,
      carrier,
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

/** What Stripe Tax is asked about one gift. */
export function taxRequest(g: PricedGift): TaxRequest {
  return {
    address: g.line.address,
    lines: [
      { reference: "pinata", cents: g.unitCents },
      ...g.line.addons.map((a) => ({ reference: `addon:${a.id}`, cents: a.priceCents })),
    ],
    shippingCents: g.shippingCents,
  };
}

export type QuoteResult = {
  quote: CartQuote;
  /** Same order as the input; null where the gift has problems. */
  priced: (PricedGift | null)[];
  taxes: (GiftTax | null)[];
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

/**
 * The whole cart, priced. `taxFor` is how tax is asked (cached for the cart
 * page, fresh for the charge); pass null to price without tax. Throws
 * TaxUnavailable when Stripe can't be asked — the caller says so and takes
 * no payment.
 */
export async function quoteCart(
  gifts: GiftInput[],
  world: World,
  taxFor: ((req: TaxRequest) => Promise<TaxAnswer>) | null,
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
  // Tax only once every gift is buyable: no paid Stripe calls for a cart
  // that can't be bought yet.
  const answers: (TaxAnswer | null)[] =
    taxFor && allOk
      ? await mapLimit(priced as PricedGift[], 4, (g) => taxFor(taxRequest(g)))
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
        taxCents: null,
        taxLabel: "",
        totalCents: null,
      };
    }
    const g = r.gift;
    const a = answers[i];
    const base = {
      id: g.id,
      title: g.line.title,
      carrier: g.carrier,
      arrives: g.arrives,
      rows: g.rows,
      merchCents: g.merchCents,
      shippingCents: g.shippingCents,
    };
    if (a && !a.ok) {
      return {
        ...base,
        problems: [
          {
            code: "address_tax",
            message: "We couldn't place this address for sales tax — check the street, city, state and ZIP code.",
          },
        ],
        taxCents: null,
        taxLabel: "",
        totalCents: null,
      };
    }
    return {
      ...base,
      problems: [],
      taxCents: a ? a.tax.taxCents : null,
      taxLabel: a ? a.tax.label : "",
      totalCents: a ? g.merchCents + g.shippingCents + a.tax.taxCents : null,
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
      taxCents: ready ? sum((q) => q.taxCents ?? 0) : null,
      totalCents: ready ? sum((q) => q.totalCents ?? 0) : null,
      ready,
    },
    priced,
    taxes,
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
