import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { artHash } from "@/lib/multi/art-hash";
import type { Db } from "@/lib/multi/db";
import { allocate, applyCodes, cleanCodes, describeCodes, type Described, type GiftAmounts } from "@/lib/multi/discount";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { freshGiftTax } from "@/lib/multi/tax";
import { discountAmountCents, type HubDiscount } from "@/lib/hub";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { artSha } from "../helpers/harness";
import { freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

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
  f = await install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const order = (over: Partial<HubDiscount> = {}): HubDiscount => ({ code: "SAVE", kind: "order", type: "percent", value: 10, minSubtotalCents: 0, ...over });
const shipping = (over: Partial<HubDiscount> = {}): HubDiscount => ({ code: "SHIP", kind: "shipping", type: "fixed", value: 0, minSubtotalCents: 0, ...over });
const described = (rules: HubDiscount[], over: Partial<Described> = {}): Described => ({ rules, unknown: [], unchecked: [], refused: [], limits: {}, ...over });
const G = (lines: number[], shippingCents: number): GiftAmounts => ({ lines, shippingCents });

describe("splitting a discount across piñatas, in whole cents", () => {
  it("always adds up to exactly the discount, never gives a share more than its own price, and is stable", () => {
    expect(allocate(740, [3699, 3699])).toEqual([370, 370]);
    expect(allocate(100, [1, 1, 1])).toEqual([1, 1, 1]); // capped at what there is
    expect(allocate(10, [3333, 3333, 3334])).toEqual([3, 3, 4]);
    expect(allocate(1, [5000, 5000])).toEqual([1, 0]); // a tie goes to the earlier one
    expect(allocate(0, [10, 20])).toEqual([0, 0]);
    expect(allocate(50, [])).toEqual([]);
    expect(allocate(50, [0, 0])).toEqual([0, 0]);
    // many odd carts: the parts are whole, non-negative, within their weight, and sum exactly
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let i = 0; i < 500; i++) {
      const weights = Array.from({ length: 1 + rand(20) }, () => rand(9000));
      const sum = weights.reduce((s, w) => s + w, 0);
      const total = rand(sum + 500);
      const parts = allocate(total, weights);
      expect(parts.reduce((s, p) => s + p, 0)).toBe(Math.min(total, sum));
      parts.forEach((p, k) => {
        expect(Number.isInteger(p)).toBe(true);
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(weights[k]);
      });
    }
  });
});

