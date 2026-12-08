import { CUSTOM_PRODUCT_GID } from "../order-core";
import { shopifyCreds, shopifyGraphql, type GqlResponse } from "../shopify";
import type { FrozenOrder, TaxLine } from "./types";

/**
 * Shopify, for carts paid through Stripe: create one already-paid order per
 * piñata, find an order by its piñata's tag, and cancel / record a refund.
 *
 * The single-recipient checkout makes DRAFT orders and Shopify takes the
 * money. Here the money is already in (Stripe), so the order is created
 * directly, marked paid, with the tax Stripe worked out written on its
 * lines. Shopify does not compute tax, send a confirmation email or touch
 * the card for these orders: it records what it is given.
 *
 * Needs the `write_orders` scope on the builder's Shopify app (plus the
 * `read_orders` and `read_products` it already uses).
 *
 * Nothing here has run against a real store — see docs/overnight/REPORT.md,
 * "before you turn this on".
 */

/** The payment gateway name written on the order's transaction. */
export const MULTI_GATEWAY = "Stripe (builder group order)";
/** Tag on every order from a several-recipient cart. */
export const MULTI_TAG = "multi-address";

const money = (cents: number) => ({
  shopMoney: { amount: (cents / 100).toFixed(2), currencyCode: "USD" },
});
const taxLines = (lines: TaxLine[]) =>
  lines.map((t) => ({ title: t.title, rate: t.rate, priceSet: money(t.cents) }));

export type Buyer = { email: string; name: string | null };
export type Payment = { paymentIntent: string; livemode: boolean };

/** The `orderCreate` variables for one gift. Pure. */
export function orderCreateVariables(o: FrozenOrder, buyer: Buyer, pay: Payment) {
  const [first, ...rest] = (buyer.name ?? "").trim().split(/\s+/).filter(Boolean);
  const test = !pay.livemode;
  return {
    order: {
      currency: "USD",
      email: buyer.email,
      // The BUYER is the customer; the recipient is only the ship-to.
      customer: {
        toUpsert: {
          email: buyer.email,
          ...(first && rest.length ? { firstName: first, lastName: rest.join(" ") } : {}),
          ...(first && !rest.length ? { lastName: first } : {}),
        },
      },
      financialStatus: "PAID",
      // A Stripe TEST payment makes a Shopify TEST order.
      ...(test ? { test: true } : {}),
      tags: test ? [...o.tags, "multi-test"] : o.tags,
      customAttributes: [
        ...o.customAttributes,
        { key: "_stripePaymentIntent", value: pay.paymentIntent },
      ],
      shippingAddress: o.shippingAddress,
      lineItems: o.lineItems.map((l) => ({
        variantId: l.variantId,
        quantity: l.quantity,
        priceSet: money(l.cents),
        requiresShipping: l.requiresShipping,
        ...(l.properties.length ? { properties: l.properties } : {}),
        ...(l.taxLines.length ? { taxLines: taxLines(l.taxLines) } : {}),
      })),
      shippingLines: [
        {
          title: o.shippingLine.title,
          priceSet: money(o.shippingLine.cents),
          ...(o.shippingLine.taxLines.length ? { taxLines: taxLines(o.shippingLine.taxLines) } : {}),
        },
      ],
      transactions: [
        {
          kind: "SALE",
          status: "SUCCESS",
          gateway: MULTI_GATEWAY,
          authorizationCode: pay.paymentIntent,
          amountSet: money(o.totalCents),
          ...(test ? { test: true } : {}),
        },
      ],
    },
    options: {
      // One receipt for the whole cart goes out from the builder instead of
      // one Shopify confirmation per order.
      sendReceipt: false,
      sendFulfillmentReceipt: false,
      // Count the sale against stock like any paid order would; the money
      // is already taken, so a stock rule must not refuse it.
      inventoryBehaviour: "DECREMENT_IGNORING_POLICY",
    },
  };
}

export type CreatedOrder = { id: string; name: string };

/** definite = Shopify said no and made nothing; unknown = it may have. */
export type CreateOutcome =
  | { ok: true; order: CreatedOrder }
  | { ok: false; definite: boolean; error: string };

export type OrderState = {
  id: string;
  name: string;
  cancelled: boolean;
  /** Any part of it has shipped. */
  shipped: boolean;
  lineItems: { id: string; quantity: number }[];
  saleTransactionId: string | null;
  refundedCents: number;
};

export type VariantInfo = { id: string; requiresShipping: boolean };

