import {
  HUB_URL,
  offeredStyles,
  resolveBuilderPricing,
  resolveHubGraphics,
  type BuilderPricing,
  type HubAddon,
  type HubBodyStyle,
  type HubCatalog,
  type HubFilling,
  type HubGraphicEntry,
  type HubPrice,
} from "./hub";
import {
  normalizeHost,
  priceForVariant,
  resolveVariantProfile,
  variantUnresolved,
  type VariantProfile,
} from "./variant";
import {
  CLASSIC_GRAPHIC,
  fillingAllowsAddon,
  resolveFillings,
  type CartLine,
  type DeliveryAddress,
} from "./flow";
import {
  deliveryIssueAtCheckout,
  formatWindow,
  formatYmd,
  resolveDeliveryConfig,
  uspsWindow,
  type Carrier,
  type DeliveryConfig,
} from "./delivery";
import { isOfferedDesign } from "./library-data";

/**
 * The order rules every checkout shares: is this piñata sellable, what does
 * it cost, and what does Paper read off its Shopify line.
 *
 * Two callers:
 *   - /api/checkout — one recipient, a Shopify draft order, paid on Shopify;
 *   - lib/multi — several recipients, paid on Stripe, one Shopify order each.
 * Both validate, price and label a piñata through the functions below, so a
 * piñata on a several-recipient cart costs what it costs alone and reaches
 * Paper with the same line properties. This file was cut out of the
 * checkout route word for word (tests/checkout-golden.test.ts pins what the
 * route sends to Shopify, before and after). Server-only by use: nothing
 * here touches the browser, the database or Shopify.
 */

export const MAX_QTY = 25; // B2C sanity bound; bulk goes through quote/corporate
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Hub reads are edge-cached GETs: anything slower is a hub problem, and the
// customer hears "try again shortly" instead of watching a spinner.
export const HUB_TIMEOUT_MS = 3_000;

/**
 * The generic "Custom Built Piñatagram" product: one variant per body style,
 * SKU CUSTOM-{BODY}. Paper derives the body style from that SKU exactly like
 * legacy orders (spaces not hyphens — its parser splits on the LAST hyphen),
 * Shopify reporting sees a real product, and the invoice shows its image.
 * A style whose variant doesn't resolve refuses checkout loudly — a custom
 * line item without a SKU would strand the order for Paper.
 */
export const CUSTOM_PRODUCT_GID = "gid://shopify/Product/7741496623202";
/**
 * The body's custom-order SKU. The hub's catalog states it
 * (bodyStyles[].sku, pinned by a hub test to the store's real CUSTOM-
 * variants — the owner's decision of 2026-12-08: one catalog, the rule lives
 * only in the hub). A style whose SKU doesn't match a store variant is
 * refused loudly by checkout, exactly as before.
 */
export function customSkuFor(styleId: string, style?: { sku?: unknown } | null): string {
  const fromHub = typeof style?.sku === "string" ? style.sku.trim() : "";
  if (/^CUSTOM-[A-Za-z0-9]/.test(fromHub) && fromHub.length <= 64) return fromHub;
  return legacyCustomSku(styleId);
}

/**
 * DELETE once the live hub sends bodyStyles[].sku (hub branch d876f0e,
 * deployed): the builder's old hand-written spelling, used only while the
 * hub's catalog has no `sku` for a style.
 */
