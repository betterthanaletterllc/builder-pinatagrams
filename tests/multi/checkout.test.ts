import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { contentHash, startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, CUSTOM_GRAPHIC, line, NOW, USPS_DATE } from "../helpers/fixtures";
import { newWorld, runCheckout } from "../helpers/harness";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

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
  });

const carts = async () => (await db.query<CartRow>("select * from builder_multi_carts order by created_at, ref")).rows;

describe("Pay", () => {
  it("saves the cart, opens ONE Stripe page for exactly the total, and creates nothing in Shopify", async () => {
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    expect(r.ref).toBe("MA-1001");
    expect(r.url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const [cart] = await carts();
    expect(cart).toMatchObject({
      status: "awaiting_payment",
      buyer_email: "buyer@example.com",
      merch_cents: 7398,
      shipping_cents: 1650,
      tax_cents: 388,
      total_cents: TWO_TOTAL,
      host: HOST,
    });
    const session = [...f.stripe.sessions.values()][0];
    expect(session.amount_total).toBe(TWO_TOTAL);
    expect(session.input.items).toEqual([
      { name: "Piñata for Sam R. — Austin, TX", description: "Happy Birthday Confetti — Googly · arrives Tue, Dec 15 · FedEx", cents: 4699 },
      { name: "Piñata for Grandma — Tulsa, OK", description: "Happy Birthday Confetti — Googly · arrives Dec 15 – Dec 19 · USPS First Class", cents: 4349 },
      { name: "Sales tax", description: "Worked out for each delivery address", cents: 388 },
    ]);
    expect(session.input.successUrl).toBe(`https://${HOST}/send/thanks?c=${cart.token}`);
    expect(session.input.email).toBe("buyer@example.com");
    // an hour, not Stripe's default day
    expect(session.input.expiresAt).toBe(NOW.getTime() / 1000 + 3600);
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
    const gifts = await giftsOf(db, cart.id);
    expect(gifts.map((g) => [g.ref, g.carrier, g.delivery_date, g.total_cents, g.shopify_status])).toEqual([
      ["MA-1001-1", "fedex", "2026-12-15", 5087, "pending"],
      ["MA-1001-2", "usps", "2026-12-17", 4349, "pending"],
    ]);
  });

  it("pressing Pay twice (same key) makes one cart and one page", async () => {
    const key = clientKey();
    const [a, b] = await Promise.all([start({ clientKey: key }), start({ clientKey: key })]);
    const c = await start({ clientKey: key });
    for (const r of [a, b, c]) expect(r.ok).toBe(true);
    expect(new Set([a, b, c].map((r) => (r.ok ? r.url : "")))).toHaveProperty("size", 1);
    expect(await carts()).toHaveLength(1);
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("a retry after Stripe failed to open the page reuses the saved cart", async () => {
    const key = clientKey();
    f.stripe.down = true;
    // tax needs Stripe too: with Stripe fully down nothing is saved at all
    const down = await start({ clientKey: key });
    expect(down).toMatchObject({ ok: false, status: 503, code: "tax_unavailable" });
    expect(await carts()).toHaveLength(0);
    // tax answers, then the page can't be opened
    f.stripe.down = false;
    const createSession = f.stripe.createSession.bind(f.stripe);
    f.stripe.createSession = async () => {
      throw new Error("boom");
    };
    expect(await start({ clientKey: key })).toMatchObject({ ok: false, status: 502, code: "payment_unavailable" });
    expect(await carts()).toHaveLength(1);
    f.stripe.createSession = createSession;
    const again = await start({ clientKey: key });
    expect(again.ok).toBe(true);
    expect(await carts()).toHaveLength(1);
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("the same key with a different cart is refused (no silent re-pricing)", async () => {
    const key = clientKey();
    await start({ clientKey: key });
    const r = await start({ clientKey: key, gifts: [TWO[0]], expectedTotalCents: 5087 });
    expect(r).toMatchObject({ ok: false, status: 409, code: "cart_changed" });
    expect(await carts()).toHaveLength(1);
  });

  it("refuses to charge a total the buyer wasn't shown, and says the new one", async () => {
    const r = await start({ expectedTotalCents: TWO_TOTAL - 100 });
    expect(r).toMatchObject({ ok: false, status: 409, code: "total_changed" });
    if (r.ok) throw new Error();
    expect(r.quote?.totalCents).toBe(TWO_TOTAL);
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("refuses a cart with a problem, a bad email, too many piñatas, a bad total", async () => {
    expect(await start({ gifts: [TWO[0], gift({ id: "x", styleId: "camo" })] })).toMatchObject({ status: 400, code: "not_ready" });
    expect(await start({ email: "nope" })).toMatchObject({ status: 400, code: "email" });
    expect(await start({ email: "" })).toMatchObject({ status: 400, code: "email" });
    expect(await start({ gifts: [] })).toMatchObject({ status: 400, code: "bad_request" });
    expect(await start({ gifts: Array.from({ length: 21 }, (_, i) => gift({ id: `g${i}` })) })).toMatchObject({ status: 400, code: "bad_request" });
    expect(await start({ expectedTotalCents: 12.5 })).toMatchObject({ status: 400, code: "bad_request" });
    expect(await start({ clientKey: "short" })).toMatchObject({ status: 400, code: "bad_request" });
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("takes no payment when the store can't be reached or a product is missing", async () => {
    f.shopify.unreachable = true;
    expect(await start()).toMatchObject({ ok: false, status: 502, code: "store_unreachable" });
    f.shopify.unreachable = false;
    const r = await start({ gifts: [gift({ id: "s", styleId: "standard", addons: ["double-candy"] })], expectedTotalCents: 1 });
    // (wrong total is caught first; with the right one the add-on resolves)
    expect(r).toMatchObject({ code: "total_changed" });
    expect(await carts()).toHaveLength(0);
  });

  it("a changed cart closes the page it replaces before opening a new one", async () => {
    const first = await start();
    if (!first.ok) throw new Error();
    const second = await start({ gifts: [TWO[0]], expectedTotalCents: 5087, replacesToken: first.token });
    expect(second.ok).toBe(true);
    const [old, fresh] = await carts();
    expect(old.status).toBe("expired");
    expect(fresh.status).toBe("awaiting_payment");
    expect([...f.stripe.sessions.values()].map((s) => s.status)).toEqual(["expired", "open"]);
  });

  it("if the page being replaced was in fact paid, no second payment is opened", async () => {
    const first = await start();
    if (!first.ok) throw new Error();
    f.stripe.pay([...f.stripe.sessions.keys()][0]);
    const second = await start({ gifts: [TWO[0]], expectedTotalCents: 5087, replacesToken: first.token });
    expect(second).toMatchObject({ ok: false, status: 409, code: "already_paid", token: first.token });
    expect(f.stripe.sessions.size).toBe(1);
    expect(await carts()).toHaveLength(1);
  });

  it("if the old page can't be confirmed closed, no second page is opened", async () => {
    const first = await start();
    if (!first.ok) throw new Error();
    f.stripe.expireSession = async () => {
      throw new Error("network");
    };
    const second = await start({ gifts: [TWO[0]], expectedTotalCents: 5087, replacesToken: first.token });
    expect(second).toMatchObject({ ok: false, status: 502, code: "payment_unavailable" });
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("each piñata gets its own Stripe Tax calculation, even two to the same address", async () => {
    const twins = [gift({ id: "t1" }), gift({ id: "t2" })];
    const r = await start({ gifts: twins, expectedTotalCents: 5087 * 2 });
    expect(r.ok).toBe(true);
    const [cart] = await carts();
    const ids = (await giftsOf(db, cart.id)).map((g) => g.tax.calculationId);
    expect(new Set(ids).size).toBe(2);
  });

  it("the cart's hash follows what would be charged or sent, not display fields", () => {
    const h = contentHash(TWO, "Buyer@Example.com");
    expect(contentHash(TWO, "buyer@example.com ")).toBe(h);
    expect(contentHash([{ ...TWO[0], styleName: "whatever" }, TWO[1]], "buyer@example.com")).toBe(h);
    expect(contentHash([{ ...TWO[0], message: "changed" }, TWO[1]], "buyer@example.com")).not.toBe(h);
    expect(contentHash([{ ...TWO[0], address: { ...ADDRESS_A, zip: "78702" } }, TWO[1]], "buyer@example.com")).not.toBe(h);
    expect(contentHash([{ ...TWO[0], carrier: "usps" }, TWO[1]], "buyer@example.com")).not.toBe(h);
    expect(contentHash([TWO[1], TWO[0]], "buyer@example.com")).not.toBe(h);
  });
});

describe("the Shopify order decided at payment time", () => {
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
    f = await install({ variant: "version-b" });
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
      const mine = g.order_input.lineItems[0];
      expect(mine.properties.map((p) => ({ key: p.name, value: p.value }))).toEqual(draftPinatas[i].customAttributes);
      expect(mine.variantId).toBe(draftPinatas[i].variantId);
      expect((mine.cents / 100).toFixed(2)).toBe(draftPinatas[i].priceOverride.amount);
      expect(g.order_input.shippingLine.title).toBe(draft.shippingLine.title);
    });
    // the order-level rails, minus the draft-only nonce, plus the group reference
    expect(rows[0].order_input.customAttributes).toEqual([
      ...draft.customAttributes.filter((a) => a.key !== "_builderNonce"),
      { key: "_groupRef", value: "MA-1001" },
      { key: "_groupPiece", value: "1 of 3" },
    ]);
    expect(rows[0].order_input.tags).toEqual([...draft.tags, "multi-address", "MA-1001", "MA-1001-1"]);
    // the add-on is its own line on its own piñata's order, with its own tax
    expect(rows[0].order_input.lineItems).toHaveLength(2);
    expect(rows[0].order_input.lineItems[1]).toMatchObject({ variantId: "gid://shopify/ProductVariant/2001", cents: 499, requiresShipping: false, properties: [] });
    expect(rows[1].order_input.lineItems).toHaveLength(1);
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
      const o = g.order_input;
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
    expect(a.order_input.shippingAddress).toEqual({
      firstName: "Sam", lastName: "Rivera", address1: "100 Example St", address2: null,
      city: "Austin", provinceCode: "TX", zip: "78701", countryCode: "US", phone: null,
    });
    expect(b.order_input.shippingAddress).toMatchObject({ lastName: "Grandma", address2: "Apt 4", provinceCode: "OK" });
    expect(b.order_input.shippingAddress).not.toHaveProperty("firstName");
    expect(a.order_input.shippingLine.title).toBe("Guaranteed delivery on your selected dates");
    expect(b.order_input.shippingLine.title).toBe("USPS First Class — arrives around your selected dates");
  });
});
