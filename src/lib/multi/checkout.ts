import { createHash } from "node:crypto";
import { graphicTier } from "../flow";
import {
  analyticsAttributes,
  customSkuFor,
  EMAIL_RE,
  lineAttributes,
  shippingTitle,
  storefrontAttributes,
  variantTagFor,
} from "../order-core";
import { splitRecipientName } from "../shopify";
import { artHash } from "./art-hash";
import { paperSendsOptIn, refPrefix, saveCardForChanges, type Fulfillment } from "./config";
import type { Db } from "./db";
import { cleanCodes, describeCodes, usesOf, type GiftDiscount } from "./discount";
import { arrivalPhrase, carrierLabel } from "./carrier-label";
import {
  giftsProblem,
  loadWorld,
  PRIORITY_LABEL,
  quoteCart,
  taxRequest,
  TaxUnavailable,
  type PricedGift,
  type World,
} from "./quote";
import { alertStaff } from "./alert";
import { keepClientInfo } from "./conversions";
import { paper, type PaperIntakeBody } from "./paper";
import {
  bodyProblem,
  bodyProblemAlert,
  fedexOff,
  fedexLabelPhoneAlert,
  fedexOffAlert,
  fedexUnavailableText,
  forgetPaperCatalog,
  paperCatalog,
} from "./paper-catalog";
import { intakeProblem, unitProblem, type ContractOpts } from "./paper-contract";
import { phoneOk } from "./phone";
import { oneLine } from "./receipt";
import { MULTI_TAG, shopifyOrders, type VariantInfo } from "./shopify-orders";
import { cartByClientKey, cartByToken, giftsOf, logEvent, newId, newToken, nowIso, releaseCodes } from "./store";
import { stripe, type SessionInput } from "./stripe";
import { forgetQuotedTax, freshGiftTax, freshTaxAllowed, quotedGiftTax } from "./tax";
import type {
  CartAnalytics,
  CartQuote,
  CartRow,
  FrozenInput,
  FrozenOrder,
  GiftInput,
  GiftRow,
  GiftSummary,
  GiftTax,
  PaperUnit,
} from "./types";

/**
 * "Pay": turn a several-recipient cart into ONE Stripe payment page.
 *
 * What happens, in order — and nothing reaches Paper or Shopify here:
 *   1. every gift is checked and priced again from the hub, discount codes
 *      are asked from the hub again, and sales tax is asked from Stripe
 *      afresh on the discounted prices, one calculation per piñata;
 *   2. the total must equal the total the buyer was looking at, or the
 *      answer is "the total changed" with the new one — never a surprise
 *      charge;
 *   3. the cart is saved with what fulfillment will be sent for each piñata
 *      already decided (frozen), so what is made after payment is what was
 *      paid for;
 *   4. Stripe makes the payment page for exactly that total.
 *
 * Pressing Pay twice, a retry after a timeout, or two tabs: the browser
 * sends the same key, so there is one cart and one payment page. A changed
 * cart gets a new key, and the page it replaces is closed first.
 */

/** How long a payment page stays open. Short on purpose: prices and dates
 *  were checked a moment ago, and a page left open in a tab is a way to
 *  pay twice. (Stripe's minimum is 30 minutes.) */
const SESSION_MINUTES = 60;
/** A saved cart that never got its payment page is only good for this long:
 *  after that its prices, dates and tax are stale and it is priced afresh. */
const UNOPENED_CART_MS = 10 * 60_000;
/** Stripe takes no payment under 50 cents. */
const MIN_TOTAL_CENTS = 50;

export type StartInput = {
  gifts: GiftInput[];
  email: string;
  clientKey: string;
  /** The total on the buyer's screen, cents. */
  expectedTotalCents: number;
  /** The confirmation token of an unpaid cart this one replaces. */
  replacesToken?: string | null;
  /** Discount codes as typed (at most two are used). */
  discountCodes?: unknown;
  /** The ids of the piñatas switched to USPS Priority (a PO box or military
   *  address by FedEx) whose switch the buyer confirmed with "OK, ship by
   *  USPS Priority". One not confirmed is refused before payment. */
  priorityConfirmed?: unknown;
  /** The buyer ticked "send me news and offers" (unticked by default). */
  marketingOptIn?: unknown;
  /** The request's IP and browser — kept only while Meta's conversion
   *  switch is on (lib/multi/conversions). */
  clientIp?: string;
  clientUa?: string;
  /** Ignored: nobody is asked for a phone (the owner's rule, 2026-12-08).
   *  Accepted so an older page that still sends one isn't refused. */
  phone?: unknown;
  analytics?: unknown;
  reqHost: string;
  /** https://builder.pinatagrams.com — where Stripe sends the buyer back. */
  origin: string;
  flow: string;
  previewVariant: string | null;
};

export type StartResult =
  | { ok: true; url: string; token: string; ref: string }
  | { ok: false; status: number; code: string; error: string; quote?: CartQuote; token?: string; giftId?: string };

const CLIENT_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** The one answer when a code can't be used by this buyer (used up, or
 *  "once per customer"): it never says which, or why. */
export const CODE_REFUSED = "One of your codes can't be used on this order — nothing was charged. Remove it and try again.";
/** Stands in for a single cart's email in the checks before payment, when
 *  the buyer gives it on Stripe's page (never sent in a real order). */
export const PENDING_EMAIL = "email-at-payment@pinatagrams.com";
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