describe("what codes take off a cart", () => {
  const cart = [G([3699, 499], 1000), G([3699], 650), G([3499], 1000)]; // piñatas 11396, delivery 2650

  it("a percentage comes off the piñatas only, rounded once on the cart, and is split by price down to each line", () => {
    const r = applyCodes(cart, described([order({ value: 15 })]), ["SAVE"]);
    expect(r.totalCents).toBe(1709); // 15% of 11396 = 1709.4
    // exact shares 629.55 / 554.72 / 524.73: whole cents first, the two spare cents to the largest remainders
    expect(r.perGift.map((g) => g.totalCents)).toEqual([629, 555, 525]);
    expect(r.perGift[0].lines).toEqual([554, 75]); // 554.23 / 74.77
    expect(r.perGift.every((g) => g.shippingCents === 0)).toBe(true);
    expect(r.codes).toEqual([{ code: "SAVE", cents: 1709, note: "" }]);
  });

  it("a fixed amount is capped at the piñatas — delivery and tax are never eaten by it", () => {
    const r = applyCodes(cart, described([order({ type: "fixed", value: 2000 })]), ["SAVE"]);
    expect(r.totalCents).toBe(2000);
    const all = applyCodes(cart, described([order({ type: "fixed", value: 999_999 })]), ["SAVE"]);
    expect(all.totalCents).toBe(11396);
    expect(all.perGift.map((g) => g.totalCents)).toEqual([4198, 3699, 3499]);
  });

  it("a minimum is measured on the cart's piñatas, before delivery", () => {
    const ok = applyCodes(cart, described([order({ minSubtotalCents: 11396 })]), ["SAVE"]);
    expect(ok.totalCents).toBe(1140);
    const short = applyCodes(cart, described([order({ minSubtotalCents: 11397 })]), ["SAVE"]);
    expect(short.totalCents).toBe(0);
    expect(short.codes).toEqual([{ code: "SAVE", cents: 0, note: "Needs $113.97 of piñatas." }]);
  });

  it("free delivery covers every piñata's delivery; a 'delivery under $X' code is compared with EACH piñata's own delivery", () => {
    const free = applyCodes(cart, described([shipping()]), ["SHIP"]);
    expect(free.perGift.map((g) => [g.shippingCents, g.totalCents])).toEqual([[1000, 1000], [650, 650], [1000, 1000]]);
    expect(free.codes).toEqual([{ code: "SHIP", cents: 2650, note: "" }]);
    // "free delivery under $10": the $6.50 one is covered, the two $10.00 ones are not —
    // the same answer each would get as a one-address order at Shopify
    const some = applyCodes(cart, described([shipping({ maxShippingCents: 1000 })]), ["SHIP"]);
    expect(some.perGift.map((g) => g.shippingCents)).toEqual([0, 650, 0]);
    expect(some.codes).toEqual([{ code: "SHIP", cents: 650, note: "" }]);
    // three piñatas' delivery adds up to $26.50, but no single one reaches $10.01: all free
    expect(applyCodes(cart, described([shipping({ maxShippingCents: 1001 })]), ["SHIP"]).totalCents).toBe(2650);
    const none = applyCodes(cart, described([shipping({ maxShippingCents: 650 })]), ["SHIP"]);
    expect(none.totalCents).toBe(0);
    expect(none.codes[0].note).toBe("Only covers delivery under $6.50.");
  });

  it("a money-off code that also frees delivery, plus a separate delivery code: delivery is counted once", () => {
    const pair = order({ code: "PAIR", freeShipping: true });
    for (const sent of [["PAIR", "SHIP"], ["SHIP", "PAIR"]]) {
      const rules = sent.map((c) => (c === "PAIR" ? pair : shipping()));
      const r = applyCodes(cart, described(rules), sent);
      expect(r.totalCents).toBe(1140 + 2650);
      // the lines add up to the discount — no code is shown (or recorded) as saving what another already saved
      expect(r.codes.reduce((s, c) => s + c.cents, 0)).toBe(r.totalCents);
    }
    const r = applyCodes(cart, described([pair, shipping()]), ["PAIR", "SHIP"]);
    expect(r.codes).toEqual([
      { code: "PAIR", cents: 1140 + 2650, note: "" },
      { code: "SHIP", cents: 0, note: "Only one code of each kind can be used at a time." },
    ]);
  });

  it("one order code and one delivery code at most; the first of each kind wins and the other says why", () => {
    const r = applyCodes(
      cart,
      described([order({ code: "A", value: 10 }), order({ code: "B", value: 50 }), shipping({ code: "S1" }), shipping({ code: "S2" })]),
      ["A", "B", "S1", "S2"],
    );
    expect(r.totalCents).toBe(1140 + 2650);
    expect(r.codes).toEqual([
      { code: "A", cents: 1140, note: "" },
      { code: "B", cents: 0, note: "Only one code of each kind can be used at a time." },
      { code: "S1", cents: 2650, note: "" },
      { code: "S2", cents: 0, note: "Only one code of each kind can be used at a time." },
    ]);
  });

  it("a code that takes money off AND frees delivery does both, and its line shows both", () => {
    const r = applyCodes(cart, described([order({ type: "fixed", value: 500, freeShipping: true })]), ["SAVE"]);
    expect(r.codes).toEqual([{ code: "SAVE", cents: 500 + 2650, note: "" }]);
    expect(r.totalCents).toBe(3150);
  });

  it("codes that are unknown, refused or couldn't be checked take nothing off and say so", () => {
    const r = applyCodes(cart, described([], { unknown: ["NOPE"], unchecked: ["LATER"], refused: [{ code: "VIP", note: "why" }] }), ["NOPE", "VIP", "LATER"]);
    expect(r.totalCents).toBe(0);
    expect(r.codes).toEqual([
      { code: "NOPE", cents: 0, note: "That code isn't valid." },
      { code: "VIP", cents: 0, note: "why" },
      { code: "LATER", cents: 0, note: "We couldn't check that code just now — it hasn't been applied." },
    ]);
  });

  it("on a one-piñata cart it takes off exactly what the journey's own preview shows (lib/hub discountAmountCents)", () => {
    for (const d of [order({ value: 15 }), order({ type: "fixed", value: 700 }), order({ minSubtotalCents: 5000 }), shipping(), shipping({ maxShippingCents: 900 }), order({ type: "fixed", value: 500, freeShipping: true })]) {
      const mine = applyCodes([G([3699], 1000)], described([d]), [d.code]).totalCents;
      expect(mine).toBe(discountAmountCents(d, 3699, 1000));
    }
  });
});

