import type { Carrier } from "../delivery";
import type { DeliveryAddress, GraphicChoice } from "../flow";

/**
 * Several recipients in one cart: the words used everywhere.
 *
 *   cart — everything the buyer pays for at once (one Stripe payment);
 *   gift — ONE piñata going to ONE person on ONE day by ONE carrier, with
 *          its own message. Two piñatas for the same person are two gifts.
 *          After payment each gift becomes exactly one Shopify order, so
 *          nothing ever has to be split.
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
  /** null = not worked out (the gift has problems, or tax wasn't asked). */
  taxCents: number | null;
  taxLabel: string;
  totalCents: number | null;
};

export type CartQuote = {
  gifts: GiftQuote[];
  merchCents: number;
  shippingCents: number;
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
  status: CartStatus;
  needs_review: string | null;
  host: string;
  buyer_email: string;
  buyer_name: string | null;
  merch_cents: number;
  shipping_cents: number;
  tax_cents: number;
  total_cents: number;
  stripe_session_id: string | null;
  stripe_session_url: string | null;
  stripe_expires_at: Date | null;
  stripe_payment_intent: string | null;
  paid_cents: number | null;
  paid_at: Date | null;
  livemode: boolean | null;
  receipt_status: "none" | "sending" | "sent" | "failed";
  receipt_attempts: number;
  receipt_claimed_at: Date | null;
  receipt_sent_at: Date | null;
  receipt_error: string | null;
  created_at: Date;
  updated_at: Date;
};

/** What the buyer saw for a gift — kept for the receipt and the pages. */
export type GiftSummary = {
  title: string;
  arrives: string;
  rows: PriceRow[];
  taxLabel: string;
  message: string;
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
  tax_cents: number;
  total_cents: number;
  tax: GiftTax;
  order_input: FrozenOrder;
  shopify_status: ShopifyStatus;
  shopify_attempts: number;
  shopify_claimed_at: Date | null;
  shopify_error: string | null;
  shopify_order_id: string | null;
  shopify_order_name: string | null;
  tax_txn_status: "none" | "recorded" | "failed";
  tax_txn_attempts: number;
  tax_txn_id: string | null;
  tax_txn_error: string | null;
  tax_reversal_id: string | null;
  refund_status: "none" | "started" | "refunded";
  refund_step: string | null;
  refund_reason: string | null;
  refund_by: string | null;
  refund_started_at: Date | null;
  refund_cents: number | null;
  stripe_refund_id: string | null;
  refund_error: string | null;
  created_at: Date;
  updated_at: Date;
};

/**
 * One gift's Shopify order, decided at payment time and stored as-is: the
 * order that is created later (even days later, after a retry) is the one
 * the buyer paid for, whatever the catalog says by then.
 */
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