/** What makes two carts "the same cart" for a retry of the same key. */
export function contentHash(gifts: GiftInput[], email: string, codes: string[] = [], optIn = false): string {
  const g = (x: GiftInput) => [
    x.id,
    x.styleId,
    x.graphic?.type,
    x.graphic?.type === "custom" ? "custom" : x.graphic?.design,
    x.graphic?.art ?? "",
    (x.graphic as { artSha256?: string | null } | undefined)?.artSha256 ?? "",
    x.message,
    x.filling,
    [...(x.addons ?? [])].sort(),
    x.deliveryDate,
    x.carrier === "usps" ? "usps" : "fedex",
    x.guaranteed === true,
    [x.address?.name, x.address?.address1, x.address?.address2, x.address?.city, x.address?.province, x.address?.zip],
  ];
  return createHash("sha256")
    .update(JSON.stringify([email.trim().toLowerCase(), gifts.map(g), codes, ...(optIn ? ["marketing-opt-in"] : [])]))
    .digest("hex");
}

/** "Sam R." — enough for the buyer to recognise the line on Stripe's page. */
function shortName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/** The payment page's lines: one per piñata (what it costs after any
 *  discount), then one for all sales tax. */
export function sessionItems(cart: CartRow, gifts: GiftRow[]): SessionInput["items"] {
  const items: SessionInput["items"] = gifts.map((g) => ({
    name: oneLine(`Piñata for ${shortName(g.recipient.name)} — ${g.recipient.city}, ${g.recipient.province}`).slice(0, 200),
    description: `${g.summary.title} · ${arrivalPhrase(g.summary.arrives, !!g.summary.carrierLabel).replace(/^A/, "a")} · ${
      carrierLabel(g.carrier, g.summary)
    }${g.discount_cents > 0 ? ` · ${g.summary.discountLabel || "discount"} applied` : ""}`.slice(0, 400),
    cents: g.merch_cents + g.shipping_cents - g.discount_cents,
  }));
  if (cart.tax_cents > 0) {
    items.push({
      name: "Sales tax",
      description: "Worked out for each delivery address",
      cents: cart.tax_cents,
    });
  }
  return items;
}

/**
 * How a body's SKU is spelled for Paper — the ONE place that decides it.
 *
 * The store's SKUs for two-word bodies contain a space ("CUSTOM-PINK
 * UNICORN"). Paper's updated contract (docs/overnight/intake-orders.md,
 * "SKU and body style") takes the store's own spelling, so that is what is
 * sent: Paper then files the piñata exactly as a Shopify order of the same
 * body. ("hyphen" — "CUSTOM-PINK-UNICORN" — is kept for the record; Paper
 * reads it as the same body only because bodyStyle says so.)
 */
export const PAPER_SKU_SPELLING: "hyphen" | "store" = "store";

export function paperSkuFor(
  styleId: string,
  /** The hub's style: its `sku` (order-core customSkuFor). */
  style?: { sku?: unknown } | null,
  spelling: "hyphen" | "store" = PAPER_SKU_SPELLING,
): { sku: string; bodyStyle: string } {
  const storeSku = customSkuFor(styleId, style); // "CUSTOM-PINK UNICORN"
  // The body is the hub's SKU without "CUSTOM-" ("PINK UNICORN", "GRAD"):
  // Paper builds its list of bodies the same way from the same catalog
  // field, so bodyStyle and SKU always name the same body. The hub's `name`
  // ("Pink Uni") is for display only and is not sent.
  const body = storeSku.replace(/^CUSTOM-/, "").trim().slice(0, 40);
  return {
    sku: spelling === "store" ? storeSku : `CUSTOM-${body.replace(/[^A-Za-z0-9+_.]+/g, "-")}`,
    bodyStyle: body,
  };
}

/** One gift as Paper Next takes it: only the contract's fields. */
export function paperUnit(o: {
  gift: PricedGift;
  tax: GiftTax;
  off: GiftDiscount;
  world: World;
  giftRef: string;
  artSha256: string | null;
}): PaperUnit {
  const { gift, tax, off } = o;
  const l = gift.line;
  const a = l.address;
  const { sku, bodyStyle } = paperSkuFor(l.styleId, o.world.ctx.styleById.get(l.styleId));
  // Only a number the recipient's saved address already carries. Nobody is
  // asked for one: Paper puts the company number on a FedEx label without.
  const phone = phoneOk(a.phone) ? a.phone.trim() : "";
  return {
    unitRef: o.giftRef,
    sku,
    bodyStyle,
    fillings: [l.filling],
    addOns: l.addons.map((x) => x.label),
    // the fingerprint worked out from the file itself (lib/multi/art-hash)
    art: { frontUrl: l.frontGraphic, hash: o.artSha256 },
    // Paper refuses C0 control characters; a message keeps line breaks and tabs.
    message: l.message.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ""),
    recipient: {
      name: oneLine(a.name),
      address1: oneLine(a.address1),
      ...(a.address2 ? { address2: oneLine(a.address2) } : {}),
      city: oneLine(a.city),
      state: a.province,
      // "787011234" and "78701-1234" are the same ZIP+4; send the usual form
      zip: /^\d{9}$/.test(a.zip) ? `${a.zip.slice(0, 5)}-${a.zip.slice(5)}` : a.zip,
      country: "US",
      ...(phone ? { phone } : {}),
    },
    requestedDate: l.deliveryDate,
    carrier: gift.carrier,
    // The same titles Shopify orders carry: Paper reads the speed off them.
    // A FedEx piñata switched to Priority (PO box / military) says so.
    shippingTitle: gift.priority
      ? `USPS Priority Mail — not a guaranteed delivery date${
          gift.shippingCents > 0 && off.shippingCents === gift.shippingCents ? " — free shipping" : ""
        }`
      : shippingTitle({
      carrier: gift.carrier,
      guaranteeCents: o.world.ctx.guaranteeCents,
      guaranteedUnits: l.guaranteed ? 1 : 0,
      freeShip: gift.shippingCents > 0 && off.shippingCents === gift.shippingCents,
    }),
    // before the discount; discountCents says what came off
    priceCents: gift.merchCents,
    shippingCents: gift.shippingCents,
    taxCents: tax.taxCents,
    discountCents: off.totalCents,
  };
}

