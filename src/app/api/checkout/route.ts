import { randomBytes } from "node:crypto";
import { after, NextResponse } from "next/server";
import { catalogUrl, HUB_URL, type HubCatalog, type HubPrice } from "@/lib/hub";
import { normalizeHost } from "@/lib/variant";
import { addressKey, formatAddress, type CartLine } from "@/lib/flow";
import { type Carrier } from "@/lib/delivery";
import { flowFromHeaders } from "@/lib/flow-version";
import {
  addonTotals,
  analyticsAttributes,
  CUSTOM_PRODUCT_GID,
  customSkuFor,
  EMAIL_RE,
  errText,
  HUB_PRICE_URL,
  HUB_TIMEOUT_MS,
  hubGet,
  lineAttributes as coreLineAttributes,
  lineUnitCents,
  orderContext,
  shippingTitle,
  shipRateCents as coreShipRateCents,
  storefrontAttributes,
  storefrontPrice,
  str,
  validateLine,
  variantTagFor,
  type AttributeInput,
  type CleanLine,
  type LineError,
} from "@/lib/order-core";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { ensureOrdersPaidWebhookOnce } from "@/lib/webhooks";
import { routeSingle } from "@/lib/multi/single-checkout";
import {
  NONCE_ATTR,
  shopifyCreds,
  shopifyGraphql,
  shopifyTokenScope,
  splitRecipientName,
  supersedeAllowed,
  unpaidBuilderDraft,
  type Attr,
  type GqlResponse,
  type ShopifyCreds,
} from "@/lib/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Several external calls, each with its own deadline (hub 3s, Shopify 10s):
// leave them room to fail FRIENDLY before the platform kills the function
// with a bare 504.
export const maxDuration = 60;

/**
 * Draft-order checkout. The client sends a SELECTION (cart lines + optional
 * payer email), never a price — everything money-related is recomputed here
 * from the hub, and every line is re-validated against the live catalog
 * (style must exist and be in stock). Addresses attach PER LINE; lines are
 * grouped by address and each group becomes its own draft order + invoice
 * (fulfillment: one order = one ship-to = one ShipStation label).
 *
 * Problems come back ALL AT ONCE: `error` is a one-line summary and
 * `lineErrors` ({ lineId, code, message }) names every broken piñata by its
 * design title, so the client can mark each row in one pass.
 *
 * Partial failure: created orders are returned in `createdSoFar` with their
 * address group keys so the client can mark those lines ordered and retry
 * only the remainder — no duplicate orders.
 *
 * Each created draft carries a random `_builderNonce` (returned as `nonce`).
 * A later checkout presenting { draftOrderId, nonce } in `supersedes` deletes
 * that older, still-unpaid draft once its replacement exists.
 *
 * Modes: with SHOPIFY_SHOP + SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET it
 * creates real draft orders; otherwise dry-run. An `email` pre-fills Shopify's
 * contact field; the invoice EMAIL goes out only on an explicit
 * `sendInvoice: true`. The raw draft-order payload is only included outside
 * production.
 */

const MAX_LINES = 20;
const DRAFT_GID_RE = /^gid:\/\/shopify\/DraftOrder\/\d+$/;
const NONCE_RE = /^[a-f0-9]{32}$/;

// Said whenever Shopify itself can't be reached or answers nonsense — the
// customer gets no internals (those go to the function log).
const STORE_UNREACHABLE =
  "Checkout couldn't reach our store just now — nothing was charged. Please try again in a minute.";

// The line rules (is it sellable, what it costs, what Paper reads off its
// line) live in lib/order-core, shared with the several-recipient cart.

/** Full Shopify failure to the function log (only ops sees that). Scope
 *  trouble is the #1 setup failure, so "Access denied" also logs what the
 *  cached token actually carries (scope handles are config, not secrets). */
function logGqlFailure(what: string, r: GqlResponse<unknown>): void {
  const raw = JSON.stringify(r.body);
  console.error(`${what} failed (HTTP ${r.status})`, raw);
  if (raw?.includes("Access denied")) {
    console.error(`${what}: token scopes: ${shopifyTokenScope() || "(none)"}`);
  }
}

// Variant ids by SKU, cached for the life of the serverless instance
// (10-minute TTL). Only a real answer is cached: an empty or failed lookup
// cached here would keep refusing orders for ten minutes after the fix.
let variantCache: { at: number; bySku: Map<string, string> } | null = null;

