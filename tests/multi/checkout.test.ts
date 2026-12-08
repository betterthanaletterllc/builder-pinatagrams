import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { contentHash, startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput, GiftRow, PaperUnit } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, CUSTOM_GRAPHIC, LIBRARY_GRAPHIC, NOW, SHA_A, USPS_DATE } from "../helpers/fixtures";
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

/** What Paper will be sent for a gift. */
const unit = (g: GiftRow): PaperUnit => {
  if (g.order_input.kind !== "paper") throw new Error("expected the Paper route");
  return g.order_input.unit;
};
const ledger = async () =>
  (await db.query<{ code: string; buyer_email: string; cents: number; status: string }>(
    "select code, buyer_email, cents, status from builder_multi_redemptions order by code",
  )).rows;

const carts = async () => (await db.query<CartRow>("select * from builder_multi_carts order by created_at, ref")).rows;

describe("Pay", () => {
  it("saves the cart, opens ONE Stripe page for exactly the total, and sends nothing to Paper or Shopify", async () => {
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
      discount_cents: 0,
      fulfillment: "paper",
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
    expect(f.paper.intakeCalls).toHaveLength(0);
    expect(f.shopify.createCalls).toHaveLength(0);
    expect(f.mail.sent).toHaveLength(0);
    const gifts = await giftsOf(db, cart.id);
    expect(gifts.map((g) => [g.ref, g.carrier, g.delivery_date, g.total_cents, g.order_status])).toEqual([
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

  it("takes no payment when a design's print file can't be fingerprinted for Paper", async () => {
    f.hub.artDown = true;
    expect(await start()).toMatchObject({ ok: false, status: 502, code: "art_unavailable" });
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("does not need Shopify at all", async () => {
    f.shopify.unreachable = true;
    expect((await start()).ok).toBe(true);
    expect(f.hub.shopifyCalls).toHaveLength(0);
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

describe("what Paper will be sent, decided at payment time", () => {
  it("one unit per piñata, with only the contract's fields", async () => {
    const r = await start({
      gifts: [
        gift({ id: "a", addons: ["double-candy"], address: { ...ADDRESS_A, phone: "5125550100" } }),
        TWO[1],
      ],
      expectedTotalCents: 3699 + 499 + 1000 + (305 + 41 + 83) + 4349,
    });
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    const [a, b] = await giftsOf(db, cart.id);
    expect(unit(a)).toEqual({
      unitRef: "MA-1001-1",
      sku: "CUSTOM-GOOGLY",
      bodyStyle: "googly",
      fillings: ["Candy"],
      addOns: ["Double Candy"],
      art: { frontUrl: LIBRARY_GRAPHIC.art, hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      message: "Happy birthday!\nFrom: Alex",
      recipient: { name: "Sam Rivera", address1: "100 Example St", city: "Austin", state: "TX", zip: "78701", country: "US", phone: "5125550100" },
      requestedDate: "2026-12-15",
      carrier: "fedex",
      shippingTitle: "Guaranteed delivery on your selected dates",
      priceCents: 4198,
      shippingCents: 1000,
      taxCents: 429,
      discountCents: 0,
    });
    expect(unit(b)).toMatchObject({
      unitRef: "MA-1001-2",
      addOns: [],
      recipient: { name: "Grandma", address1: "22 Sample Ave", address2: "Apt 4", city: "Tulsa", state: "OK", zip: "74103", country: "US" },
      requestedDate: "2026-12-17",
      carrier: "usps",
      shippingTitle: "USPS First Class — arrives around your selected dates",
      priceCents: 3699,
      shippingCents: 650,
      taxCents: 0,
    });
    expect(unit(b).recipient).not.toHaveProperty("phone");
    // each unit adds up to what the buyer pays for it
    for (const g of [a, b]) {
      const u = unit(g);
      expect(u.priceCents + u.shippingCents + u.taxCents - u.discountCents).toBe(g.total_cents);
    }
  });

  it("a library design's print file is fingerprinted once (sha256 of the file itself) and remembered", async () => {
    const { createHash } = await import("node:crypto");
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    const [a, b] = await giftsOf(db, cart.id);
    const expected = createHash("sha256").update(`print file at ${LIBRARY_GRAPHIC.art}`).digest("hex");
    expect(unit(a).art.hash).toBe(expected);
    expect(unit(b).art.hash).toBe(expected);
    expect(f.hub.artRequests).toEqual([LIBRARY_GRAPHIC.art]); // two piñatas, one download
    await start({ gifts: [TWO[0]], expectedTotalCents: 5087 });
    expect(f.hub.artRequests).toHaveLength(1); // remembered
  });

  it("a design made in the editor keeps the fingerprint it was saved with — nothing is downloaded", async () => {
    // version-b: 3499 + 500 custom art + 1000; Texas tax 330 + 83
    const r = await start({ gifts: [gift({ id: "c", graphic: CUSTOM_GRAPHIC, styleId: "pink-uni" })], expectedTotalCents: 3999 + 1000 + 413 });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    const [g] = await giftsOf(db, cart.id);
    expect(unit(g).art).toEqual({ frontUrl: CUSTOM_GRAPHIC.art, hash: SHA_A });
    expect(unit(g).sku).toBe("CUSTOM-PINK UNICORN");
    expect(f.hub.artRequests).toHaveLength(0);
  });
});

describe("discount codes at Pay", () => {
  const SAVE10 = { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
  const FREESHIP = { code: "FREESHIP", kind: "shipping", type: "fixed", value: 0, minSubtotalCents: 5000 };
  // 10% of 7398 = 740 → 370 off each; Texas then taxes 3329 + 1000 → 275 + 83
  const SAVE10_TOTAL = 3329 + 1000 + 358 + 3329 + 650;

  it("a code is asked from the hub again at Pay, taken off before tax, and never sent to Stripe as a coupon", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10 } });
    const r = await start({ discountCodes: [" save10 "], expectedTotalCents: SAVE10_TOTAL });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    expect(cart).toMatchObject({ merch_cents: 7398, shipping_cents: 1650, discount_cents: 740, discount_codes: "SAVE10", tax_cents: 358, total_cents: SAVE10_TOTAL });
    const [a, b] = await giftsOf(db, cart.id);
    expect([a.discount_cents, a.tax_cents, a.total_cents]).toEqual([370, 358, 4687]);
    expect([b.discount_cents, b.tax_cents, b.total_cents]).toEqual([370, 0, 3979]);
    expect(unit(a)).toMatchObject({ priceCents: 3699, shippingCents: 1000, taxCents: 358, discountCents: 370 });
    // tax was asked on the discounted price
    const calc = f.stripe.calcs.find((c) => c.id === a.tax.calculationId)!;
    expect(calc.input.lines.map((l) => l.amount)).toEqual([3329]);
    expect(calc.input.shipping.amount).toBe(1000);
    // Stripe is simply charged less: plain line items that add up, no coupon
    const session = [...f.stripe.sessions.values()][0];
    expect(session.amount_total).toBe(SAVE10_TOTAL);
    expect(session.input.items.map((i) => i.cents)).toEqual([4329, 3979, 358]);
    expect(session.input.items[0].description).toContain("Discount (SAVE10) applied");
    expect(JSON.stringify(session.input)).not.toMatch(/coupon|promotion/i);
    expect(f.hub.hubRequests.filter((u) => u.includes("/api/public/discount?code=SAVE10"))).toHaveLength(1);
    // our own ledger: held while the page is open
    expect(await ledger()).toEqual([{ code: "SAVE10", buyer_email: "buyer@example.com", cents: 740, status: "held" }]);
  });

  it("free delivery covers every piñata's delivery; with an order code too, each is recorded with its own saving", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10, FREESHIP } });
    // delivery free → Texas taxes 3329 only → 275
    const total = 3329 + 275 + 3329;
    const r = await start({ discountCodes: ["SAVE10", "FREESHIP"], expectedTotalCents: total });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    expect(cart).toMatchObject({ discount_cents: 740 + 1650, discount_codes: "SAVE10,FREESHIP", tax_cents: 275, total_cents: total });
    const [a, b] = await giftsOf(db, cart.id);
    expect(unit(a)).toMatchObject({ shippingCents: 1000, discountCents: 1370, shippingTitle: "Guaranteed delivery on your selected dates — free shipping" });
    expect(unit(b)).toMatchObject({ shippingCents: 650, discountCents: 1020 });
    expect(await ledger()).toEqual([
      { code: "FREESHIP", buyer_email: "buyer@example.com", cents: 1650, status: "held" },
      { code: "SAVE10", buyer_email: "buyer@example.com", cents: 740, status: "held" },
    ]);
  });

  it("a code that stopped being valid between the cart page and Pay is not charged for silently", async () => {
    // the buyer saw the discounted total; the hub no longer knows the code
    const r = await start({ discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toMatchObject({ ok: false, status: 409, code: "total_changed" });
    if (r.ok) throw new Error();
    expect(r.quote?.totalCents).toBe(TWO_TOTAL);
    expect(r.quote?.codes).toEqual([{ code: "SAVE10", cents: 0, note: "That code isn't valid." }]);
    expect(await carts()).toHaveLength(0);
    expect(await ledger()).toEqual([]);
  });

  it("the hub can't be asked: the code gives nothing (full price), and says so — never a guess", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10 } });
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", ((u: RequestInfo | URL, init?: RequestInit) =>
      String(u).includes("/api/public/discount") ? Promise.resolve(new Response("{}", { status: 503 })) : real(u, init)) as typeof fetch);
    const r = await start({ discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toMatchObject({ ok: false, status: 409, code: "total_changed" });
    if (r.ok) throw new Error();
    expect(r.quote?.codes[0]).toMatchObject({ code: "SAVE10", cents: 0 });
    expect(r.quote?.codes[0].note).toMatch(/couldn't check/);
  });

  it("a code that changes the cart changes the key's cart: same key + different codes is refused", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10 } });
    const key = clientKey();
    expect((await start({ clientKey: key })).ok).toBe(true);
    expect(await start({ clientKey: key, discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL })).toMatchObject({ ok: false, code: "cart_changed" });
    expect(contentHash(TWO, "buyer@example.com", ["SAVE10"])).not.toBe(contentHash(TWO, "buyer@example.com"));
  });

  it("a once-per-customer code is refused for an email that has already used it on a group order", async () => {
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true } } });
    const first = await start({ discountCodes: ["ONCE"], expectedTotalCents: SAVE10_TOTAL });
    if (!first.ok) throw new Error(`${first.code}: ${first.error}`);
    // not counted until it is paid: an abandoned payment page uses nothing up
    const { recordPayment } = await import("@/lib/multi/settle");
    const [cart] = await carts();
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    expect(await ledger()).toEqual([{ code: "ONCE", buyer_email: "buyer@example.com", cents: 740, status: "used" }]);

    const again = await start({ discountCodes: ["ONCE"], email: "Buyer@Example.com", expectedTotalCents: SAVE10_TOTAL });
    expect(again).toMatchObject({ ok: false, code: "total_changed" });
    if (again.ok) throw new Error();
    expect(again.quote?.codes[0].note).toMatch(/once per customer/);
    // someone else may still use it
    const other = await start({ discountCodes: ["ONCE"], email: "someone.else@example.com", expectedTotalCents: SAVE10_TOTAL });
    expect(other.ok).toBe(true);
  });
});