/** One gift's Shopify order, decided now. (The Shopify route — an unused
 *  second implementation; see lib/multi/deliver.) Prices are AFTER the
 *  discount: the order then adds up to what Stripe charged. */
export function frozenOrder(o: {
  gift: PricedGift;
  tax: GiftTax;
  off: GiftDiscount;
  codes: string[];
  world: World;
  variants: Map<string, VariantInfo>;
  reqHost: string;
  flow: string;
  cartRef: string;
  giftRef: string;
  position: number;
  count: number;
  analytics: unknown;
}): FrozenOrder {
  const { gift, tax, off, world } = o;
  const { ctx } = world;
  const l = gift.line;
  const a = l.address;
  const variantTag = variantTagFor(ctx.variant, o.reqHost);
  const shipNet = gift.shippingCents - off.shippingCents;
  const pinata = o.variants.get(customSkuFor(l.styleId, ctx.styleById.get(l.styleId)))!;
  return {
    // "builder" keeps these orders in the builder's channel everywhere tags
    // are read; the group reference finds the cart's orders together; the
    // piñata's own reference is how a retry finds an order already made.
    tags: ["builder", ...(variantTag ? [variantTag] : []), MULTI_TAG, o.cartRef, o.giftRef],
    customAttributes: [
      ...storefrontAttributes({
        reqHost: o.reqHost,
        flow: o.flow,
        variant: ctx.variant,
        catalogAsOf: world.catalog.asOf,
      }),
      ...analyticsAttributes(o.analytics),
      // The group reference — as attributes and a tag, never the order
      // NOTE (Paper prints the note as the message when a line has none).
      { key: "_groupRef", value: o.cartRef },
      { key: "_groupPiece", value: `${o.position} of ${o.count}` },
      ...(off.totalCents > 0 ? [{ key: "_discountCodes", value: o.codes.join(", ") }] : []),
    ],
    shippingAddress: {
      ...splitRecipientName(a.name),
      address1: a.address1,
      address2: a.address2 || null,
      city: a.city,
      provinceCode: a.province,
      zip: a.zip,
      countryCode: "US",
      phone: a.phone || null,
    },
    lineItems: [
      {
        variantId: pinata.id,
        quantity: 1,
        cents: gift.unitCents - (off.lines[0] ?? 0),
        requiresShipping: pinata.requiresShipping,
        // Exactly the properties a single-recipient order's line carries.
        properties: lineAttributes(l, { uspsOffered: ctx.uspsOffered, carrier: gift.carrier }).map(
          ({ key, value }) => ({ name: key, value }),
        ),
        taxLines: tax.lines[0].taxLines,
      },
      ...l.addons.map((addon, i) => {
        const v = o.variants.get(addon.sku!)!;
        return {
          variantId: v.id,
          quantity: 1,
          cents: addon.priceCents - (off.lines[i + 1] ?? 0),
          requiresShipping: v.requiresShipping,
          properties: [],
          taxLines: tax.lines[i + 1].taxLines,
        };
      }),
    ],
    shippingLine: {
      title: shippingTitle({
        carrier: gift.carrier,
        guaranteeCents: ctx.guaranteeCents,
        guaranteedUnits: l.guaranteed ? 1 : 0,
        freeShip: gift.shippingCents > 0 && shipNet === 0,
      }),
      cents: shipNet,
      taxLines: tax.shipping.taxLines,
    },
    totalCents: gift.merchCents + gift.shippingCents - off.totalCents + tax.taxCents,
  };
}

/** Today's date where the workshop is (Central time), YYYY-MM-DD. */
const centralToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());

/** What to tell the buyer when the workshop would not take a piñata as it
 *  is. These are rules the cart page already checks; reaching one here
 *  means the page and the workshop disagree, so it is logged loudly. */
function unitRefusal(field: string): string {
  if (field.endsWith("recipient.phone")) return "FedEx delivery isn't available just now — choose USPS, or try again later. Nothing was charged.";
  if (field.includes("recipient.")) return "One of the addresses can't go on a shipping label as it is — check it and try again.";
  if (field.includes("art.")) return "We couldn't get one of the designs ready just now — nothing was charged. Please try again in a minute.";
  if (field.endsWith("requestedDate")) return "One of the delivery dates is no longer available — pick another date.";
  if (field.startsWith("buyer.email")) return "That email address can't be used for an order — check it and try again.";
  return "One of the piñatas can't be ordered as it is just now — nothing was charged. Please try again, or contact us.";
}

/** Google's click id, as the browser read it from Google's own cookie. */
function clickId(raw: unknown): { gclid?: string } {
  const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>).gclid : undefined;
  return typeof v === "string" && /^[\w-]{10,200}$/.test(v) ? { gclid: v } : {};
}

function clientInfo(ip?: string, ua?: string): { clientIp?: string; clientUa?: string } {
  const goodIp = typeof ip === "string" && /^[0-9a-fA-F.:]{3,45}$/.test(ip) ? ip : "";
  const goodUa = typeof ua === "string" ? ua.replace(/[\u0000-\u001f]/g, "").slice(0, 400) : "";
  return { ...(goodIp ? { clientIp: goodIp } : {}), ...(goodUa ? { clientUa: goodUa } : {}) };
}

/** The next cart number ("MA-1001"). A number taken by a cart that then
 *  isn't opened is simply skipped. */