const LEGACY_SKU_SUFFIX: Record<string, string> = {
  "white-uni": "WHITE UNICORN",
  "pink-uni": "PINK UNICORN",
};
function legacyCustomSku(styleId: string): string {
  return `CUSTOM-${LEGACY_SKU_SUFFIX[styleId] ?? styleId.toUpperCase().replace(/-/g, " ")}`;
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** GET a hub public endpoint on the money path: no cache layer at all and a
 *  hard deadline. no-store skips the builder's fetch cache, and a unique
 *  query param skips the hub's edge cache (s-maxage up to 5 minutes), so a
 *  price the hub has just published is the price charged. Display pages keep
 *  the cached URLs. null on ANY failure — the caller turns that into a
 *  friendly 503. `who` names the caller in the function log. */
export async function hubGet<T>(url: string, what: string, who = "checkout"): Promise<T | null> {
  try {
    const fresh = `${url}${url.includes("?") ? "&" : "?"}fresh=${Date.now()}`;
    const res = await fetch(fresh, {
      cache: "no-store",
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`${who}: hub ${what} returned HTTP ${res.status}`);
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    console.error(`${who}: hub ${what} failed: ${errText(e)}`);
    return null;
  }
}

/** The one price request every builder checkout makes (retail, one piñata,
 *  FedEx rate). The storefront's all-in price is laid over it afterwards. */
export const HUB_PRICE_URL = `${HUB_URL}/api/public/price?qty=1&fill=filled&bodyType=standard&graphicType=custom&mode=individual&carrier=standard`;

const ART_RE = /^https:\/\/cdn\.shopify\.com\//;
// The builder's OWN Blob store, exact host — a tampered client can't point
// _frontGraphic at some other Vercel customer's blob, and Paper allowlists
// this same hostname (full equality) before snapshotting art at ingest.
const BLOB_RE =
  /^https:\/\/yrfds6n4iwscziqm\.public\.blob\.vercel-storage\.com\//;
const DESIGN_RE = /^[A-Z0-9]{2,24}$/;
// Lowercase hex sha256 of the uploaded print bytes, computed by the editor
// at save time. Required for blob-hosted art: Paper re-hashes the blob it
// downloads and refuses a mismatch, so the bytes staged in the transient
// store can't change between save and snapshot.
const SHA256_RE = /^[a-f0-9]{64}$/;

export type LineError = { lineId: string; code: string; message: string };
export type AttributeInput = { key: string; value: string };

export function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max).trim() : "";
}

/** The card prints at most 9 lines: 8 of message (v2/lib/message.ts
 *  MESSAGE_MAX_LINES; the builder refuses a 9th) + the "From:" line.
 *  Backstop for anything that skips the builder: extra lines join the last
 *  one with spaces, so no words are lost. */