describe("asking the hub what a code is", () => {
  const hub = (discounts: Record<string, unknown>) => install({ discounts }).then((x) => (f = x));

  it("cleans codes exactly like checkout does: upper-cased, trimmed, two at most, junk dropped", () => {
    expect(cleanCodes([" save10 ", "SAVE10", "free-ship", "x".repeat(80), "bad<code>", 7, "THIRD"])).toEqual(["SAVE10", "FREE-SHIP"]);
    expect(cleanCodes("SAVE10")).toEqual([]);
    expect(cleanCodes(undefined)).toEqual([]);
  });

  it("reads the rule the hub sends; a code the hub doesn't know is 'unknown'", async () => {
    await hub({ SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 2500 } });
    const d = await describeCodes(["SAVE10", "NOPE"], { db });
    expect(d.rules).toEqual([{ code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 2500 }]);
    expect(d.unknown).toEqual(["NOPE"]);
  });

  it("the hub is down: the code is 'unchecked' — no discount, no guess, no crash", async () => {
    f = await install({ hubDown: true });
    const d = await describeCodes(["SAVE10"], { db });
    expect(d).toEqual({ rules: [], unknown: [], unchecked: ["SAVE10"], refused: [], limits: {} });
  });

  it("REFUSES a code carrying a restriction it can't enforce, whatever the hub calls it", async () => {
    const base = { kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
    await hub({
      VIP: { ...base, code: "VIP", customerEligibility: "segment" },
      SKU: { ...base, code: "SKU", appliesToProducts: ["gid://shopify/Product/1"] },
      COMBO: { ...base, code: "COMBO", combinesWith: { orderDiscounts: true } },
      BXGY: { code: "BXGY", kind: "bxgy", value: 1 },
      HUGE: { ...base, code: "HUGE", value: 150 },
      NEG: { ...base, code: "NEG", type: "fixed", value: -500 },
      FINE: { ...base, code: "FINE", title: "Ten off", appliesOncePerCustomer: false },
      SCOPED: { ...base, code: "SCOPED", appliesTo: "collections" },
      // what the hub sends today: none of the restrictions stated
      TODAY: { ...base, code: "TODAY", bare: true },
      HALF: { ...base, code: "HALF", bare: true, usageLimit: null, oncePerCustomer: false },
    });
    const d = await describeCodes(["VIP", "SKU"], { db });
    expect(d.rules).toEqual([]);
    expect(d.refused.map((r) => r.code).sort()).toEqual(["SKU", "VIP"]);
    expect(d.refused[0].note).toBe("This code can't be used on a group order — use it when sending to one person.");
    // fail closed: not stated (all or some), or scoped, = refused
    for (const code of ["TODAY", "HALF", "SCOPED"]) {
      expect((await describeCodes([code], { db })).refused.map((r) => r.code)).toEqual([code]);
    }
    for (const code of ["COMBO", "BXGY", "HUGE", "NEG"]) {
      expect((await describeCodes([code], { db })).refused.map((r) => r.code)).toEqual([code]);
    }
    // a harmless extra field, or a restriction that is explicitly off, doesn't block a code
    expect((await describeCodes(["FINE"], { db })).rules).toHaveLength(1);
  });

  it("dates, a usage cap and once-per-customer are enforced IF the hub sends them — the last two against our own ledger of paid group orders", async () => {
    const base = { kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
    await hub({
      SOON: { ...base, code: "SOON", startsAt: "2026-12-09T00:00:00Z" },
      OVER: { ...base, code: "OVER", endsAt: "2026-12-08T18:00:00Z" },
      LIVE: { ...base, code: "LIVE", startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-31T00:00:00Z" },
      CAP2: { ...base, code: "CAP2", usageLimit: 2, timesUsed: 0 },
      CAPNOCOUNT: { ...base, code: "CAPNOCOUNT", usageLimit: 2 },
      ONCE: { ...base, code: "ONCE", oncePerCustomer: true, customerHasUsed: false },
    });
    expect((await describeCodes(["SOON"], { db })).refused).toEqual([{ code: "SOON", note: "That code isn't active yet." }]);
    expect((await describeCodes(["OVER"], { db })).refused).toEqual([{ code: "OVER", note: "That code has expired." }]);
    expect((await describeCodes(["LIVE"], { db })).rules).toHaveLength(1);

    // the ledger: paid uses, and uses held by open payment pages
    await db.query(
      `insert into builder_multi_carts (id, ref, token, client_key, content_hash, fulfillment, status, host, buyer_email, merch_cents, shipping_cents, tax_cents, total_cents, created_at, updated_at)
       select 'mc_' || n, 'MA-90' || n, 'tok' || n, 'key' || n, 'h', 'paper', 'paid', 'h', 'x@example.com', 100, 0, 0, 100, now(), now() from generate_series(1, 4) n`,
    );
    const use = (code: string, cart: string, email: string, status: string) =>
      db.query(`insert into builder_multi_redemptions (code, cart_id, buyer_email, cents, status, at) values ($1, $2, $3, 100, $4, now())`, [code, cart, email, status]);
    await use("CAP2", "mc_1", "a@example.com", "used");
    expect((await describeCodes(["CAP2"], { db, email: "c@example.com" })).rules).toHaveLength(1);
    // a payment page someone else opened a moment ago HOLDS a use: two buyers can't both take the last one
    await use("CAP2", "mc_2", "b@example.com", "held");
    expect((await describeCodes(["CAP2"], { db, email: "c@example.com" })).refused).toEqual([{ code: "CAP2", note: "That code has been used up." }]);
    // (a cap without the Shopify count is refused: fail closed)
    expect((await describeCodes(["CAPNOCOUNT"], { db })).refused).toHaveLength(1);
    // …and a page abandoned over 70 minutes ago holds nothing
    await db.query(`update builder_multi_redemptions set at = now() - interval '2 hours' where cart_id = 'mc_2'`);
    expect((await describeCodes(["CAP2"], { db, email: "c@example.com" })).rules).toHaveLength(1);
    await use("CAP2", "mc_3", "b@example.com", "used");
    expect((await describeCodes(["CAP2"], { db, email: "c@example.com" })).refused).toEqual([{ code: "CAP2", note: "That code has been used up." }]);

    await use("ONCE", "mc_4", "a@example.com", "used");
    expect((await describeCodes(["ONCE"], { db, email: " A@Example.com " })).refused[0].note).toBe("That code can't be used on this order.");
    expect((await describeCodes(["ONCE"], { db, email: "new@example.com" })).rules).toHaveLength(1);
    // without the ledger a limited code can't be honoured at all
    expect((await describeCodes(["ONCE"], { email: "new@example.com" })).refused).toHaveLength(1);
  });
});

describe("a cart quoted with codes", () => {
  it("tax is worked out AFTER the discount, per piñata; totals are sums of whole cents", async () => {
    f = await install({ discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    const w = await loadWorld("builder.pinatagrams.com", null);
    if ("error" in w) throw new Error(w.error);
    const gifts = [gift({ id: "a", addons: ["double-candy"] }), gift({ id: "b", address: ADDRESS_B })];
    const d = await describeCodes(["SAVE10"], { db });
    const { quote } = await quoteCart(gifts, w, freshGiftTax, { sent: ["SAVE10"], described: d });
    // piñatas 3499 + 499 and 3499 = 7497 → 750 off → 400 (350 + 50) and 350
    expect(quote.discountCents).toBe(750);
    expect(quote.gifts.map((g) => g.discountCents)).toEqual([400, 350]);
    // Texas 8.25% on 3149, 449 and 1000 → 260 + 37 + 83
    expect(quote.gifts[0].taxCents).toBe(380);
    expect(f.stripe.calcs[0].input.lines.map((l) => l.amount).sort()).toEqual([3149, 449]);
    expect(quote.gifts[0].totalCents).toBe(3998 + 1000 - 400 + 380);
    expect(quote.gifts[1].totalCents).toBe(3499 + 1000 - 350);
    expect(quote.totalCents).toBe(quote.merchCents + quote.shippingCents - quote.discountCents + quote.taxCents!);
    expect(quote.totalCents).toBe(quote.gifts.reduce((s, g) => s + g.totalCents!, 0));
  });

  it("a code can't make a piñata free here: it is stopped with a plain sentence, and no tax call is made", async () => {
    f = await install({ discounts: { FREE: { code: "FREE", kind: "order", type: "percent", value: 100, minSubtotalCents: 0, freeShipping: true } } });
    const w = await loadWorld("builder.pinatagrams.com", null);
    if ("error" in w) throw new Error(w.error);
    const d = await describeCodes(["FREE"], { db });
    const { quote } = await quoteCart([gift({ id: "a" })], w, freshGiftTax, { sent: ["FREE"], described: d });
    expect(quote.ready).toBe(false);
    expect(quote.totalCents).toBeNull();
    expect(quote.gifts[0].problems).toEqual([{ code: "discount_too_large", message: "A code can't cover the whole price of a piñata here — remove the code to continue." }]);
    expect(f.stripe.calcs).toHaveLength(0);
  });

  it("codes wait until every piñata is buyable (no discount shown on a cart with a problem)", async () => {
    f = await install({ discounts: { SAVE10: { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 } } });
    const w = await loadWorld("builder.pinatagrams.com", null);
    if ("error" in w) throw new Error(w.error);
    const d = await describeCodes(["SAVE10"], { db });
    const { quote } = await quoteCart([gift({ id: "a" }), gift({ id: "b", styleId: "camo" })], w, freshGiftTax, { sent: ["SAVE10"], described: d });
    expect(quote.ready).toBe(false);
    expect(quote.discountCents).toBe(0);
    expect(quote.codes).toEqual([]);
  });
});

describe("fingerprinting a library design's print file", () => {
  const URL_A = "https://cdn.shopify.com/s/files/1/0000/0001/files/HBD01_front.png";

  it("is the sha256 of the file's bytes, downloaded once and then remembered", async () => {
    const sha = await artHash(db, URL_A);
    expect(sha).toBe(artSha(URL_A));
    expect(await artHash(db, URL_A)).toBe(sha);
    expect(f.hub.artRequests).toEqual([URL_A]);
  });

  it("only ever downloads from the store's CDN, and gives no fingerprint rather than a wrong one", async () => {
    expect(await artHash(db, "https://evil.example/x.png")).toBeNull();
    expect(await artHash(db, "http://cdn.shopify.com/x.png")).toBeNull();
    expect(await artHash(db, "https://cdn.shopify.com.evil.example/x.png")).toBeNull();
    expect(f.hub.artRequests).toEqual([]);
    f.hub.artDown = true;
    expect(await artHash(db, URL_A)).toBeNull();
    // a failure is not remembered
    f.hub.artDown = false;
    expect(await artHash(db, URL_A)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses an empty file and one that is too big to be a print file", async () => {
    vi.stubGlobal("fetch", (async () => new Response("", { status: 200 })) as typeof fetch);
    expect(await artHash(db, URL_A)).toBeNull();
    const big = new Uint8Array(26 * 1024 * 1024);
    vi.stubGlobal("fetch", (async () => new Response(big, { status: 200 })) as typeof fetch);
    expect(await artHash(db, URL_A)).toBeNull();
  });
});