/** null = Shopify unreachable/unreadable (retry); a map missing a SKU = a
 *  config problem the fail-fast check below refuses per piñata. */
async function customVariantsBySku(
  creds: ShopifyCreds,
): Promise<Map<string, string> | null> {
  if (variantCache && Date.now() - variantCache.at < 10 * 60_000) {
    return variantCache.bySku;
  }
  try {
    const r = await shopifyGraphql<{
      product: { variants: { nodes: { id: string; sku: string | null }[] } } | null;
    }>(
      creds,
      `query($id: ID!) {
        product(id: $id) { variants(first: 50) { nodes { id sku } } }
      }`,
      { id: CUSTOM_PRODUCT_GID },
    );
    if (r.status !== 200 || r.errors) {
      logGqlFailure("checkout: custom variant lookup", r);
      return null;
    }
    const bySku = new Map<string, string>();
    for (const n of r.data?.product?.variants?.nodes ?? []) {
      if (n?.sku) bySku.set(n.sku, n.id);
    }
    if (bySku.size) variantCache = { at: Date.now(), bySku };
    return bySku;
  } catch (e) {
    console.error(`checkout: custom variant lookup failed: ${errText(e)}`);
    return null;
  }
}

// Add-on variant ids by SKU (e.g. DOUBLE-FILLING → the real Double Candy
// product). Every active add-on MUST resolve to a live variant — checkout
// refuses orders whose add-on doesn't, rather than degrading into a second
// order shape. A refusal is either transient (retry works) or a config
// error to fix in Shopify admin. Cached per SKU for 10 minutes — answers
// only, never a failed lookup.
const addonVariantCache = new Map<string, { at: number; id: string | null }>();

/** Looks every SKU up in parallel. null = some lookup failed in transit
 *  (retry); a SKU absent from the map = no such variant (config problem). */
async function addonVariantIds(
  creds: ShopifyCreds,
  skus: string[],
): Promise<Map<string, string> | null> {
  const results = await Promise.all(
    skus.map(async (sku): Promise<{ sku: string; id: string | null } | null> => {
      const hit = addonVariantCache.get(sku);
      if (hit && Date.now() - hit.at < 10 * 60_000) return { sku, id: hit.id };
      try {
        const r = await shopifyGraphql<{
          productVariants: { nodes: { id: string; sku: string | null }[] };
        }>(
          creds,
          `query($q: String!) {
            productVariants(first: 5, query: $q) { nodes { id sku } }
          }`,
          { q: `sku:${JSON.stringify(sku)}` },
        );
        if (r.status !== 200 || r.errors) {
          logGqlFailure(`checkout: add-on variant lookup (${sku})`, r);
          return null;
        }
        // The query is a search; only trust an exact SKU match.
        const exact = (r.data?.productVariants?.nodes ?? []).find((n) => n?.sku === sku);
        addonVariantCache.set(sku, { at: Date.now(), id: exact?.id ?? null });
        return { sku, id: exact?.id ?? null };
      } catch (e) {
        console.error(`checkout: add-on variant lookup (${sku}) failed: ${errText(e)}`);
        return null;
      }
    }),
  );
  if (results.some((r) => r === null)) return null;
  const out = new Map<string, string>();
  for (const r of results) if (r?.id) out.set(r.sku, r.id);
  return out;
}

type ShippingRule = {
  minSubtotalCents: number;
  // Shopify-native codes can cap the covered rate ("under $X") — null =
  // uncapped (every hub-minted code).
  maxShippingCents: number | null;
};

/**
 * Shopify does NOT discount a draft's custom shippingLine — a valid
 * free-shipping code left a real invoice still charging shipping
 * (2026-07-18). The hub MINTS these codes, so its describe endpoint is the
 * rule's source of truth: when the stack carries an active shipping code,
 * the builder zeroes the shipping line itself (minimum checked against each
 * group's merchandise below). The code still rides on the draft, so Shopify
 * records its redemption at payment. Describe unreachable → the priced line
 * stands (fail toward charging the real rate, never toward giving shipping
 * away). Codes are described in parallel; as before, the LAST qualifying
 * code wins.
 */