async function nextRef(db: Db): Promise<string> {
  const seq = (await db.query<{ n: string | number }>("select nextval('builder_multi_ref_seq') as n")).rows[0].n;
  return `${refPrefix()}-${seq}`;
}

/** A code's last use was taken by someone else between pricing and saving. */
class CodeTaken extends Error {
  constructor(readonly code: string) {
    super(`code ${code} used up`);
  }
}

const fail = (status: number, code: string, error: string, extra: Partial<StartResult> = {}): StartResult =>
  ({ ok: false, status, code, error, ...extra }) as StartResult;

async function openSession(db: Db, cart: CartRow, origin: string): Promise<StartResult> {
  const gifts = await giftsOf(db, cart.id);
  // Counted from when the cart was saved, not from now: a retry of this
  // call must send Stripe exactly the same request (same key, same page).
  const expiresAt = Math.floor(new Date(cart.created_at).getTime() / 1000) + SESSION_MINUTES * 60;
  try {
    const session = await stripe().createSession({
      cartId: cart.id,
      ref: cart.ref,
      email: cart.buyer_email,
      kind: cart.kind,
      saveCard: cart.save_card,
      successUrl: `${origin}/send/thanks?c=${cart.token}`,
      // A single cart came from the regular checkout: going back closes
      // this page and takes the buyer to their cart, whose next checkout is
      // Shopify's (lib/multi/single-share: gift cards, Shop Pay, PayPal).
      cancelUrl: cart.kind === "single" ? `${origin}/api/multi/single-back?c=${cart.token}` : `${origin}/send?back=1`,
      expiresAt,
      items: sessionItems(cart, gifts),
    });
    if (!session.url || session.amount_total !== cart.total_cents) {
      // The page must charge exactly the saved total, or nobody pays.
      console.error(
        `multi: session ${session.id} total ${session.amount_total} ≠ cart ${cart.ref} total ${cart.total_cents}`,
      );
      return fail(502, "payment_unavailable", "We couldn't open the payment page just now — nothing was charged. Please try again.");
    }
    await db.query(
      `update builder_multi_carts
          set stripe_session_id = $2, stripe_session_url = $3, stripe_expires_at = $4, updated_at = $5
        where id = $1 and stripe_session_id is null`,
      [cart.id, session.id, session.url, new Date(session.expires_at * 1000).toISOString(), nowIso()],
    );
    return { ok: true, url: session.url, token: cart.token, ref: cart.ref };
  } catch (e) {
    console.error(`multi: checkout session for ${cart.ref} failed: ${e instanceof Error ? e.message : e}`);
    return fail(502, "payment_unavailable", "We couldn't open the payment page just now — nothing was charged. Please try again.");
  }
}

/** A retry of a key we've already seen. Only ever hands back the SAME
 *  payment page for the SAME total the buyer is looking at; anything else
 *  sends the browser round again with a new key, which prices afresh. */
async function resume(
  db: Db,
  cart: CartRow,
  hash: string,
  origin: string,
  expectedTotalCents: number,
): Promise<StartResult> {
  if (cart.status === "paid") {
    return fail(409, "already_paid", "This order is already paid.", { token: cart.token });
  }
  if (cart.content_hash !== hash || cart.total_cents !== expectedTotalCents) {
    return fail(409, "cart_changed", "Your cart changed — review the total and try again.");
  }
  if (cart.status === "expired") {
    return fail(409, "expired", "That payment page has closed — review the total and try again.");
  }
  if (!cart.stripe_session_id) {
    if (Date.now() - new Date(cart.created_at).getTime() > UNOPENED_CART_MS) {
      await db.query(
        `update builder_multi_carts set status = 'expired', updated_at = $2
          where id = $1 and status = 'awaiting_payment' and stripe_session_id is null`,
        [cart.id, nowIso()],
      );
      await releaseCodes(db, cart.id);
      return fail(409, "expired", "That took too long — review the total and try again.");
    }
    return openSession(db, cart, origin);
  }
  const stillOpen =
    cart.stripe_session_url &&
    cart.stripe_expires_at &&
    new Date(cart.stripe_expires_at).getTime() - Date.now() > 2 * 60_000;
  return stillOpen
    ? { ok: true, url: cart.stripe_session_url!, token: cart.token, ref: cart.ref }
    : fail(409, "expired", "That payment page has closed — review the total and try again.");
}

/**
 * Close the payment page of the cart this one replaces, so the buyer can't
 * pay both. If that page was in fact already paid, say so instead of
 * starting a second payment.
 */
async function retire(db: Db, token: string): Promise<StartResult | null> {
  const old = await cartByToken(db, token);
  if (!old) return null;
  if (old.status === "paid") {
    return fail(409, "already_paid", "Your earlier order is already paid.", { token: old.token });
  }
  if (old.status !== "awaiting_payment") return null;
  if (!old.stripe_session_id) {
    // Saved, but its payment page was never opened: close it for good, so a
    // late retry of its key can't open one.
    await db.query(
      `update builder_multi_carts set status = 'expired', updated_at = $2
        where id = $1 and status = 'awaiting_payment' and stripe_session_id is null`,
      [old.id, nowIso()],
    );
    await releaseCodes(db, old.id);
    return null;
  }
  try {
    await stripe().expireSession(old.stripe_session_id);
  } catch {
    // Stripe refuses to expire a page that is no longer open — find out
    // why. Anything short of a clear answer stops here: a second payment
    // page is never opened while the first might still take money.
    const unsure = fail(502, "payment_unavailable", "We couldn't update your earlier payment page — nothing was charged. Please try again in a minute.");
    let s;
    try {
      s = await stripe().retrieveSession(old.stripe_session_id);
    } catch {
      return unsure;
    }
    if (s.payment_status === "paid" || s.status === "complete") {
      return fail(409, "already_paid", "Your earlier order is already paid.", { token: old.token });
    }
    if (s.status !== "expired") return unsure;
  }
  await db.query(
    `update builder_multi_carts set status = 'expired', updated_at = $2 where id = $1 and status = 'awaiting_payment'`,
    [old.id, nowIso()],
  );
  await releaseCodes(db, old.id);
  await logEvent(db, { cartId: old.id, actor: "buyer", action: "replaced" });
  return null;
}

