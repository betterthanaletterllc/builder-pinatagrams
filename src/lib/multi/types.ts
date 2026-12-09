import type { Carrier } from "../delivery";
import type { DeliveryAddress, GraphicChoice } from "../flow";

/**
 * Several recipients in one cart: the words used everywhere.
 *
 *   cart — everything the buyer pays for at once (one Stripe payment);
 *   gift — ONE piñata going to ONE person on ONE day by ONE carrier, with
 *          its own message. Two piñatas for the same person are two gifts.
 *          After payment each gift is one unit in Paper Next (or, on the
 *          Shopify route, one Shopify order), so nothing ever has to be
 *          split.
 */

/** The most piñatas one several-recipient cart takes. Bigger sends belong
 *  on the corporate portal (15+ is its bulk pricing). */
export const MULTI_MAX_GIFTS = 20;

/** A gift as the browser sends it: a SELECTION, never a price. */
export type GiftInput = {
  id: string;
  styleId: string;
  styleName?: string;
  graphic: GraphicChoice;
  message: string;
  filling: string;
  addons?: string[];
  deliveryDate: string; // YYYY-MM-DD
  carrier?: Carrier;
  guaranteed?: boolean;
  address: DeliveryAddress;
};

export type PriceRow = { label: string; cents: number };

/** One tax line as Shopify records it: a name, a rate, an amount. */
export type TaxLine = { title: string; rate: string; cents: number };

/** What Stripe Tax said about one delivery address. */
export type GiftTax = {
  calculationId: string | null;
  taxCents: number;
  /** Tax on each priced line, in the order the lines were sent. */
  lines: { reference: string; cents: number; taxLines: TaxLine[] }[];
  shipping: { cents: number; taxLines: TaxLine[] };
  /** "TX: 8.25%" for display; "" when no tax is collected there. */
  label: string;
  /** True when the business collects no tax at this address (no
   *  registration in that state). */
  notCollecting: boolean;
};

/** A discount code as the cart shows it: what it took off, or why not. */
export type CodeLine = { code: string; cents: number; note: string };

/** A gift, priced. `problems` non-empty = it can't be bought as it stands. */
export type GiftQuote = {
  id: string;
  problems: { code: string; message: string }[];
  title: string;
  carrier: Carrier;
  /** "Thu, Dec 17" (FedEx) or "Dec 15 – Dec 19" (USPS window). */
  arrives: string;
  rows: PriceRow[];
  merchCents: number;
  shippingCents: number;
  /** What discount codes take off this gift (its piñata and its delivery). */
  discountCents: number;
  /** null = not worked out (the gift has problems, or tax wasn't asked). */
  taxCents: number | null;
  taxLabel: string;
  totalCents: number | null;
  /** Something the buyer must know about this piñata (e.g. it goes by USPS
   *  Priority because FedEx can't deliver to its address). "" = nothing. */
  notice: string;
};

export type CartQuote = {
  gifts: GiftQuote[];
  merchCents: number;
  shippingCents: number;
  discountCents: number;
  /** One line per code sent: its saving, or why it doesn't apply. */
  codes: CodeLine[];
  taxCents: number | null;
  totalCents: number | null;
  /** Every gift is buyable and every tax is known. */
  ready: boolean;
};

export type CartStatus = "awaiting_payment" | "paid" | "expired";
export type ShopifyStatus = "pending" | "creating" | "created" | "unknown" | "failed" | "canceled";

export type CartRow = {
  id: string;
  ref: string;
  token: string;
  client_key: string;
  content_hash: string;
  fulfillment: "paper" | "shopify";
  status: CartStatus;
  needs_review: string | null;
  host: string;
  buyer_email: string;
  buyer_name: string | null;
  buyer_phone: string | null;
  /** The buyer ticked the marketing opt-in on /send (null: not asked). */
  marketing_opt_in: boolean | null;
  /** Decided at Pay: this cart's Paper order carries buyer.marketingOptIn. */
  send_opt_in: boolean;
  /** Server-side purchase conversions (lib/multi/conversions). */
  meta_capi: "none" | "sending" | "sent" | "skipped" | "failed";
  meta_capi_at: Date | string | null;
  google_ads: "none" | "sending" | "sent" | "skipped" | "failed";
  google_ads_at: Date | string | null;
  merch_cents: number;
  shipping_cents: number;
  discount_cents: number;
  discount_codes: string;
  tax_cents: number;
  total_cents: number;
  stripe_session_id: string | null;
  stripe_session_url: string | null;
  stripe_expires_at: Date | null;
  stripe_payment_intent: string | null;
  paid_cents: number | null;
  paid_at: Date | null;
  livemode: boolean | null;
  paper_order_id: string | null;
  analytics: CartAnalytics;
  /** 'single': a one-piñata cart sent to this path by the share setting
   *  (lib/multi/single-share); 'group': a cart from /send. */
  kind: "group" | "single";
  /** The visitor's draw (0–9999) that put a single cart here. */
  pay_draw: number | null;
  /** Stripe's page saved the card for later changes (decided at Pay). */
  save_card: boolean;
  stripe_customer: string | null;
  stripe_payment_method: string | null;
  paid_event: "none" | "sending" | "sent";
  paid_event_at: Date | string | null;
  shipping_checked_at: Date | string | null;
  receipt_status: "none" | "sending" | "sent" | "failed";
  receipt_attempts: number;
  receipt_claimed_at: Date | null;
  receipt_sent_at: Date | null;
  receipt_error: string | null;
  created_at: Date;
  updated_at: Date;
};