const MESSAGE_MAX_LINES = 9;
export function capLines(s: string): string {
  const lines = s.split("\n");
  if (lines.length <= MESSAGE_MAX_LINES) return s;
  return [
    ...lines.slice(0, MESSAGE_MAX_LINES - 1),
    lines.slice(MESSAGE_MAX_LINES - 1).map((l) => l.trim()).filter(Boolean).join(" "),
  ].join("\n");
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "a", "a and b", "a, b and c". */
function listWords(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// Required address parts, in customer words.
const ADDRESS_PARTS: [keyof DeliveryAddress, string][] = [
  ["name", "the recipient's name"],
  ["address1", "the street address"],
  ["city", "the city"],
  ["province", "the state"],
  ["zip", "the ZIP code"],
];

/** The line's cleaned address, or which required parts are missing. */
export function cleanAddress(
  a: unknown,
): { address: DeliveryAddress } | { missing: string[] } {
  const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
  const out: DeliveryAddress = {
    name: str(o.name, 80),
    address1: str(o.address1, 120),
    address2: str(o.address2, 120),
    city: str(o.city, 60),
    province: str(o.province, 40),
    zip: str(o.zip, 16),
    phone: str(o.phone, 24),
  };
  const missing = ADDRESS_PARTS.filter(([k]) => !out[k]).map(([, label]) => label);
  return missing.length ? { missing } : { address: out };
}

/** How the customer knows this piñata: the design title its cart row shows,
 *  plus the body style so two of the same design stay distinct. Hub-graphic
 *  titles are INTERNAL, so those read "Your graphic" — never the hub name. */
function pinataName(l: CartLine | undefined, styleName: string): string {
  const g = l?.graphic;
  const title =
    g?.type === "custom"
      ? "Your design"
      : g?.type === "hub"
        ? "Your graphic"
        : (g?.type === "shopify" && str(g.title, 60)) || "Your piñata";
  return styleName ? `${title} (${styleName})` : title;
}

// Visit ids → order-level attribute keys, each with its length cap. Values
// are opaque ids: printable ASCII, no spaces. Anything malformed or
// oversized is DROPPED, never truncated — a clipped id joins nothing.
const ANALYTICS_FIELDS = [
  ["phDistinctId", "_phDistinctId", 200],
  ["phSessionId", "_phSessionId", 100],
  ["gaClientId", "_gaClientId", 100],
  ["fbp", "_fbp", 200],
  ["fbc", "_fbc", 500],
] as const;
const ANALYTICS_VALUE_RE = /^[\x21-\x7e]+$/;

export function analyticsAttributes(raw: unknown): AttributeInput[] {
  if (!raw || typeof raw !== "object") return [];
  const o = raw as Record<string, unknown>;
  const out: AttributeInput[] = [];
  for (const [field, key, max] of ANALYTICS_FIELDS) {
    const v = typeof o[field] === "string" ? (o[field] as string).trim() : "";
    if (v && v.length <= max && ANALYTICS_VALUE_RE.test(v)) out.push({ key, value: v });
  }
  return out;
}

/** A piñata that passed every check, priced parts included. */
export type CleanLine = {
  // The client's cart-line id (lineErrors key) + the customer's name for
  // this piñata (problem messages).
  lineId: string;
  name: string;
  title: string;
  qty: number;
  styleId: string;
  styleName: string;
  design: string;
  frontGraphic: string;
  frontGraphicSha256: string;
  designJson: string;
  filling: string;
  fillingCents: number;
  // Customer-visible "Graphic" attribute on the invoice — hub-graphic
  // titles are internal, so their lines show a generic label.
  graphicAttr: string;
  // Version-B graphic tier upcharge (0 = the Classic branded default).
  tierCents: number;
  addons: HubAddon[];
  deliveryDate: string;
  // USPS only: the promised arrival window ("start..end" + display label).
  window: { start: string; end: string } | null;
  // Paid guaranteed delivery date (profiles with a guarantee price, FedEx
  // only) — charged on the shipping line, flagged on the piñata line.
  guaranteed: boolean;
  message: string;
  address: DeliveryAddress;
};

type GraphicProblem = { ok: false; code: string; message: string };
type GraphicPick = {
  ok: true;
  design: string;
  frontGraphic: string;
  frontGraphicSha256: string;
  designJson: string;
  title: string;
  graphicAttr: string;
  tierCents: number;
};

/** Everything a checkout reads off the live catalog, resolved once. */
export type OrderContext = {
  catalog: HubCatalog;
  styleById: Map<string, HubBodyStyle>;
  deliveryCfg: DeliveryConfig;
  // Graphic-tier upcharges + USPS rate — hub-controlled, re-read at order
  // time exactly like fillings/add-ons. The client's display math ran the
  // same resolver; the numbers here are authoritative.
  pricing: BuilderPricing;
  // The storefront's variant profile: flat variants price every graphic the
  // same; carriers gate USPS. Same resolver as the pages — display = invoice.
  variant: VariantProfile;
  tiered: boolean;
  uspsOffered: boolean;
  // The paid guaranteed date: only where the profile prices it, only FedEx.
  guaranteeCents: number | null;
  // Add-ons re-resolve from the live catalog: the client sends ids only,
  // labels + prices come from the hub at order time.
  addonById: Map<string, HubAddon>;
  // Fillings too: label → record (price delta + allowed-add-ons rule).
  fillingByLabel: Map<string, HubFilling>;
  // Hub-uploaded graphics, by design code. Art + sha are AUTHORITATIVE from
  // this catalog — the client's copy is display-only, so a tampered cart
  // can't point the printer at foreign art or dodge the fingerprint.
  hubGraphicByDesign: Map<string, HubGraphicEntry>;
};

export function orderContext(catalog: HubCatalog): OrderContext {
  // A style the builder does not offer (lib/hub styleOffered) is not in its
  // catalog here either: a line naming one is refused like a style that is
  // gone, whatever the hub lists and whatever the cart claims.
  const styleById = new Map(offeredStyles(catalog.bodyStyles).map((s) => [s.id, s]));
  const deliveryCfg = resolveDeliveryConfig(catalog.delivery);
  const pricing = resolveBuilderPricing(catalog.pricing);
  const variant = resolveVariantProfile(catalog.variant);
  return {
    catalog,
    styleById,
    deliveryCfg,
    pricing,
    variant,
    tiered: variant.pricing === "tiered",
    uspsOffered: variant.carriers.includes("usps"),
    guaranteeCents: variant.guaranteeCents,
    addonById: new Map((catalog.addons ?? []).map((a) => [a.id, a])),
    fillingByLabel: new Map(resolveFillings(catalog.fillings).map((f) => [f.label, f])),
    hubGraphicByDesign: new Map(
      resolveHubGraphics(catalog.hubGraphics).map((g) => [g.design, g]),
    ),
  };
}

// The line's graphic, re-validated and priced — or why it can't be sold.
function resolveGraphic(
  l: CartLine,
  style: HubBodyStyle | undefined,
  ctx: OrderContext,
): GraphicPick | GraphicProblem {
  const { variant, tiered, pricing, hubGraphicByDesign } = ctx;
  const g = l?.graphic;
  const styleName = style?.name ?? "";
  if (g?.type === "shopify") {
    // Storefront rule, enforced where the money is: a folders-only store
    // sells its hub folders — no Shopify library, no Classic.
    if (variant.library === "none")
      return {
        ok: false,
        code: "graphic_unavailable",
        message: "that graphic isn't offered on this store — edit the piñata and pick another.",
      };
    const design = str(g.design, 24).toUpperCase();
    const art = str(g.art, 500);
    if (!DESIGN_RE.test(design) || !ART_RE.test(art))
      return {
        ok: false,
        code: "graphic_invalid",
        message: "we couldn't read its graphic — edit the piñata and pick the graphic again.",
      };
    // A store listing the library leaves out (lib/library-data: the Chonky
    // Donkey's NO FRONT GRAPHIC placeholder, the client one-offs) is not a
    // design sold here — also from a cart saved while it was still a tile.
    if (!isOfferedDesign(design))
      return {
        ok: false,
        code: "graphic_unavailable",
        message: "that graphic is no longer available — edit the piñata and pick another.",
      };
    const title = `${str(g.title, 120) || design} — ${styleName}`;
    return {
      ok: true,
      design,
      frontGraphic: art,
      frontGraphicSha256: "",
      designJson: "",
      title,
      graphicAttr: title,
      // Tier by design code: the Classic branded default rides free, any
      // other library pick carries the upcharge. Flat variants price every
      // graphic the same. (A tampered cart claiming the Classic code with
      // someone else's art dodges at most the ~$2 library tier — same
      // exposure class as spoofing the line title.)
      tierCents: !tiered
        ? 0
        : design === CLASSIC_GRAPHIC.design
          ? 0
          : pricing.graphicLibraryUpchargeCents,
    };
  }
  if (g?.type === "hub") {
    // Hub-uploaded graphic (admin /catalog): re-resolve EVERYTHING by
    // design code from the live catalog fetched above.
    const design = str(g.design, 24).toUpperCase();
    const hub = hubGraphicByDesign.get(design);
    if (!hub)
      return {
        ok: false,
        code: "graphic_unavailable",
        message: "that graphic is no longer available — edit the piñata and pick another.",
      };
    if (style && hub.bodyStyles !== "all" && !hub.bodyStyles.includes(style.id)) {
      // Hub titles are INTERNAL: the customer hears "that graphic"; the
      // title goes to the log for ops.
      console.error(
        `checkout: hub graphic ${design} ("${hub.title}") isn't offered on body ${style.id}`,
      );
      return {
        ok: false,
        code: "graphic_style_mismatch",
        message: `that graphic isn't offered on the ${style.name} body — swap the body style or the graphic.`,
      };
    }
    // The hub validated these at upload; a malformed row here is hub-side
    // corruption — refuse loudly rather than strand an unprintable order.
    if (!BLOB_RE.test(hub.art) || !SHA256_RE.test(hub.artSha256)) {
      console.error(
        `checkout: hub graphic ${design} has malformed art/sha in the catalog`,
      );
      return {
        ok: false,
        code: "graphic_unavailable",
        message: "that graphic can't be sold right now — pick another.",
      };
    }
    return {
      ok: true,
      design,
      frontGraphic: hub.art,
      frontGraphicSha256: hub.artSha256,
      designJson: "",
      // Hub titles are INTERNAL — the invoice shows a generic line; Paper
      // and support identify the design via _design (the H-code) + hub UI.
      title: `Piñatagram — ${styleName}`,
      graphicAttr: "Your selected graphic",
      // Prices exactly like a Shopify library pick.
      tierCents: tiered ? pricing.graphicLibraryUpchargeCents : 0,
    };
  }
  if (g?.type === "custom") {
    // Storefront rule, enforced where the money is: a no-custom variant
    // refuses custom lines even from a tampered or stale cart.
    if (!variant.allowCustom)
      return {
        ok: false,
        code: "custom_not_offered",
        message: "custom designs aren't offered on this store — pick a graphic instead.",
      };
    // The flattened print file the editor uploaded to Blob; Paper prints
    // from this URL. No placeholder path: an order with unprintable art
    // is refused HERE, not discovered at print time.
    const art = str(g.art, 500);
    if (!BLOB_RE.test(art))
      return {
        ok: false,
        code: "design_not_saved",
        message: `the design hasn't finished saving — give it a few seconds and try again (or edit the piñata, open Edit graphic, and press "Use this design" to re-save).`,
      };
    // Blob art without its save-time hash can't be integrity-checked by
    // Paper, so it can't be sold. Only carts saved before the hash
    // existed hit this; a re-save re-uploads and stamps it.
    const sha = str(g.artSha256, 64).toLowerCase();
    if (!SHA256_RE.test(sha))
      return {
        ok: false,
        code: "design_needs_resave",
        // "Use this design" is the only action that re-exports + re-hashes;
        // "Looks good" merely navigates. Point at the button that heals.
        message: `this design was saved before a recent update — edit the piñata, open Edit graphic, press "Use this design", then try again.`,
      };
    const sidecar = str(g.designUrl, 500);
    return {
      ok: true,
      design: "custom",
      frontGraphic: art,
      frontGraphicSha256: sha,
      designJson: BLOB_RE.test(sidecar) ? sidecar : "",
      title: `Custom Piñatagram — ${styleName}`,
      graphicAttr: "Your custom design",
      tierCents: tiered ? pricing.graphicCustomUpchargeCents : 0,
    };
  }
  return { ok: false, code: "graphic_missing", message: "pick or design a graphic." };
}

/**
 * One cart line, checked against the live catalog for the carrier its order
 * travels by. Either the clean line, or EVERY problem it has (the customer
 * fixes the whole cart in one pass instead of one refusal per attempt).
 * `index` is the line's position in the request, for a line without an id.
 */
export function validateLine(
  l: CartLine,
  index: number,
  ctx: OrderContext,
  carrier: Carrier,
  opts?: { bareMessages?: boolean },
): { ok: true; line: CleanLine } | { ok: false; problems: LineError[] } {
  const lineId =
    typeof l?.id === "string" && l.id.trim() ? l.id.trim().slice(0, 64) : `line-${index + 1}`;
  const style = typeof l?.styleId === "string" ? ctx.styleById.get(l.styleId) : undefined;
  const name = pinataName(l, style?.name ?? str(l?.styleName, 40));
  const found: LineError[] = [];
  // Checkout names the piñata in front of each problem (its answer is one
  // list for the whole cart); a caller that shows problems ON the piñata
  // asks for the bare sentence.
  const flag = (code: string, message: string) =>
    found.push({
      lineId,
      code,
      message: opts?.bareMessages ? cap(message) : `${name}: ${cap(message)}`,
    });

  if (!style) flag("style_unavailable", "that body style no longer exists — remove it and pick another.");
  else if (!style.inStock)
    flag("style_out_of_stock", `the ${style.name} body is out of stock right now — swap its style and try again.`);
  if (!Number.isInteger(l?.qty) || l.qty < 1 || l.qty > MAX_QTY)
    flag("quantity_invalid", `quantity must be between 1 and ${MAX_QTY}.`);
  const fillingRec = ctx.fillingByLabel.get(String(l?.filling ?? ""));
  if (!fillingRec)
    flag(
      "filling_unavailable",
      l?.filling
        ? "that filling isn't available anymore — edit the piñata and pick another."
        : "pick a filling.",
    );
  const addonIds = Array.isArray(l?.addons) ? [...new Set(l.addons)] : [];
  const addons = addonIds.map((id) => ctx.addonById.get(String(id)));
  if (addons.some((a) => !a)) {
    flag("addon_unavailable", "one of its add-ons is no longer available — edit the piñata and re-pick.");
  } else if (fillingRec) {
    // The filling's rule, enforced server-side: a stale client can't sneak
    // an add-on into a filling that doesn't allow it (e.g. Realsy Dates).
    const blocked = addons.find((a) => !fillingAllowsAddon(fillingRec, a!.id));
    if (blocked)
      flag(
        "addon_not_allowed",
        `${blocked.label} isn't available with ${fillingRec.label} — edit the piñata and try again.`,
      );
  }
  const deliveryDate = String(l?.deliveryDate ?? "");
  const dateIssue = deliveryIssueAtCheckout(deliveryDate, ctx.deliveryCfg, carrier);
  if (dateIssue) flag(dateIssue.code, dateIssue.message);
  const addr = cleanAddress(l?.address);
  if ("missing" in addr)
    flag(
      "address_incomplete",
      addr.missing.length === ADDRESS_PARTS.length
        ? "add a delivery address."
        : `the delivery address is missing ${listWords(addr.missing)}.`,
    );
  const graphic = resolveGraphic(l, style, ctx);
  if (!graphic.ok) flag(graphic.code, graphic.message);

  if (found.length || !style || !fillingRec || !graphic.ok || "missing" in addr) {
    return { ok: false, problems: found };
  }
  const guaranteeOffered = ctx.guaranteeCents !== null && carrier === "fedex";
  return {
    ok: true,
    line: {
      lineId,
      name,
      title: graphic.title,
      qty: l.qty,
      styleId: style.id,
      styleName: style.name,
      design: graphic.design,
      frontGraphic: graphic.frontGraphic,
      frontGraphicSha256: graphic.frontGraphicSha256,
      designJson: graphic.designJson,
      filling: fillingRec.label,
      fillingCents: fillingRec.priceCents,
      graphicAttr: graphic.graphicAttr,
      tierCents: graphic.tierCents,
      addons: addons as HubAddon[],
      deliveryDate,
      window: carrier === "usps" ? uspsWindow(deliveryDate, ctx.deliveryCfg) : null,
      guaranteed: guaranteeOffered && l.guaranteed === true,
      message: capLines(str(l.message, 300)),
      address: addr.address,
    },
  };
}

/**
 * The base price for this storefront: the hub's price with the storefront's
 * all-in price laid over it — or null when it can't be trusted. Never sell
 * at zero: a misconfigured pricing table must fail loudly.
 */
export function storefrontPrice(
  hubPrice: HubPrice | null,
  variant: Pick<VariantProfile, "flatPrice">,
): HubPrice | null {
  const price = priceForVariant(hubPrice, variant);
  if (
    !price ||
    !Number.isFinite(price.unitPriceCents) ||
    price.unitPriceCents <= 0 ||
    !Number.isFinite(price.shipPerUnitCents) ||
    price.shipPerUnitCents < 0
  ) {
    return null;
  }
  return price;
}

/** One piñata's price in cents: retail + the graphic tier's upcharge + the
 *  filling's price delta — both are what the piñata IS, so they price into
 *  the line. Add-ons are their own lines. */
export function lineUnitCents(l: CleanLine, price: HubPrice): number {
  return price.unitPriceCents + l.tierCents + l.fillingCents;
}

/** Shipping per piñata by carrier: FedEx comes from the price API
 *  (builder.shipPerUnitCents), USPS from the catalog's pricing block. */
export function shipRateCents(carrier: Carrier, ctx: OrderContext, price: HubPrice): number {
  return carrier === "usps" ? ctx.pricing.uspsShipPerUnitCents : price.shipPerUnitCents;
}

/** Each add-on once, with how many piñatas in these lines carry it. */
export function addonTotals(groupLines: CleanLine[]): { addon: HubAddon; qty: number }[] {
  const units = new Map<string, { addon: HubAddon; qty: number }>();
  for (const l of groupLines)
    for (const a of l.addons)
      units.set(a.id, { addon: a, qty: (units.get(a.id)?.qty ?? 0) + l.qty });
  return [...units.values()];
}

/** What Paper and the customer read on a piñata's Shopify line. `carrier`
 *  is the carrier of the order the line sits on. */
export function lineAttributes(
  l: CleanLine,
  opts: { uspsOffered: boolean; carrier: Carrier },
): AttributeInput[] {
  return [
    // No leading underscore = SHOWS on the payment page under the line
    // title — the customer sees their choices while paying. (The line title
    // is the generic product's, so the graphic is named here.)
    {
      key: "Graphic",
      value: l.graphicAttr,
    },
    { key: "Body style", value: l.styleName },
    { key: "Filling", value: l.filling },
    ...(l.addons.length
      ? [{ key: "Add-ons", value: l.addons.map((a) => a.label).join(", ") }]
      : []),
    // The arrival promise, visible on every line: FedEx = the exact
    // guaranteed day ("Thu, Oct 1"); USPS = the promised WINDOW, this line's
    // actual terms. The shipping line's title is Paper's branch key and stays
    // untouched; the machine date rides hidden on _requestedDate below.
    {
      key: "Arrives",
      value: l.window ? formatWindow(l.window) : formatYmd(l.deliveryDate),
    },
    // The paid guarantee: visible on the piñata it covers (refund claims
    // are per piñata), plus a hidden rail for ops tooling.
    ...(l.guaranteed
      ? [
          { key: "Guaranteed date", value: "Yes" },
          { key: "_guaranteedDate", value: "true" },
        ]
      : []),
    // Underscored = hidden machine rails Paper reads at fulfillment.
    { key: "_bodyStyle", value: l.styleId },
    { key: "_design", value: l.design },
    { key: "_frontGraphic", value: l.frontGraphic },
    // Only blob-hosted custom art carries a hash; library picks are
    // first-party cdn.shopify.com files Paper snapshots without one.
    ...(l.frontGraphicSha256
      ? [{ key: "_frontGraphicSha256", value: l.frontGraphicSha256 }]
      : []),
    ...(l.designJson ? [{ key: "_designJson", value: l.designJson }] : []),
    { key: "_fillings", value: l.filling },
    // Comma-separated labels — exactly how Paper splits _addons. This stays
    // on the piñata line even when the add-on charges as its own product
    // line: it's the per-piñata mapping the packer works from.
    ...(l.addons.length
      ? [{ key: "_addons", value: l.addons.map((a) => a.label).join(", ") }]
      : []),
    { key: "_requestedDate", value: l.deliveryDate },
    // Carrier rails for Paper's coming USPS release: the order's carrier on
    // every line, plus the promised window (target date stays on
    // _requestedDate — Paper's scheduling anchor is unchanged). _carrier is
    // emitted only when the variant OFFERS a carrier choice (FedEx-only
    // storefronts keep their pre-variant rails).
    ...(opts.uspsOffered ? [{ key: "_carrier", value: opts.carrier }] : []),
    ...(l.window
      ? [{ key: "_requestedWindow", value: `${l.window.start}..${l.window.end}` }]
      : []),
    ...(l.message ? [{ key: "message", value: l.message }] : []),
  ];
}

/**
 * The shipping line's title.
 *
 * ⚠ The leading word "Guaranteed" is LOAD-BEARING: Paper's fulfill-date
 * logic branches on it (startsWith "guaranteed" → ship 2 business days
 * before the requested date, the FedEx 2-Day math; anything else → the
 * 5-day standard-shipping lead). FedEx IS the guaranteed-date service, so
 * its title keeps the prefix. USPS deliberately does NOT start with it —
 * Paper's standard lead (~5 days before the requested date) is exactly
 * First Class's schedule, so USPS orders route correctly today with zero
 * Paper changes. Verify both branches in the Paper release before
 * advertising USPS.
 *
 * Profiles with a paid guarantee (guaranteeCents) use plain FedEx titles
 * instead — "FedEx delivery", or "FedEx delivery — guaranteed date" when
 * the guarantee was bought. Paper reads a "fedex" prefix as the same FedEx
 * 2-Day tier (Paper fix/fedex-title-tier): that change MUST be live before
 * any such profile serves a host, or these orders would schedule as USPS.
 */
export function shippingTitle(o: {
  carrier: Carrier;
  guaranteeCents: number | null;
  guaranteedUnits: number;
  freeShip: boolean;
}): string {
  return o.carrier === "usps"
    ? o.freeShip
      ? "USPS First Class — arrives around your selected dates — free shipping"
      : "USPS First Class — arrives around your selected dates"
    : o.guaranteeCents !== null
      ? `${o.guaranteedUnits > 0 ? "FedEx delivery — guaranteed date" : "FedEx delivery"}${
          o.freeShip ? " — free shipping" : ""
        }`
      : o.freeShip
        ? "Guaranteed delivery on your selected dates — free shipping"
        : "Guaranteed delivery on your selected dates";
}

/**
 * The revenue-attribution tag (search Shopify by tag = revenue per
 * variant). A host the registry didn't recognize is tagged LOUDLY as
 * unresolved — never silently pooled into variant-default; a malformed
 * name is dropped (a comma would split the tag Shopify searches by).
 */
export function variantTagFor(variant: VariantProfile, reqHost: string): string | null {
  if (variantUnresolved(variant.resolvedVia, reqHost)) {
    console.error(
      `checkout: host "${reqHost}" matched no variant profile — order tagged variant-unresolved. Check hub /pricing → Builder variants.`,
    );
    return "variant-unresolved";
  }
  if (/^[a-z0-9-]{1,32}$/.test(variant.name)) return `variant-${variant.name}`;
  console.error(`checkout: malformed variant name ${JSON.stringify(variant.name)} — tag dropped.`);
  return null;
}

/**
 * Forensics on every order: which storefront sold this, under which profile
 * shape, priced from which catalog snapshot — orders self-document their
 * config epoch (a mid-test knob edit is visible per order).
 *
 * ⚠ NEVER put this on the order NOTE. Paper falls back to the order note
 * when a line carries no `message` attribute (findItemMessage in
 * apps/paper/src/features/orders/utils.ts), so a note here gets PRINTED as
 * the recipient's message on no-message piñatas. Order custom attributes
 * are outside that fallback and still survive the draft → order completion
 * (metafields on a draft order do not). Underscore keys keep them out of
 * customer-facing surfaces.
 */
export function storefrontAttributes(o: {
  reqHost: string;
  flow: string;
  variant: VariantProfile;
  catalogAsOf: string;
}): AttributeInput[] {
  return [
    { key: "_builderHost", value: o.reqHost || "unknown-host" },
    // which journey placed it (v1 was sunset 2026-09-30) — the
    // orders/paid event's flow_version, whatever host it came from
    { key: "_builderFlow", value: o.flow },
    {
      key: "_builderVariant",
      value: `${o.variant.name} (${o.variant.pricing}/${o.variant.carriers.join("+")})`,
    },
    { key: "_builderCatalog", value: o.catalogAsOf || "unknown" },
  ];
}

export { normalizeHost };