export type ShopifyOrdersPort = {
  /** CUSTOM-{BODY} and add-on variants by SKU; null = Shopify unreachable. */
  variantsBySku(addonSkus: string[]): Promise<Map<string, VariantInfo> | null>;
  createOrder(vars: ReturnType<typeof orderCreateVariables>): Promise<CreateOutcome>;
  /** The order carrying this tag, if Shopify has one. Throws if unreachable. */
  findByTag(tag: string): Promise<CreatedOrder | null>;
  orderState(orderId: string): Promise<OrderState | null>;
  cancelOrder(orderId: string, staffNote: string): Promise<{ ok: true } | { ok: false; error: string }>;
  recordRefund(
    state: OrderState,
    cents: number,
    note: string,
    key: string,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const failed = (r: GqlResponse<unknown>) => r.status !== 200 || !!r.errors;
const logFail = (what: string, r: GqlResponse<unknown>) =>
  console.error(`multi: ${what} failed (HTTP ${r.status})`, JSON.stringify(r.body));

function creds() {
  const c = shopifyCreds();
  if (!c) throw new Error("Shopify credentials are not configured");
  return c;
}

const cents = (amount: unknown) => Math.round(Number(amount) * 100) || 0;

export const realShopifyOrders: ShopifyOrdersPort = {
  async variantsBySku(addonSkus) {
    try {
      const out = new Map<string, VariantInfo>();
      const r = await shopifyGraphql<{
        product: {
          variants: {
            nodes: { id: string; sku: string | null; inventoryItem: { requiresShipping: boolean } | null }[];
          };
        } | null;
      }>(
        creds(),
        `query($id: ID!) {
          product(id: $id) { variants(first: 50) { nodes { id sku inventoryItem { requiresShipping } } } }
        }`,
        { id: CUSTOM_PRODUCT_GID },
      );
      if (failed(r)) {
        logFail("custom variant lookup", r);
        return null;
      }
      for (const n of r.data?.product?.variants?.nodes ?? []) {
        // A piñata always ships, whatever the product page says.
        if (n?.sku) out.set(n.sku, { id: n.id, requiresShipping: true });
      }
      for (const sku of addonSkus) {
        const a = await shopifyGraphql<{
          productVariants: {
            nodes: { id: string; sku: string | null; inventoryItem: { requiresShipping: boolean } | null }[];
          };
        }>(
          creds(),
          `query($q: String!) {
            productVariants(first: 5, query: $q) { nodes { id sku inventoryItem { requiresShipping } } }
          }`,
          { q: `sku:${JSON.stringify(sku)}` },
        );
        if (failed(a)) {
          logFail(`add-on variant lookup (${sku})`, a);
          return null;
        }
        // The query is a search; only trust an exact SKU match.
        const exact = (a.data?.productVariants?.nodes ?? []).find((n) => n?.sku === sku);
        // An add-on line "requires shipping" exactly when its product does —
        // what a draft order's line inherits today. (Paper treats add-ons
        // that don't ship as riding along with their piñata.)
        if (exact) out.set(sku, { id: exact.id, requiresShipping: exact.inventoryItem?.requiresShipping ?? false });
      }
      return out;
    } catch (e) {
      console.error(`multi: variant lookup failed: ${errText(e)}`);
      return null;
    }
  },

  async createOrder(vars) {
    let r: GqlResponse<{
      orderCreate: {
        order: { id: string; name: string } | null;
        userErrors: { field?: string[] | null; message?: string; code?: string }[];
      } | null;
    }>;
    try {
      r = await shopifyGraphql(
        creds(),
        `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
          orderCreate(order: $order, options: $options) {
            order { id name }
            userErrors { field message code }
          }
        }`,
        vars,
      );
    } catch (e) {
      // Timeout or network: Shopify may hold the order. Never assume not.
      return { ok: false, definite: false, error: `no answer from Shopify: ${errText(e)}` };
    }
    const out = r.data?.orderCreate;
    if (out?.order?.id) return { ok: true, order: { id: out.order.id, name: out.order.name } };
    logFail("orderCreate", r);
    const userErrors = out?.userErrors ?? [];
    if (r.status === 200 && userErrors.length) {
      // Shopify read the request and refused it: nothing was made.
      return {
        ok: false,
        definite: true,
        error: userErrors.map((e) => `${(e.field ?? []).join(".")}: ${e.message}`).join("; ").slice(0, 500),
      };
    }
    if (r.status >= 400 && r.status < 500 && r.status !== 429) {
      return { ok: false, definite: true, error: `Shopify refused the request (HTTP ${r.status})` };
    }
    // Anything else — a GraphQL-level error, a 5xx, a throttle — is treated
    // as "may have been created": the retry waits, then looks before it
    // creates.
    return {
      ok: false,
      definite: false,
      error: r.errors
        ? `Shopify error: ${JSON.stringify(r.errors).slice(0, 400)}`
        : `Shopify answered HTTP ${r.status}`,
    };
  },

  async findByTag(tag) {
    const r = await shopifyGraphql<{
      orders: { nodes: { id: string; name: string; tags: string[] }[] };
    }>(
      creds(),
      `query($q: String!) { orders(first: 5, query: $q) { nodes { id name tags } } }`,
      { q: `tag:${JSON.stringify(tag)}` },
    );
    if (failed(r) || !r.data) {
      logFail("order lookup by tag", r);
      throw new Error(`Shopify order lookup failed (HTTP ${r.status})`);
    }
    const hit = r.data.orders.nodes.find((n) =>
      n.tags.some((t) => t.trim().toLowerCase() === tag.toLowerCase()),
    );
    return hit ? { id: hit.id, name: hit.name } : null;
  },

  async orderState(orderId) {
    const r = await shopifyGraphql<{
      order: {
        id: string;
        name: string;
        cancelledAt: string | null;
        displayFulfillmentStatus: string;
        totalRefundedSet: { shopMoney: { amount: string } };
        lineItems: { nodes: { id: string; quantity: number }[] };
        transactions: { id: string; kind: string; status: string }[];
      } | null;
    }>(
      creds(),
      `query($id: ID!) {
        order(id: $id) {
          id name cancelledAt displayFulfillmentStatus
          totalRefundedSet { shopMoney { amount } }
          lineItems(first: 50) { nodes { id quantity } }
          transactions(first: 20) { id kind status }
        }
      }`,
      { id: orderId },
    );
    if (failed(r) || !r.data) {
      logFail("order read", r);
      throw new Error(`Shopify order read failed (HTTP ${r.status})`);
    }
    const o = r.data.order;
    if (!o) return null;
    return {
      id: o.id,
      name: o.name,
      cancelled: !!o.cancelledAt,
      shipped: !["UNFULFILLED", "OPEN", "ON_HOLD", "SCHEDULED", "REQUEST_DECLINED"].includes(
        o.displayFulfillmentStatus,
      ),
      lineItems: o.lineItems.nodes,
      saleTransactionId:
        o.transactions.find((t) => t.kind === "SALE" && t.status === "SUCCESS")?.id ?? null,
      refundedCents: cents(o.totalRefundedSet?.shopMoney?.amount),
    };
  },

  async cancelOrder(orderId, staffNote) {
    try {
      const r = await shopifyGraphql<{
        orderCancel: { orderCancelUserErrors: { message?: string }[] } | null;
      }>(
        creds(),
        // No refund here: the money came through Stripe and goes back
        // through Stripe; the refund is then RECORDED on the order.
        `mutation($orderId: ID!, $staffNote: String) {
          orderCancel(orderId: $orderId, reason: CUSTOMER, restock: true, notifyCustomer: false, staffNote: $staffNote) {
            job { id }
            orderCancelUserErrors { field message code }
          }
        }`,
        { orderId, staffNote: staffNote.slice(0, 255) },
      );
      const errs = r.data?.orderCancel?.orderCancelUserErrors ?? [];
      if (failed(r) || errs.length) {
        logFail("orderCancel", r);
        return { ok: false, error: errs.map((e) => e.message).join("; ") || `HTTP ${r.status}` };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  },

  async recordRefund(state, refundCents, note, key) {
    if (!state.saleTransactionId) {
      return { ok: false, error: "the order has no payment record to refund against" };
    }
    try {
      const r = await shopifyGraphql<{
        refundCreate: { refund: { id: string } | null; userErrors: { message?: string }[] } | null;
      }>(
        creds(),
        // The gateway is not one Shopify can reach, so this RECORDS the
        // refund on the order (books agree); Stripe moved the money.
        `mutation($input: RefundInput!, $key: String!) {
          refundCreate(input: $input) @idempotent(key: $key) {
            refund { id }
            userErrors { field message }
          }
        }`,
        {
          key,
          input: {
            orderId: state.id,
            note,
            notify: false,
            refundLineItems: state.lineItems.map((l) => ({
              lineItemId: l.id,
              quantity: l.quantity,
              restockType: "NO_RESTOCK",
            })),
            shipping: { fullRefund: true },
            transactions: [
              {
                orderId: state.id,
                parentId: state.saleTransactionId,
                amount: (refundCents / 100).toFixed(2),
                gateway: MULTI_GATEWAY,
                kind: "REFUND",
              },
            ],
          },
        },
      );
      const errs = r.data?.refundCreate?.userErrors ?? [];
      if (failed(r) || errs.length || !r.data?.refundCreate?.refund) {
        logFail("refundCreate", r);
        return { ok: false, error: errs.map((e) => e.message).join("; ") || `HTTP ${r.status}` };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  },
};

let override: ShopifyOrdersPort | null = null;
export function setShopifyOrdersForTests(p: ShopifyOrdersPort | null): void {
  override = p;
}
export function shopifyOrders(): ShopifyOrdersPort {
  return override ?? realShopifyOrders;
}