/** What the paid-order analytics event needs, saved with the cart. */
export type CartAnalytics = {
  phDistinctId?: string;
  phSessionId?: string;
  flow?: string;
  /** The part of the discount that came off delivery, cents. */
  shipOffCents?: number;
  variant?: string;
  /** classic | library | custom, one per gift. */
  tiers?: string[];
  addonGifts?: number;
  /** For server-side conversions (lib/multi/conversions): Meta's browser
   *  ids, Google's click id, and — only while Meta's switch is on — the
   *  buyer's IP and browser at Pay. */
  fbp?: string;
  fbc?: string;
  gclid?: string;
  clientIp?: string;
  clientUa?: string;
  /** Single piñatas (phase 3): the path this cart took and the visitor's
   *  draw, so analytics can compare the two paths. */
  payPath?: "stripe";
  payDraw?: number;
};

/** What the buyer saw for a gift — kept for the receipt and the pages. */
export type GiftSummary = {
  title: string;
  arrives: string;
  rows: PriceRow[];
  /** What codes took off this gift ("" label when nothing). */
  discountLabel: string;
  taxLabel: string;
  message: string;
  /** How it travels, in words, when not the plain carrier ("USPS Priority Mail"). */
  carrierLabel?: string;
  /** What the buyer was told about how it travels. */
  notice?: string;
};

export type GiftRow = {
  id: string;
  cart_id: string;
  position: number;
  ref: string;
  recipient: DeliveryAddress;
  summary: GiftSummary;
  carrier: Carrier;
  delivery_date: string; // YYYY-MM-DD
  merch_cents: number;
  shipping_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  tax: GiftTax;
  order_input: FrozenInput;
  order_status: ShopifyStatus;
  order_attempts: number;
  order_claimed_at: Date | null;
  order_error: string | null;
  order_id: string | null;
  order_name: string | null;
  ship_day: string | null;
  tracking_carrier: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  shipped_at: Date | null;
  shipped_mail: "none" | "sending" | "sent" | "failed";
  carrier_changed_at: string | null;
  carrier_mail: "none" | "sending" | "sent" | "failed";
  carrier_mail_at: string | null;
  carrier_mail_first_at: string | null;
  shipped_mails: number;
  mailed_tracking: string | null;
  shipped_mail_first_at: Date | string | null;
  shipped_mail_hold: string | null;
  shipped_mail_resends: number;
  /** What Paper said when asked to cancel this unit (null = never asked). */
  paper_cancel: "cancelled" | "too_late" | "paper_decides" | null;
  /** What Paper last said about this unit (its GET status). */
  paper_status: string | null;
  refund_claimed_at: Date | string | null;
  shipped_mail_at: Date | null;
  tax_txn_status: "none" | "recorded" | "failed";
  tax_txn_attempts: number;
  tax_txn_claimed_at: Date | string | null;
  tax_txn_id: string | null;
  tax_txn_error: string | null;
  tax_reversal_id: string | null;
  refund_status: "none" | "started" | "refunded";
  refund_step: string | null;
  refund_reason: string | null;
  refund_by: string | null;
  refund_started_at: Date | null;
  refund_cents: number | null;
  /** The Paper refund request (eventId) that claimed this refund, if any. */
  refund_event_id: string | null;
  /** Refunds Stripe reported as failed (the next uses a new Stripe key). */
  refund_attempts: number;
  stripe_refund_id: string | null;
  refund_error: string | null;
  created_at: Date;
  updated_at: Date;
};

/**
 * One piñata as Paper Next takes it (POST /api/intake/orders, the shape
 * agreed in docs/overnight/HANDOFF.md). priceCents and shippingCents are
 * BEFORE the discount; discountCents is what codes took off this unit.
 */
export type PaperUnit = {
  unitRef: string;
  sku: string;
  bodyStyle: string;
  fillings: string[];
  addOns: string[];
  art: { frontUrl: string; hash: string | null; insideUrl?: string; insideHash?: string };
  /** (`recipient.company` is in Paper's contract; the cart has no such field.) */
  message: string;
  recipient: {
    name: string;
    address1: string;
    address2?: string;
    city: string;
    state: string;
    zip: string;
    country: "US";
    phone?: string;
  };
  requestedDate: string;
  carrier: "usps" | "fedex";
  shippingTitle: string;
  priceCents: number;
  shippingCents: number;
  taxCents: number;
  discountCents: number;
};

/** What fulfillment is sent for one gift, decided at payment time and
 *  stored as-is: what is handed over later (even days later, after a retry)
 *  is what the buyer paid for, whatever the catalog says by then. */
export type FrozenInput = { kind: "paper"; unit: PaperUnit } | { kind: "shopify"; order: FrozenOrder };

/** One gift's Shopify order (the Shopify route). */
export type FrozenOrder = {
  tags: string[];
  customAttributes: { key: string; value: string }[];
  shippingAddress: {
    firstName?: string;
    lastName: string;
    address1: string;
    address2: string | null;
    city: string;
    provinceCode: string;
    zip: string;
    countryCode: "US";
    phone: string | null;
  };
  lineItems: {
    variantId: string;
    quantity: number;
    cents: number; // unit price
    requiresShipping: boolean;
    properties: { name: string; value: string }[];
    taxLines: TaxLine[];
  }[];
  shippingLine: { title: string; cents: number; taxLines: TaxLine[] };
  totalCents: number;
};