/**
 * `opts.fulfillment` is where the cart goes after payment. Every caller in
 * the app uses the default, Paper Next; "shopify" exists for the unused
 * second implementation and its tests (lib/multi/deliver).
 */
export async function startMultiCheckout(
  db: Db,
  input: StartInput,
  opts: {
    fulfillment?: Fulfillment;
    /** A one-piñata cart sent here by the share setting (lib/multi/
     *  single-share) from the regular checkout: the email may be left for
     *  Stripe's page to ask, and there is no total on the buyer's screen to
     *  compare (the regular checkout shows none either: Stripe's page shows
     *  the total, tax included, before anything is paid). */
    single?: { draw: number };
  } = {},
): Promise<StartResult> {
  const fulfillment: Fulfillment = opts.fulfillment ?? "paper";
  const single = opts.single ?? null;
  const email = typeof input.email === "string" ? input.email.trim().slice(0, 120) : "";
  if (single ? email !== "" && !EMAIL_RE.test(email) : !email || !EMAIL_RE.test(email)) {
    return fail(400, "email", "Enter your email — your receipt and shipping updates go there.");
  }
  if (!CLIENT_KEY_RE.test(String(input.clientKey ?? ""))) {
    return fail(400, "bad_request", "We couldn't read your cart — refresh the page and try again.");
  }
  const bad = giftsProblem(input.gifts);
  if (bad) return fail(400, "bad_request", bad);

  if (!single && (!Number.isInteger(input.expectedTotalCents) || input.expectedTotalCents <= 0)) {
    return fail(400, "bad_request", "We couldn't read your total — refresh the page and try again.");
  }
  const codes = cleanCodes(input.discountCodes);
  // Nobody is asked for a phone (the owner's rule): FedEx labels carry the
  // company number Paper holds. A number a client still sends is ignored.
  const optIn = input.marketingOptIn === true;
  const hash = contentHash(input.gifts, email, codes, optIn);
  const seen = await cartByClientKey(db, input.clientKey);
  if (seen) return resume(db, seen, hash, input.origin, input.expectedTotalCents);

  const world = await loadWorld(input.reqHost, input.previewVariant);
  if ("error" in world) return fail(world.status, "unavailable", world.error);

  // The cart this one replaces (the buyer came back from Stripe and changed
  // something): its code holds are this buyer's own, and are released when
  // it is closed below — they must not count against the new cart.
  const replaced =
    input.replacesToken && TOKEN_RE.test(input.replacesToken) ? await cartByToken(db, input.replacesToken) : null;
  const exceptCartId = replaced && replaced.status !== "paid" ? replaced.id : null;

  // The codes, asked from the hub NOW — never the cart page's preview —
  // WITHOUT the buyer's email: nothing answered before the total matches
  // may depend on whose email was typed (it would tell anyone whether an
  // address has used a code). "Once per customer" is checked further down.
  const described = await describeCodes(codes, { db, exceptCartId });
  const taxDown = () =>
    fail(503, "tax_unavailable", "We couldn't work out sales tax just now — nothing was charged. Please try again in a minute.");
  // (no address = an internal caller: the site-wide ceiling only, as on the page)
  const visitor = (input.clientIp ?? "").trim() || null;

  // First the price the cart page showed: remembered tax answers (held to
  // the same per-visitor and site-wide limits as the page). A total that
  // doesn't match stops here, before any paid Stripe Tax call.
  let shown: Awaited<ReturnType<typeof quoteCart>>;
  try {
    shown = await quoteCart(input.gifts, world, (r) => quotedGiftTax(db, r, Date.now(), visitor ? { visitor } : {}), { sent: codes, described });
  } catch (e) {
    if (!(e instanceof TaxUnavailable)) throw e;
    console.error(`multi: tax unavailable at checkout: ${e.message}`);
    return taxDown();
  }
  if (!shown.quote.ready || shown.quote.totalCents === null || shown.quote.taxCents === null) {
    return fail(400, "not_ready", "Some piñatas need a look before you can pay.", { quote: shown.quote });
  }
  if (!single && shown.quote.totalCents !== input.expectedTotalCents) {
    return fail(409, "total_changed", "The total changed since you last looked — check the new total, then pay.", { quote: shown.quote });
  }

  let result: Awaited<ReturnType<typeof quoteCart>>;
  try {
    // Then tax asked afresh, one calculation per piñata (each is recorded
    // once, after payment), on the prices after the discount — counted
    // against the same limits as new answers on the cart page.
    await freshTaxAllowed(db, visitor, input.gifts.length);
    result = await quoteCart(input.gifts, world, freshGiftTax, { sent: codes, described });
  } catch (e) {
    if (!(e instanceof TaxUnavailable)) throw e;
    console.error(`multi: tax unavailable at checkout: ${e.message}`);
    return taxDown();
  }
  const { quote } = result;
  if (!quote.ready || quote.totalCents === null || quote.taxCents === null) {
    return fail(400, "not_ready", "Some piñatas need a look before you can pay.", { quote });
  }
  if (!single && quote.totalCents !== input.expectedTotalCents) {
    // The cart page showed a remembered tax answer that no longer holds:
    // forget it, so the page shows today's from now on.
    await forgetQuotedTax(
      db,
      (result.priced as PricedGift[]).map((g, i) => taxRequest(g, result.discounts[i])),
    );
    return fail(409, "total_changed", "The total changed since you last looked — check the new total, then pay.", { quote });
  }
  // Now, with the total agreed: may THIS buyer use each code ("once per
  // customer")? One sentence whatever the reason, and no per-code notes.
  if (email && quote.codes.some((c) => c.cents > 0)) {
    const mine = await describeCodes(codes, { db, email, exceptCartId });
    const ok = new Set(mine.rules.map((r) => r.code));
    if (quote.codes.some((c) => c.cents > 0 && !ok.has(c.code))) {
      return fail(409, "code_refused", CODE_REFUSED);
    }
  }
  if (quote.totalCents < MIN_TOTAL_CENTS) {
    return fail(400, "not_ready", "This order is too small to pay for online — remove the discount code to continue.", { quote });
  }
  // A single cart's code that this path doesn't take goes to the regular
  // checkout instead (Shopify may take it), never silently dropped.
  if (single && quote.codes.some((c) => c.cents <= 0)) {
    return fail(400, "code_not_taken", "A discount code doesn't apply here.", { quote });
  }
  const priced = result.priced as PricedGift[];
  const taxes = result.taxes as GiftTax[];
  const offs = result.discounts;
  // The owner's rule: a piñata switched to Priority is paid for only once
  // the buyer has said OK to it (the cart page's pop-up), for this address.
  const confirmed = new Set(
    Array.isArray(input.priorityConfirmed) ? input.priorityConfirmed.filter((x): x is string => typeof x === "string") : [],
  );
  const unconfirmed = priced.find((g) => g.priority && !confirmed.has(g.id));
  if (unconfirmed) {
    return fail(
      409,
      "priority_unconfirmed",
      `${oneLine(unconfirmed.line.address.name)}'s piñata will ship by USPS Priority Mail — confirm that, then pay.`,
      { quote, giftId: unconfirmed.id },
    );
  }
  const usedCodes = quote.codes.filter((c) => c.cents > 0);

  // Everything fulfillment will need must be in hand BEFORE any money moves:
  // an order that can't be made must never be paid for.
  let variants = new Map<string, VariantInfo>();
  // (Paper only) the catalog's rules, and the cart's number once taken for
  // the dry run
  let contractOpts: ContractOpts = {};
  let cartRef: string | null = null;
  const hashes = new Map<string, string>();
  if (fulfillment === "shopify") {
    const addonSkus = [...new Set(priced.flatMap((g) => g.line.addons.map((a) => a.sku).filter((s): s is string => !!s)))];
    const found = await shopifyOrders().variantsBySku(addonSkus);
    if (!found) {
      return fail(502, "store_unreachable", "Checkout couldn't reach our store just now — nothing was charged. Please try again in a minute.");
    }
    variants = found;
    for (const g of priced) {
      const missing =
        !variants.has(customSkuFor(g.line.styleId, world.ctx.styleById.get(g.line.styleId))) || g.line.addons.some((a) => !a.sku || !variants.has(a.sku));
      if (missing) {
        console.error(`multi: no Shopify variant for ${customSkuFor(g.line.styleId, world.ctx.styleById.get(g.line.styleId))} or one of its add-ons`);
        return fail(502, "style_unavailable", `Checkout is temporarily unavailable for the ${g.line.styleName} piñata — try again in a minute.`);
      }
    }
  } else {
    // What Paper takes right now (lib/multi/paper-catalog).
    const catalog = await paperCatalog();
    // FedEx makes no label without a phone number, and nobody is asked for
    // one: the label carries the company number Paper holds. FedEx goes
    // only while the catalog says that number is set — not when it says it
    // isn't, nor when it can't be read. Otherwise refuse FedEx (USPS
    // offered) and tell staff. (Unreadable: the body check is left to the
    // dry run below.)
    const noFedex = fedexOff(catalog);
    if (noFedex && priced.some((g) => g.carrier === "fedex")) {
      await fedexOffAlert(noFedex);
      return fail(400, "fedex_unavailable", fedexUnavailableText(world.ctx.uspsOffered), { quote });
    }
    contractOpts = { fedexNeedsPhone: noFedex === "no_number", ...(catalog ? { bodies: catalog.bodies } : {}) };
    if (priced.some((g) => g.carrier === "fedex")) await fedexLabelPhoneAlert(catalog);
    // A body Paper would refuse — one its list (the hub's names) lacks, or
    // one whose hub name and SKU name different bodies: the paid cart would
    // be refused. Refuse it here and tell staff what disagrees.
    for (const g of priced) {
      const { sku, bodyStyle } = paperSkuFor(g.line.styleId, world.ctx.styleById.get(g.line.styleId));
      const why = bodyProblem(catalog, sku, bodyStyle);
      if (!why) continue;
      await bodyProblemAlert(why, sku, bodyStyle, catalog?.bodies ?? null);
      return fail(503, "style_unavailable", `The ${g.line.styleName} piñata can't be ordered just now — nothing was charged. Remove it, or try again later.`, { quote });
    }
    // Paper copies every design file as it takes the order, and refuses the
    // whole paid cart if one is missing, too big, not a picture, or doesn't
    // match its fingerprint. So each file is fetched and fingerprinted HERE
    // first (once; remembered by address) — lib/multi/art-hash.
    for (const g of priced) {
      const url = g.line.frontGraphic;
      if (hashes.has(url)) continue;
      const sha = await artHash(db, url);
      if (!sha) {
        console.error("multi: a design's print file couldn't be fetched and fingerprinted");
        return fail(502, "art_unavailable", "We couldn't get one of the designs ready just now — nothing was charged. Please try again in a minute.");
      }
      if (g.line.frontGraphicSha256 && g.line.frontGraphicSha256 !== sha) {
        // The file isn't the one that was saved with this design.
        console.error("multi: a design's print file no longer matches the fingerprint saved with it");
        return fail(409, "art_unavailable", `One of the designs needs saving again — edit that piñata, open Edit graphic, press "Use this design", then try again.`);
      }
      hashes.set(url, sha);
    }
    // Every piñata, exactly as it will be sent, against every rule the
    // workshop applies (lib/multi/paper-contract) — a cart it would refuse
    // is never charged.
    const today = centralToday();
    // The cart's own number, taken now: the dry run below checks it is free
    // at Paper, and the piñatas are checked under their real refs.
    cartRef = await nextRef(db);
    const units: PaperUnit[] = [];
    for (let i = 0; i < priced.length; i++) {
      const g = priced[i];
      const draft = paperUnit({
        gift: g, tax: taxes[i], off: offs[i], world, giftRef: `${cartRef}-${i + 1}`,
        artSha256: hashes.get(g.line.frontGraphic) ?? null,
      });
      const p = unitProblem(draft, `units[${i}]`, today, contractOpts);
      if (p) {
        console.error(`multi: piñata ${i + 1} would be refused by Paper at ${p.field}: ${p.error}`);
        return fail(400, "not_ready", unitRefusal(p.field), { quote });
      }
      units.push(draft);
    }
    // …and the order around them (buyer, payment, discount), as it will be
    // sent — with stand-ins for what only exists after payment.
    const usedNow = quote.codes.filter((c) => c.cents > 0);
    const draftBody: PaperIntakeBody = {
      channel: "builder-multi",
      reference: cartRef,
      placedAt: new Date().toISOString(),
      // (a single cart's email may only arrive with the payment: a stand-in
      // of the right shape for this check)
      buyer: {
        name: (email || PENDING_EMAIL).slice(0, 120),
        email: email || PENDING_EMAIL,
        ...(paperSendsOptIn() ? { marketingOptIn: optIn } : {}),
      },
      payment: { provider: "stripe", paymentIntentId: "pi_pending", paidCents: quote.totalCents, currency: "usd" },
      discount: quote.discountCents > 0 ? { code: usedNow.map((c) => c.code).join(",").slice(0, 80), cents: quote.discountCents } : null,
      units,
    };
    const whole = intakeProblem(draftBody, { key: "mc_pending", today, nowMs: Date.now(), ...contractOpts });
    if (whole) {
      console.error(`multi: the order would be refused by Paper at ${whole.field}: ${whole.error}`);
      return fail(400, "not_ready", unitRefusal(whole.field), { quote });
    }
    // Last, Paper itself: its dry run runs every check of the real call
    // that needs nothing fetched or stored, and stores nothing. Anything
    // but "ok" means nothing is charged.
    const dry = await paper().dryRun(draftBody);
    if (!dry.ok) {
      console.error(`multi: Paper's dry run said no${dry.field ? ` at ${dry.field}` : ""}: ${dry.error}`);
      // What the builder holds about Paper may be out of date: ask afresh next time.
      forgetPaperCatalog();
      if (dry.refused) {
        // Paper refused what the builder's own copy of its rules let through:
        // the two disagree, and a person should know.
        await alertStaff(`ma-paper-dryrun-${centralToday()}-${(dry.field ?? "x").replace(/[^\w.]/g, "")}`.slice(0, 120), "Group orders: Paper refused a cart the builder thought fine", [
          // (field and status only: Paper's own wording could repeat a recipient's details)
          `Paper's dry run refused a group cart before payment (HTTP ${dry.status ?? "?"}${dry.field ? `, at ${dry.field}` : ""}).`,
          "Nothing was charged. The builder's copy of Paper's rules (src/lib/multi/paper-contract.ts) and Paper disagree.",
        ]);
        return fail(400, "not_ready", unitRefusal(dry.field ?? "(body)"), { quote });
      }
      return fail(503, "paper_unavailable", "We couldn't confirm your order with our workshop just now — nothing was charged. Please try again in a minute.");
    }
  }

  // Close the payment page this cart replaces BEFORE opening another: the
  // buyer must never have two pages that can both take money.
  if (input.replacesToken && TOKEN_RE.test(input.replacesToken)) {
    const stop = await retire(db, input.replacesToken);
    if (stop) return stop;
  }

  if (!cartRef) cartRef = await nextRef(db);
  const cartId = newId("mc");
  const token = newToken();
  const now = nowIso();
  const ids = Object.fromEntries(analyticsAttributes(input.analytics).map((a) => [a.key, a.value]));
  const analytics: CartAnalytics = {
    ...(ids._phDistinctId ? { phDistinctId: ids._phDistinctId } : {}),
    ...(ids._phSessionId ? { phSessionId: ids._phSessionId } : {}),
    flow: input.flow,
    variant: world.ctx.variant.name,
    tiers: input.gifts.map((g) => graphicTier(g.graphic) ?? "library"),
    addonGifts: priced.filter((g) => g.line.addons.length > 0).length,
    shipOffCents: offs.reduce((s, o) => s + o.shippingCents, 0),
    ...(ids._fbp ? { fbp: ids._fbp } : {}),
    ...(ids._fbc ? { fbc: ids._fbc } : {}),
    ...clickId(input.analytics),
    ...(keepClientInfo() ? clientInfo(input.clientIp, input.clientUa) : {}),
    ...(single ? { payPath: "stripe" as const, payDraw: single.draw } : {}),
  };
  const discountLabel = usedCodes.length ? `Discount (${usedCodes.map((c) => c.code).join(", ")})` : "";
  try {
    await db.tx(async (tx) => {
      await tx.query(
        `insert into builder_multi_carts
           (id, ref, token, client_key, content_hash, fulfillment, status, host, buyer_email,
            merch_cents, shipping_cents, discount_cents, discount_codes, tax_cents, total_cents,
            analytics, created_at, updated_at, buyer_phone, marketing_opt_in, send_opt_in, kind, pay_draw, save_card)
         values ($1, $2, $3, $4, $5, $6, 'awaiting_payment', $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $16, $17, $18, $19, $20, $21, $22)`,
        [cartId, cartRef, token, input.clientKey, hash, fulfillment, input.reqHost || "unknown-host", email,
          quote.merchCents, quote.shippingCents, quote.discountCents, usedCodes.map((c) => c.code).join(","),
          quote.taxCents, quote.totalCents, JSON.stringify(analytics), now, null, optIn, paperSendsOptIn(),
          single ? "single" : "group", single ? single.draw : null, saveCardForChanges()],
      );
      for (let i = 0; i < priced.length; i++) {
        const gift = priced[i];
        const tax = taxes[i];
        const off = offs[i];
        const giftRef = `${cartRef}-${i + 1}`;
        const frozen: FrozenInput =
          fulfillment === "shopify"
            ? {
                kind: "shopify",
                order: frozenOrder({
                  gift, tax, off, world, variants,
                  codes: usedCodes.map((c) => c.code),
                  reqHost: input.reqHost,
                  flow: input.flow,
                  cartRef, giftRef,
                  position: i + 1,
                  count: priced.length,
                  analytics: input.analytics,
                }),
              }
            : {
                kind: "paper",
                unit: paperUnit({
                  gift, tax, off, world, giftRef,
                  artSha256: hashes.get(gift.line.frontGraphic) ?? null,
                }),
              };
        const summary: GiftSummary = {
          title: gift.line.title,
          arrives: gift.arrives,
          rows: gift.rows,
          discountLabel: off.totalCents > 0 ? discountLabel : "",
          taxLabel: tax.label,
          message: gift.line.message,
          ...(gift.priority ? { carrierLabel: PRIORITY_LABEL, notice: gift.notice } : {}),
        };
        await tx.query(
          `insert into builder_multi_gifts
             (id, cart_id, position, ref, recipient, summary, carrier, delivery_date,
              merch_cents, shipping_cents, discount_cents, tax_cents, total_cents, tax, order_input,
              created_at, updated_at)
           values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $16)`,
          [newId("mg"), cartId, i + 1, giftRef, JSON.stringify(gift.line.address), JSON.stringify(summary),
            gift.carrier, gift.line.deliveryDate, gift.merchCents, gift.shippingCents, off.totalCents,
            tax.taxCents, gift.merchCents + gift.shippingCents - off.totalCents + tax.taxCents,
            JSON.stringify(tax), JSON.stringify(frozen), now],
        );
      }
      // The builder's own record of code uses: held while the page is open,
      // counted once paid (Shopify's counters never see this cart).
      // Checked again and taken in ONE step, under a lock on the code, so two
      // buyers paying at the same moment can't both take its last use.
      // (Codes in a fixed order, so two buyers with the same two codes can
      // never wait on each other's locks.)
      for (const c of [...usedCodes].sort((a, b) => a.code.localeCompare(b.code))) {
        await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`builder-multi-code:${c.code}`]);
        const limits = described.limits[c.code];
        if (limits && (limits.usageLimit !== null || limits.oncePerCustomer)) {
          const taken = await usesOf(tx, c.code, email.toLowerCase(), Date.now(), exceptCartId);
          if (
            (limits.usageLimit !== null && limits.timesUsed + taken.all >= limits.usageLimit) ||
            (limits.oncePerCustomer && taken.mine > 0)
          ) {
            throw new CodeTaken(c.code);
          }
        }
        await tx.query(
          `insert into builder_multi_redemptions (code, cart_id, buyer_email, cents, status, at)
           values ($1, $2, $3, $4, 'held', $5)`,
          [c.code, cartId, email.toLowerCase(), c.cents, now],
        );
      }
    });
  } catch (e) {
    if (e instanceof CodeTaken) {
      // No half-made quote: pressing Pay again re-prices the cart with the
      // code's real answer (and the new total).
      return fail(409, "code_taken", CODE_REFUSED);
    }
    // Two requests with the same key raced: the other one made the cart.
    const other = await cartByClientKey(db, input.clientKey);
    if (other) return resume(db, other, hash, input.origin, input.expectedTotalCents);
    throw e;
  }
  await logEvent(db, {
    cartId,
    actor: "buyer",
    action: "checkout_started",
    detail: {
      gifts: priced.length,
      totalCents: quote.totalCents,
      taxCents: quote.taxCents,
      discountCents: quote.discountCents,
      codes: usedCodes.map((c) => c.code),
    },
  });
  const cart = (await cartByClientKey(db, input.clientKey))!;
  return openSession(db, cart, input.origin);
}

/**
 * Close the payment page of an earlier, unpaid cart — when the buyer leaves
 * the group path (one piñata left: it goes to the regular checkout). The
 * same rule as replacing a cart: a page that might still take money is
 * never left open. Answers "already paid" if it turned out to be paid.
 */
export async function releaseCart(db: Db, token: string): Promise<StartResult | { ok: true; released: true }> {
  if (!TOKEN_RE.test(token)) return { ok: true, released: true };
  const stop = await retire(db, token);
  return stop ?? { ok: true, released: true };
}