async function freeShippingRule(codes: string[]): Promise<ShippingRule | null> {
  const rules = await Promise.all(
    codes.map(async (code): Promise<ShippingRule | null> => {
      try {
        const r = await fetch(
          `${HUB_URL}/api/public/discount?code=${encodeURIComponent(code)}`,
          { cache: "no-store", signal: AbortSignal.timeout(HUB_TIMEOUT_MS) },
        );
        if (!r.ok) return null;
        const d = (await r.json())?.discount as {
          kind?: string;
          minSubtotalCents?: number;
          freeShipping?: boolean;
          maxShippingCents?: number;
        } | null;
        // kind "shipping" OR a paired order code flagged freeShipping — either
        // way the hub says this stack rides free.
        if (d?.kind === "shipping" || d?.freeShipping === true) {
          return {
            minSubtotalCents: Number(d.minSubtotalCents) || 0,
            maxShippingCents:
              typeof d.maxShippingCents === "number" && d.maxShippingCents > 0
                ? d.maxShippingCents
                : null,
          };
        }
        return null;
      } catch (e) {
        // hub blip → no free shipping from this code; never throw here
        console.error(`checkout: discount describe failed: ${errText(e)}`);
        return null;
      }
    }),
  );
  return rules.reduce<ShippingRule | null>((acc, r) => r ?? acc, null);
}

type CheckoutBody = {
  lines: CartLine[];
  // Optional payer email: pre-fills Shopify's contact field (and the order
  // confirmation goes there once paid). It never sends an invoice by itself.
  email?: string;
  // Explicit opt-in to Shopify's invoice email (corporate / pay-later flows).
  sendInvoice?: boolean;
  // Up to two native codes stack on the one draft (one order + one shipping);
  // `discountCode` kept for older cart clients mid-deploy.
  discountCode?: string;
  discountCodes?: string[];
  // Visit ids that join the order back to its session (PostHog, GA, Meta).
  // Advisory: validated, then written as order-level custom attributes.
  analytics?: {
    phDistinctId?: string;
    phSessionId?: string;
    gaClientId?: string;
    fbp?: string;
    fbc?: string;
  };
  // The unpaid draft this checkout replaces (the client's pending record).
  supersedes?: { draftOrderId?: string; nonce?: string };
  // NON-PRODUCTION ONLY: preview a variant by name so local/preview builds
  // can exercise any profile's checkout. Production ignores it completely —
  // there the variant comes from this request's own Host, full stop.
  previewVariant?: string;
};

