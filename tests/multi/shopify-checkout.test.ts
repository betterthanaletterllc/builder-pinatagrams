import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { giftsOf } from "@/lib/multi/store";
import type { CartRow, FrozenOrder, GiftInput, GiftRow } from "@/lib/multi/types";
import { ADDRESS_B, catalog, CUSTOM_GRAPHIC, line, NOW, USPS_DATE } from "../helpers/fixtures";
import { newWorld, runCheckout } from "../helpers/harness";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * THE SHOPIFY ROUTE — NOT WIRED IN (see shopify-after-payment.test.ts):
 * what one piñata's Shopify order would be, decided at payment time.
 */

let db: Db;
let pg: PGlite;
let f: Fakes;
beforeAll(async () => {
  ({ db, pg } = await freshDb());
});
beforeEach(async () => {
  await wipe(pg);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  f = await install({ variant: "version-b" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder2.pinatagrams.com";
const TWO: GiftInput[] = [
  gift({ id: "a", carrier: "fedex" }), // 3699 + 1000 + tax 388 = 5087
  gift({ id: "b", carrier: "usps", deliveryDate: USPS_DATE, address: ADDRESS_B }), // 3699 + 650 + 0 = 4349
];
const TWO_TOTAL = 5087 + 4349;

const start = (over: Partial<StartInput> = {}) =>
  startMultiCheckout(db, {
    gifts: TWO,
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: TWO_TOTAL,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    ...over,
  }, { fulfillment: "shopify" });

/** The Shopify order saved for a gift. */
const so = (g: GiftRow): FrozenOrder => {
  if (g.order_input.kind !== "shopify") throw new Error("expected the Shopify route");
  return g.order_input.order;
};

const carts = async () => (await db.query<CartRow>("select * from builder_multi_carts order by created_at, ref")).rows;

describe("(unwired Shopify route) the Shopify order decided at payment time", () => {
  it("carries EXACTLY the line properties a single-recipient order carries", async () => {
    // The same three piñatas, once through today's checkout (one address,
    // one draft order) and once as gifts.
    const picks = [
      { id: "p1", addons: ["double-candy"], carrier: "fedex" as const },
      { id: "p2", graphic: CUSTOM_GRAPHIC, styleId: "pink-uni", filling: "Dog Treats", carrier: "fedex" as const },
      { id: "p3", message: "", carrier: "fedex" as const },
    ];
    const single = await runCheckout(newWorld({ variant: "version-b" }), { lines: picks.map((p) => line(p)) }, { host: HOST });
    const draft = single.draftInputs[0] as {
      lineItems: { variantId: string; customAttributes?: { key: string; value: string }[]; priceOverride: { amount: string } }[];
      shippingLine: { title: string };
      tags: string[];
      customAttributes: { key: string; value: string }[];
    };
    // the shared hub as the one-person checkout sees it ("Pink Uni"), to compare the two
    f = await install({ variant: "version-b", bodyStyles: catalog("version-b").bodyStyles });
    const gifts = picks.map((p) => gift(p));
    const { quoteCart, loadWorld } = await import("@/lib/multi/quote");
    const { freshGiftTax } = await import("@/lib/multi/tax");
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error();
    const q = await quoteCart(gifts, w, freshGiftTax);
    const r = await start({ gifts, expectedTotalCents: q.quote.totalCents! });
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    const rows = await giftsOf(db, cart.id);
    const draftPinatas = draft.lineItems.filter((l) => l.customAttributes);
    rows.forEach((g, i) => {
      const mine = so(g).lineItems[0];
      expect(mine.properties.map((p) => ({ key: p.name, value: p.value }))).toEqual(draftPinatas[i].customAttributes);
      expect(mine.variantId).toBe(draftPinatas[i].variantId);
      expect((mine.cents / 100).toFixed(2)).toBe(draftPinatas[i].priceOverride.amount);
      expect(so(g).shippingLine.title).toBe(draft.shippingLine.title);
    });
    // the order-level rails, minus the draft-only nonce, plus the group reference
    expect(so(rows[0]).customAttributes).toEqual([
      ...draft.customAttributes.filter((a) => a.key !== "_builderNonce"),
      { key: "_groupRef", value: "MA-1001" },
      { key: "_groupPiece", value: "1 of 3" },
    ]);
    expect(so(rows[0]).tags).toEqual([...draft.tags, "multi-address", "MA-1001", "MA-1001-1"]);
    // the add-on is its own line on its own piñata's order, with its own tax
    expect(so(rows[0]).lineItems).toHaveLength(2);
    expect(so(rows[0]).lineItems[1]).toMatchObject({ variantId: "gid://shopify/ProductVariant/2001", cents: 499, requiresShipping: false, properties: [] });
    expect(so(rows[1]).lineItems).toHaveLength(1);
  });

  it("adds up: lines + shipping + every tax line = the piñata's total = what Stripe charges for it", async () => {
    const r = await start({
      gifts: [gift({ id: "a", addons: ["double-candy"] }), TWO[1]],
      expectedTotalCents: 3699 + 499 + 1000 + (305 + 41 + 83) + 4349,
    });
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    let sum = 0;
    for (const g of await giftsOf(db, cart.id)) {
      const o = so(g);
      const lines = o.lineItems.reduce((s, l) => s + l.cents * l.quantity, 0);
      const tax = [...o.lineItems.flatMap((l) => l.taxLines), ...o.shippingLine.taxLines].reduce((s, t) => s + t.cents, 0);
      expect(lines).toBe(g.merch_cents);
      expect(o.shippingLine.cents).toBe(g.shipping_cents);
      expect(tax).toBe(g.tax_cents);
      expect(o.totalCents).toBe(lines + o.shippingLine.cents + tax);
      expect(o.totalCents).toBe(g.total_cents);
      sum += o.totalCents;
    }
    expect(sum).toBe(cart.total_cents);
    expect([...f.stripe.sessions.values()][0].amount_total).toBe(sum);
  });

  it("ships to the recipient, by state code, with a one-word name as the last name", async () => {
    const r = await start();
    if (!r.ok) throw new Error();
    const [cart] = await carts();
    const [a, b] = await giftsOf(db, cart.id);
    expect(so(a).shippingAddress).toEqual({
      firstName: "Sam", lastName: "Rivera", address1: "100 Example St", address2: null,
      city: "Austin", provinceCode: "TX", zip: "78701", countryCode: "US", phone: null,
    });
    expect(so(b).shippingAddress).toMatchObject({ lastName: "Grandma", address2: "Apt 4", provinceCode: "OK" });
    expect(so(b).shippingAddress).not.toHaveProperty("firstName");
    expect(so(a).shippingLine.title).toBe("Guaranteed delivery on your selected dates");
    expect(so(b).shippingLine.title).toBe("USPS First Class — arrives around your selected dates");
  });
});

describe("(unwired Shopify route) before any money moves", () => {
  it("takes no payment when the store can't be reached", async () => {
    f.shopify.unreachable = true;
    expect(await start()).toMatchObject({ ok: false, status: 502, code: "store_unreachable" });
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("a discount code lowers the order's own prices, so the order adds up to what Stripe charged", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    // 10% of 7398 = 740 → 370 each; Texas tax on 3329 + 1000 = 275 + 83
    const r = await start({ discountCodes: ["SAVE10"], expectedTotalCents: 3329 + 1000 + 358 + 3329 + 650 });
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    for (const g of await giftsOf(db, cart.id)) {
      const o = so(g);
      const tax = [...o.lineItems.flatMap((l) => l.taxLines), ...o.shippingLine.taxLines].reduce((t, x) => t + x.cents, 0);
      expect(o.lineItems[0].cents).toBe(3329);
      expect(o.lineItems[0].cents + o.shippingLine.cents + tax).toBe(g.total_cents);
      expect(o.customAttributes).toContainEqual({ key: "_discountCodes", value: "SAVE10" });
    }
  });
});