function bad(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

/** Every line problem at once: `error` summarizes in one line (a client that
 *  only knows `error` still shows something useful), `lineErrors` lets the
 *  client mark each piñata. */
function lineFail(problems: LineError[], status = 400): NextResponse {
  const error =
    problems.length === 1
      ? problems[0].message
      : `${problems.length} things need fixing before checkout. ${problems[0].message}`;
  return NextResponse.json({ error, lineErrors: problems }, { status });
}

function cleanSupersedes(raw: unknown): { draftOrderId: string; nonce: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const draftOrderId = str(o.draftOrderId, 80);
  const nonce = str(o.nonce, 64).toLowerCase();
  return DRAFT_GID_RE.test(draftOrderId) && NONCE_RE.test(nonce)
    ? { draftOrderId, nonce }
    : null;
}

/**
 * Best-effort, AFTER the replacement exists: delete the unpaid draft a
 * re-checkout superseded, so a stale invoice can't be paid alongside the new
 * one. Deletes ONLY an unpaid builder draft whose stored nonce matches what
 * the client presented; anything else is left alone. Never throws — the
 * outcome goes to the function log, and the checkout never waits on it.
 */
async function retireSupersededDraft(
  creds: ShopifyCreds,
  s: { draftOrderId: string; nonce: string },
): Promise<void> {
  const what = `checkout: supersede ${s.draftOrderId}`;
  try {
    const r = await shopifyGraphql<{
      draftOrder: {
        status: string;
        tags: string[];
        order: { id: string } | null;
        customAttributes: Attr[];
      } | null;
    }>(
      creds,
      `query($id: ID!) {
        draftOrder(id: $id) { status tags order { id } customAttributes { key value } }
      }`,
      { id: s.draftOrderId },
    );
    if (r.status !== 200 || r.errors || !r.data) {
      logGqlFailure(`${what} lookup`, r);
      return;
    }
    const d = r.data.draftOrder;
    if (!d) {
      console.log(`${what}: already gone`);
      return;
    }
    if (!supersedeAllowed(d, s.nonce)) {
      console.log(
        `${what}: kept — ${
          unpaidBuilderDraft(d)
            ? "nonce mismatch"
            : `not an unpaid builder draft (status ${d.status}${d.order ? ", has an order" : ""})`
        }`,
      );
      return;
    }
    const del = await shopifyGraphql<{
      draftOrderDelete: { deletedId: string | null; userErrors: unknown[] } | null;
    }>(
      creds,
      `mutation($input: DraftOrderDeleteInput!) {
        draftOrderDelete(input: $input) { deletedId userErrors { field message } }
      }`,
      { input: { id: s.draftOrderId } },
    );
    const out = del.data?.draftOrderDelete;
    if (del.status === 200 && !del.errors && out?.deletedId && !out.userErrors?.length) {
      console.log(`${what}: deleted`);
    } else {
      logGqlFailure(`${what} delete`, del);
    }
  } catch (e) {
    console.error(`${what}: ${errText(e)}`);
  }
}

export async function POST(req: Request) {
  // Draft orders write into Shopify — keep bots from spamming them.
  if (!rateLimit(`checkout:${clientIp(req)}`, 6, 60_000)) {
    return NextResponse.json(
      { error: "Too many checkout attempts — give it a minute and try again." },
      { status: 429 },
    );
  }

  let body: CheckoutBody;
  try {
    body = await req.json();
  } catch (e) {
    console.error(`checkout: unreadable request body: ${errText(e)}`);
    return bad("We couldn't read your cart — refresh the page and try again.");
  }

  // Phase 3 (lib/multi/single-share, off unless SINGLE_STRIPE_SHARE is set):
  // a share of one-piñata carts pays on Stripe instead. Off, this returns
  // nothing at all and the checkout below is exactly what it always was.
  const single = await routeSingle(req, (body ?? {}) as Record<string, unknown>);
  if (single.handled) return single.handled;
  const res = await shopifyCheckout(req, body, single.attributes);
  for (const c of single.cookies) res.headers.append("Set-Cookie", c);
  // (share setting on) counted only when a draft order was really made
  if (single.commit && res.status === 200) {
    const made = (await res.clone().json().catch(() => null)) as { dryRun?: unknown } | null;
    if (made?.dryRun === false) await single.commit();
  }
  return res;
}

async function shopifyCheckout(
  req: Request,
  body: CheckoutBody,
  payAttrs: AttributeInput[],
): Promise<Response> {
  // Email is OPTIONAL: consumers go straight to Shopify's payment page,
  // which collects contact info itself. When present it goes on the draft so
  // Shopify pre-fills the contact field. The invoice EMAIL is a separate,
  // explicit opt-in (sendInvoice) — a typed address alone never mails one.
  const email = str(body?.email, 120);
  if (email && !EMAIL_RE.test(email)) return bad("That email doesn't look right.");
  const sendInvoice = body?.sendInvoice === true;
  const analyticsAttrs = analyticsAttributes(body?.analytics);
  const supersedes = cleanSupersedes(body?.supersedes);
  const rawLines = body?.lines;
  if (!Array.isArray(rawLines) || rawLines.length === 0)
    return bad("Cart is empty.");
  if (rawLines.length > MAX_LINES)
    return bad(`That's a lot of piñatas — the builder caps at ${MAX_LINES} lines. For bulk orders use the quote form.`);

  // The variant profile is resolved from THIS REQUEST'S OWN Host — Vercel
  // only routes hostnames attached to the project, so the profile that
  // prices this order is provably the one whose storefront the customer
  // used. (?previewVariant rides only outside production, for local tests.)
  const reqHost = normalizeHost(req.headers.get("host"));
  const previewVariant =
    process.env.VERCEL_ENV !== "production" && typeof body?.previewVariant === "string"
      ? body.previewVariant
      : null;

  // ONE carrier per order (one draft = one shipping line; Paper branches its
  // fulfill-date math on that line's title). The client re-stamps every cart
  // line on add-to-cart, so a mix here means a tampered or half-migrated
  // cart — refuse loudly rather than guess which speed the customer paid for.
  const carriers = new Set<Carrier>(
    rawLines.map((l: CartLine) => (l?.carrier === "usps" ? "usps" : "fedex")),
  );
  if (carriers.size > 1) {
    return bad(
      "One delivery speed per order — open your cart, re-save a piñata to apply one carrier to everything, and try again.",
    );
  }
  const orderCarrier: Carrier = carriers.has("usps") ? "usps" : "fedex";

  // Optional discount code: pass the raw code to Shopify as a NATIVE code on
  // the draft (DraftOrderInput.discountCodes). Shopify enforces the whole
  // rule — value, minimum, usage limit, once-per-customer, expiry, free
  // shipping — and SKIPS the code if it's not eligible, so a bad/expired/
  // exhausted code never blocks checkout; the customer just sees the true
  // total on the invoice. We only send it (never an amount), so it can't be
  // tampered into a discount the merchant didn't configure.
  // One order code + one shipping code may stack on the single draft. Accept
  // the array (new clients) or the legacy single field, uppercase + validate
  // each, dedupe, and cap at two so a tampered body can't spray codes. Shopify
  // enforces eligibility AND the combinesWith rule — it applies both only if
  // they're allowed to stack, and silently skips any it can't honor.
  const rawCodes = Array.isArray(body?.discountCodes)
    ? body!.discountCodes!
    : body?.discountCode != null
      ? [body.discountCode]
      : [];
  // Allow the characters Shopify codes actually use — the store's legacy
  // codes include # ("#pinatasearch2016") and Shopify permits spaces — up to
  // Shopify's length. A stricter filter than the client's would silently
  // strip a real code that previewed a discount in the cart.
  const discountCodes = [
    ...new Set(
      rawCodes
        .map((c) => str(c, 64).toUpperCase())
        .filter((c) => /^[A-Z0-9 _#-]{2,64}$/.test(c)),
    ),
  ].slice(0, 2);

  // Pre-flight, all at once — none of these depend on each other: the live
  // catalog, the unit price, each discount's free-shipping rule, and (live
  // mode) the Shopify variant map. None of the promises can reject, so an
  // early return below never strands an unhandled failure.
  const creds = shopifyCreds();
  const catalogP = hubGet<HubCatalog>(
    catalogUrl({ host: reqHost, previewVariant }),
    "catalog",
  );
  const priceP = hubGet<HubPrice>(HUB_PRICE_URL, "price");
  const shippingRuleP = freeShippingRule(discountCodes);
  const customVariantsP = creds ? customVariantsBySku(creds) : Promise.resolve(null);

  // Live catalog: styles must exist and be in stock at order time. Money
  // path = NO builder-side cache — the hub's edge cache is the only layer,
  // so a config edit (price knob, folder grant, variant flip) can't serve
  // a stale charge from a second stacked cache.
  const catalog = await catalogP;
  if (!catalog || !Array.isArray(catalog.bodyStyles)) {
    return NextResponse.json(
      { error: "The catalog is unavailable right now — try again shortly." },
      { status: 503 },
    );
  }
  // Everything the order reads off the catalog (styles the builder offers,
  // delivery calendar, graphic tiers + USPS rate, the storefront's variant
  // profile, add-ons, fillings, hub graphics): lib/order-core.
  const ctx = orderContext(catalog);
  const { variant, uspsOffered, guaranteeCents } = ctx;

  // Backstop for the cart's self-heal: a USPS cart can't check out on a
  // storefront that doesn't offer USPS (profile changed mid-sitting).
  if (orderCarrier === "usps" && !uspsOffered) {
    return bad(
      "USPS isn't offered on this store — open your cart (shipping updates to FedEx automatically) and try again.",
    );
  }

  // Validate EVERY line and collect EVERY problem — the customer fixes the
  // whole cart in one pass instead of one refusal per attempt.
  const lines: CleanLine[] = [];
  const problems: LineError[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const checked = validateLine(rawLines[i] as CartLine, i, ctx, orderCarrier);
    if (checked.ok) lines.push(checked.line);
    else problems.push(...checked.problems);
  }
  if (problems.length) return lineFail(problems);

  // Server-side price: single-destination B2C — per-unit product + shipping.
  // Same no-stacked-cache rule as the catalog: this number becomes a charge.
  // A storefront's all-in price (its hub profile) lays over the price book —
  // the same override its pages displayed.
  const price = storefrontPrice(await priceP, variant);
  // Never sell at zero — a misconfigured pricing table must fail loudly.
  if (!price) {
    return NextResponse.json(
      { error: "Pricing is unavailable right now — try again shortly." },
      { status: 503 },
    );
  }
  // ONE order shape, exactly like legacy storefront orders: piñata lines at
  // retail (+ the graphic tier's upcharge + the filling's price delta — both
  // are what the piñata IS, so they price into the line), each add-on as its
  // own aggregated product line (money + sales reporting), while WHICH piñata
  // gets it stays on that piñata line's _addons attribute (the packer's map).
  const lineUnit = (l: CleanLine) => (lineUnitCents(l, price) / 100).toFixed(2);
  // Shipping rate by the order's carrier: FedEx comes from the price API
  // (builder.shipPerUnitCents), USPS from the catalog's pricing block.
  const shipRateCents = coreShipRateCents(orderCarrier, ctx, price);

  // The revenue-attribution tag (search Shopify by tag = revenue per
  // variant); an unrecognized host is tagged variant-unresolved, loudly.
  const variantTag = variantTagFor(variant, reqHost);


  // One draft order per delivery address (ShipStation: one order = one label).
  const groups = new Map<string, CleanLine[]>();
  for (const l of lines) {
    const key = addressKey(l.address);
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }

  const shippingRule = await shippingRuleP;

  const lineAttributes = (l: CleanLine): AttributeInput[] =>
    coreLineAttributes(l, { uspsOffered, carrier: orderCarrier });

  // Dry-run payload only (no Shopify creds to resolve variants): plain
  // custom line items mirroring the real structure — piñata at retail plus
  // one line per add-on.
  const customLine = (l: CleanLine) => ({
    title: l.title,
    originalUnitPrice: lineUnit(l),
    quantity: l.qty,
    requiresShipping: true,
    customAttributes: lineAttributes(l),
  });

  const draftOrders = [...groups.entries()].map(([groupKey, groupLines]) => {
    const a = groupLines[0].address;
    const units = groupLines.reduce((s, l) => s + l.qty, 0);
    // The shipping line carries the FedEx rate AND any paid guarantees (one
    // shipping line per draft, like the storefront's guaranteed-date line).
    const guaranteedUnits = groupLines.reduce((s, l) => s + (l.guaranteed ? l.qty : 0), 0);
    const groupShipCents = shipRateCents * units + (guaranteeCents ?? 0) * guaranteedUnits;
    // Per-draft secret: a later checkout may delete this draft only by
    // presenting it (see supersedes) — never on a draft id alone.
    const nonce = randomBytes(16).toString("hex");
    // Free shipping only when the group's merchandise clears the code's own
    // minimum — the same gate the cart preview shows.
    const merchandiseCents =
      groupLines.reduce(
        (s, l) =>
          s + (price.unitPriceCents + l.tierCents + l.fillingCents) * l.qty,
        0,
      ) +
      addonTotals(groupLines).reduce(
        (s, { addon, qty }) => s + addon.priceCents * qty,
        0,
      );
    const freeShip =
      shippingRule !== null &&
      merchandiseCents >= shippingRule.minSubtotalCents &&
      // capped code: covers this group only when its rate is strictly under
      // the cap (Shopify's "applies to shipping rates under $X")
      (shippingRule.maxShippingCents === null ||
        groupShipCents < shippingRule.maxShippingCents);
    return {
      groupKey,
      shipTo: formatAddress(a),
      nonce,
      lines: groupLines,
      input: {
        // Pre-fills Shopify's contact field; never mails an invoice by itself.
        ...(email ? { email } : {}),
        // Native code (Shopify enforces the rule). allowDiscountCodesInCheckout
        // false = the customer can't stack extra codes on the hosted invoice.
        ...(discountCodes.length
          ? { discountCodes, allowDiscountCodesInCheckout: false }
          : {}),
        tags: variantTag ? ["builder", variantTag] : ["builder"],
        // Forensics (which storefront, profile and catalog snapshot sold
        // this — never on the order NOTE, see storefrontAttributes), then
        // the supersede nonce, and the visit ids that join this order to
        // its analytics session (PostHog / GA / Meta).
        customAttributes: [
          ...storefrontAttributes({
            reqHost,
            flow: flowFromHeaders(req.headers),
            variant,
            catalogAsOf: catalog.asOf,
          }),
          { key: NONCE_ATTR, value: nonce },
          ...analyticsAttrs,
          // which payment path this single piñata took (only while the
          // share setting is on; empty otherwise)
          ...payAttrs,
        ],
        shippingAddress: {
          // One-word names ride as lastName only ("Grandma", not
          // "Grandma Grandma").
          ...splitRecipientName(a.name),
          address1: a.address1,
          address2: a.address2 || null,
          city: a.city,
          province: a.province,
          zip: a.zip,
          countryCode: "US",
          phone: a.phone || null,
        },
        shippingLine: {
          // Paper branches its ship-day math on this title: see
          // shippingTitle in lib/order-core before changing a word of it.
          title: shippingTitle({
            carrier: orderCarrier,
            guaranteeCents,
            guaranteedUnits,
            freeShip,
          }),
          // priceWithCurrency replaces the deprecated ShippingLineInput.price.
          priceWithCurrency: {
            amount: freeShip ? "0.00" : (groupShipCents / 100).toFixed(2),
            currencyCode: "USD",
          },
        },
        lineItems: [
          ...groupLines.map((l) => customLine(l)),
          ...addonTotals(groupLines).map(({ addon, qty }) => ({
            title: addon.label,
            originalUnitPrice: (addon.priceCents / 100).toFixed(2),
            quantity: qty,
            requiresShipping: true,
          })),
        ] as unknown[],
      },
    };
  });

  if (!creds) {
    const isProd = process.env.VERCEL_ENV === "production";
    return NextResponse.json({
      dryRun: true,
      reason: isProd
        ? "Checkout isn't taking live orders quite yet — your cart is saved and nothing was charged."
        : "Shopify credentials aren't configured (needs SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET). This is exactly what would be sent:",
      // The raw payload is a debugging tool, not customer content.
      draftOrders: isProd
        ? draftOrders.map(({ groupKey, shipTo }) => ({ groupKey, shipTo }))
        : draftOrders,
      // What the live path would also do with this request (debug only).
      ...(isProd ? {} : { invoiceEmail: sendInvoice && !!email, supersedes }),
    });
  }

  // Attach each line to the generic Custom Built Piñatagram variant for its
  // body style (real SKU → Paper parses the body like any legacy order; the
  // product image shows on the invoice). priceOverride keeps the hub's
  // price authoritative.
  const variantBySku = await customVariantsP;
  const addonSkus = [
    ...new Set(
      lines.flatMap((l) =>
        l.addons.map((a) => a.sku).filter((s): s is string => !!s),
      ),
    ),
  ];
  const addonVariants = variantBySku ? await addonVariantIds(creds, addonSkus) : null;
  if (!variantBySku || !addonVariants) {
    return NextResponse.json({ error: STORE_UNREACHABLE }, { status: 502 });
  }

  // Fail-fast BEFORE creating anything: every piñata must attach to its
  // CUSTOM-{BODY} variant and every add-on to its own product's variant.
  // A miss is a config error (deleted variant, SKU typo) — refuse loudly,
  // naming every affected piñata; a silent fallback shape would strand
  // orders Paper can't parse (no SKU → no body style) and rot sales reporting.
  const configProblems: LineError[] = [];
  for (const l of lines) {
    if (!variantBySku.has(customSkuFor(l.styleId, ctx.styleById.get(l.styleId)))) {
      console.error(`checkout: no variant for ${customSkuFor(l.styleId, ctx.styleById.get(l.styleId))}`);
      configProblems.push({
        lineId: l.lineId,
        code: "style_checkout_unavailable",
        message: `${l.name}: Checkout is temporarily unavailable for the ${l.styleName} body — try again in a minute.`,
      });
    }
    const dead = l.addons.find((a) => !a.sku || !addonVariants.has(a.sku));
    if (dead) {
      console.error(
        `checkout: add-on "${dead.label}" (sku ${dead.sku ?? "none"}) has no Shopify variant`,
      );
      configProblems.push({
        lineId: l.lineId,
        code: "addon_unavailable",
        message: `${l.name}: "${dead.label}" can't be added right now — remove it from this piñata and try again.`,
      });
    }
  }
  if (configProblems.length) return lineFail(configProblems, 502);

  for (const order of draftOrders) {
    order.input.lineItems = [
      ...order.lines.map((l) => ({
        variantId: variantBySku.get(customSkuFor(l.styleId, ctx.styleById.get(l.styleId)))!,
        quantity: l.qty,
        priceOverride: { amount: lineUnit(l), currencyCode: "USD" },
        customAttributes: lineAttributes(l),
      })),
      ...addonTotals(order.lines).map(({ addon, qty }) => ({
        variantId: addonVariants.get(addon.sku!)!,
        quantity: qty,
        // Hub price stays authoritative even if the product's price drifts.
        priceOverride: {
          amount: (addon.priceCents / 100).toFixed(2),
          currencyCode: "USD",
        },
      })),
    ];
  }

  const created: {
    groupKey: string;
    shipTo: string;
    invoiceUrl: string;
    draftOrderId: string;
    invoiceSent: boolean;
    nonce: string;
  }[] = [];

  // A refused create. Shopify's own strings go to the log; the customer
  // hears what they can act on. Orders already created ride in createdSoFar.
  const createFailed = (kind: "address" | "email" | "other", failedLines: CleanLine[]) =>
    NextResponse.json(
      {
        error:
          kind === "address"
            ? "Our store couldn't accept that delivery address — double-check the street, ZIP code and phone, then try again."
            : kind === "email"
              ? "Our store couldn't accept that email address — fix it or leave it blank, then try again."
              : created.length
                ? "Some of your orders were created (listed below) — don't re-order those. The rest couldn't be set up just now; please try again in a minute."
                : "We couldn't set up your order just now — nothing was charged. Please try again in a minute.",
        ...(kind === "address"
          ? {
              lineErrors: failedLines.map((l) => ({
                lineId: l.lineId,
                code: "address_rejected",
                message: `${l.name}: Our store couldn't accept this delivery address — double-check the street, ZIP code and phone.`,
              })),
            }
          : {}),
        createdSoFar: created,
      },
      { status: 502 },
    );

  for (const order of draftOrders) {
    let r: GqlResponse<{
      draftOrderCreate: {
        draftOrder: { id: string; invoiceUrl: string | null } | null;
        userErrors: { field?: string[] | null; message?: string }[];
      } | null;
    }>;
    try {
      r = await shopifyGraphql(
        creds,
        `mutation($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder { id invoiceUrl }
            userErrors { field message }
          }
        }`,
        { input: order.input },
      );
    } catch (e) {
      // Timeout / network / auth. Shopify may or may not hold the draft; an
      // unpaid duplicate is harmless (nothing is charged until someone pays)
      // and the daily sweep expires it once its date lapses.
      console.error(`draftOrderCreate failed in transit: ${errText(e)}`);
      return createFailed("other", order.lines);
    }
    const userErrors = r.data?.draftOrderCreate?.userErrors ?? [];
    const draft = r.data?.draftOrderCreate?.draftOrder;
    if (r.status !== 200 || r.errors || userErrors.length || !draft?.id || !draft.invoiceUrl) {
      logGqlFailure("draftOrderCreate", r);
      // Field paths (structured, not Shopify's free text) say whether this
      // is something the customer can fix.
      const paths = userErrors.map((e) =>
        (Array.isArray(e?.field) ? e.field.join(".") : "").toLowerCase(),
      );
      const kind = paths.some((p) => p.includes("email"))
        ? "email"
        : paths.some((p) => p.includes("shippingaddress"))
          ? "address"
          : "other";
      return createFailed(kind, order.lines);
    }

    // The invoice EMAIL only on explicit request — and only to an address we
    // have. The consumer flow never sends one: it pays via redirect.
    let invoiceSent = false;
    if (sendInvoice && email) {
      try {
        const s = await shopifyGraphql<{
          draftOrderInvoiceSend: { userErrors: unknown[] } | null;
        }>(
          creds,
          `mutation($id: ID!) {
            draftOrderInvoiceSend(id: $id) {
              draftOrder { id }
              userErrors { field message }
            }
          }`,
          { id: draft.id },
        );
        invoiceSent =
          s.status === 200 &&
          !s.errors &&
          !s.data?.draftOrderInvoiceSend?.userErrors?.length;
        if (!invoiceSent) logGqlFailure("draftOrderInvoiceSend", s);
      } catch (e) {
        console.error(`draftOrderInvoiceSend failed in transit: ${errText(e)}`);
      }
    } else if (sendInvoice) {
      console.error("checkout: sendInvoice requested without an email — no invoice sent");
    }

    created.push({
      groupKey: order.groupKey,
      shipTo: order.shipTo,
      draftOrderId: draft.id,
      invoiceUrl: draft.invoiceUrl,
      invoiceSent,
      nonce: order.nonce,
    });
  }

  // The replacement exists — retire the draft it supersedes. After the
  // response, so the customer's redirect never waits on cleanup.
  if (supersedes && !created.some((o) => o.draftOrderId === supersedes.draftOrderId)) {
    after(() => retireSupersededDraft(creds, supersedes));
  }
  // Keep the orders/paid webhook (paid order → PostHog) registered — once
  // per server instance, after the response; a fresh deploy registers itself
  // on its first checkouts, and the daily cron backs it up.
  after(() => ensureOrdersPaidWebhookOnce());

  return NextResponse.json({ dryRun: false, orders: created });
}
