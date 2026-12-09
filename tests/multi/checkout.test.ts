import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { CODE_REFUSED, contentHash, startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput, GiftRow, PaperUnit } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, CUSTOM_GRAPHIC, LIBRARY_GRAPHIC, NOW, USPS_DATE } from "../helpers/fixtures";
import { artSha } from "../helpers/harness";
import { clientKey, CUSTOM_REAL, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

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
    phone: "512-555-0100",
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
      buyer_phone: null, // nobody is asked for a phone (the owner's rule)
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
      bodyStyle: "GOOGLY", // the SKU's body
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

  it("a library design's print file is fetched and fingerprinted once (sha256 of the file itself) and remembered", async () => {
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    const [a, b] = await giftsOf(db, cart.id);
    expect(unit(a).art.hash).toBe(artSha(LIBRARY_GRAPHIC.art));
    expect(unit(b).art.hash).toBe(artSha(LIBRARY_GRAPHIC.art));
    expect(f.hub.artRequests).toEqual([LIBRARY_GRAPHIC.art]); // two piñatas, one download
    await start({ gifts: [TWO[0]], expectedTotalCents: 5087 });
    expect(f.hub.artRequests).toHaveLength(1); // remembered
  });

  it("a design made in the editor: its file is fetched too, and must still be the file that was saved with it", async () => {
    // version-b: 3499 + 500 custom art + 1000; Texas tax 330 + 83
    const total = 3999 + 1000 + 413;
    const r = await start({ gifts: [gift({ id: "c", graphic: CUSTOM_REAL, styleId: "pink-uni" })], expectedTotalCents: total });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    const [g] = await giftsOf(db, cart.id);
    expect(unit(g).art).toEqual({ frontUrl: CUSTOM_REAL.art, hash: artSha(CUSTOM_REAL.art) });
    // the store's own SKU, and the body named as the hub's catalog names it
    expect(unit(g)).toMatchObject({ sku: "CUSTOM-PINK UNICORN", bodyStyle: "PINK UNICORN" });
    expect(f.hub.artRequests).toEqual([CUSTOM_REAL.art]);

    // the file at that address is NOT the one the design was saved with: Paper would refuse the
    // paid cart (422), so it is refused here, before payment, with what to do about it
    const stale = await start({ gifts: [gift({ id: "d", graphic: CUSTOM_GRAPHIC, styleId: "pink-uni" })], expectedTotalCents: total });
    expect(stale).toMatchObject({ ok: false, status: 409, code: "art_unavailable" });
    if (stale.ok) throw new Error();
    expect(stale.error).toMatch(/needs saving again/);
    expect(await carts()).toHaveLength(1);
  });

  it("a file that is not a picture, or is too big for Paper (12 MB), stops the checkout before payment", async () => {
    const real = globalThis.fetch;
    const serve = (body: Uint8Array) =>
      vi.stubGlobal("fetch", ((u: RequestInfo | URL, init?: RequestInit) =>
        String(u).startsWith("https://cdn.shopify.com/") ? Promise.resolve(new Response(new Blob([body as BlobPart]), { status: 200 })) : real(u, init)) as typeof fetch);
    serve(new TextEncoder().encode("<html>not a picture</html>"));
    expect(await start()).toMatchObject({ ok: false, code: "art_unavailable" });
    const big = new Uint8Array(12 * 1024 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    serve(big);
    expect(await start()).toMatchObject({ ok: false, code: "art_unavailable" });
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });
});

describe("what Paper would refuse is refused before payment", () => {
  it("nobody is asked for a phone: FedEx labels carry the company number Paper holds (a number a page still sends is ignored)", async () => {
    const r = await start({ phone: "512-555-0100" });
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    expect(cart.buyer_phone).toBeNull();
    const [a, b] = await giftsOf(db, cart.id);
    expect(unit(a).recipient).not.toHaveProperty("phone");
    expect(unit(b).recipient).not.toHaveProperty("phone");
    expect(f.paper.dryRunCalls[0].buyer).not.toHaveProperty("phone");
    expect((await start({ phone: "", clientKey: clientKey() })).ok).toBe(true);
  });

  it("an address line too long for a label, and a Chonky by USPS are stopped (FedEx to a military address switches to Priority) on the cart page", async () => {
    const { quoteCart, loadWorld } = await import("@/lib/multi/quote");
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const problems = async (g: GiftInput) => (await quoteCart([g], w, null)).quote.gifts[0].problems.map((p) => p.message);
    expect(await problems(gift({ address: { ...ADDRESS_A, address1: `${"1 Very Long Street Name ".repeat(5)}Apt 2` } }))).toEqual([
      "That address line is too long for a shipping label — shorten it to 100 characters.",
    ]);
    // FedEx to a military address goes by USPS Priority instead (priority.test.ts)
    expect(await problems(gift({ carrier: "fedex", address: { ...ADDRESS_A, city: "APO", zip: "09021" } }))).toEqual([]);
    expect(await problems(gift({ carrier: "usps", deliveryDate: USPS_DATE, address: { ...ADDRESS_A, city: "APO", zip: "09021" } }))).toEqual([]);
    expect(await problems(TWO[0])).toEqual([]);
  });

  it("EVERY request the builder builds from a real cart passes every rule of Paper's contract — and the rules do bite", async () => {
    const { intakeProblem } = await import("@/lib/multi/paper-contract");
    const { paperIntakeBody } = await import("@/lib/multi/deliver");
    const { recordPayment } = await import("@/lib/multi/settle");
    f = await install({ variant: "version-b", discounts: { "SAVE 10": { code: "SAVE 10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 }, "SHIP#FREE": { code: "SHIP#FREE", kind: "shipping", type: "fixed", value: 0, minSubtotalCents: 0 } } });
    const { quoteCart, loadWorld } = await import("@/lib/multi/quote");
    const { freshGiftTax } = await import("@/lib/multi/tax");
    const { describeCodes } = await import("@/lib/multi/discount");
    const gifts = [
      gift({ id: "a", addons: ["double-candy"], message: "Line one\nLine two" }),
      gift({ id: "b", carrier: "usps", deliveryDate: USPS_DATE, address: { ...ADDRESS_B, zip: "741031234" }, message: "" }),
      gift({ id: "c", graphic: CUSTOM_REAL, styleId: "pink-uni", filling: "Dog Treats", address: { ...ADDRESS_A, name: "Pat Lee", address2: "Suite 9", phone: "(737) 555-0142" } }),
    ];
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const codes = ["SAVE 10", "SHIP#FREE"];
    const q = await quoteCart(gifts, w, freshGiftTax, { sent: codes, described: await describeCodes(codes, { db }) });
    const r = await start({ gifts, discountCodes: codes, expectedTotalCents: q.quote.totalCents! });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    f.stripe.pay(cart.stripe_session_id!);
    const paid = (await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test"))!.cart;
    const body = paperIntakeBody(paid, await giftsOf(db, paid.id));
    // (Paper's catalog says FedEx labels carry its own number — the owner's set-up)
    const opts = { key: paid.id, today: "2026-12-08", nowMs: Date.now(), fedexNeedsPhone: false };
    expect(intakeProblem(JSON.parse(JSON.stringify(body)), opts)).toBeNull();
    // with no number of Paper's own, the FedEx piñata without a phone would be refused
    expect(intakeProblem(JSON.parse(JSON.stringify(body)), { ...opts, fedexNeedsPhone: true })?.field).toBe("units[0].recipient.phone");

    // spot-check what the contract fixes the form of
    expect(body).toMatchObject({
      channel: "builder-multi",
      reference: "MA-1001",
      buyer: { name: "Alex Buyer", email: "buyer@example.com" },
      payment: { provider: "stripe", currency: "usd" },
      discount: { code: "SAVE 10,SHIP#FREE" },
    });
    expect(body.units.map((u) => [u.unitRef, u.sku, u.bodyStyle, u.recipient.zip, u.recipient.phone, u.carrier])).toEqual([
      ["MA-1001-1", "CUSTOM-GOOGLY", "GOOGLY", "78701", undefined, "fedex"],
      ["MA-1001-2", "CUSTOM-GOOGLY", "GOOGLY", "74103-1234", undefined, "usps"],
      ["MA-1001-3", "CUSTOM-PINK UNICORN", "PINK UNICORN", "78701", "(737) 555-0142", "fedex"],
    ]);
    expect(body.units[1].message).toBe("");

    // …and each rule refuses what it should: one change at a time to a body that passed
    const broken = (change: (b: Record<string, any>) => void) => {
      const b = JSON.parse(JSON.stringify(body));
      change(b);
      return intakeProblem(b, opts)?.field ?? null;
    };
    const cases: [string, (b: Record<string, any>) => void][] = [
      ["(body)", (b) => (b.note = "hello")],
      ["units[0]", (b) => (b.units[0].designCode = "HBD01")],
      ["units[0].recipient", (b) => (b.units[0].recipient.province = "TX")],
      ["units[0].art", (b) => (b.units[0].art.title = "x")],
      ["channel", (b) => (b.channel = "builder")],
      ["reference", (b) => (b.reference = "B-1001")],
      ["reference", (b) => (b.reference = "MA 1001")],
      ["reference", (b) => (b.reference = "-MA1001")],
      ["reference", (b) => (b.reference = "b-AB-7")],
      ["reference", (b) => (b.reference = "201900")],
      ["placedAt", (b) => (b.placedAt = "2026-12-08 12:00")],
      ["placedAt", (b) => (b.placedAt = "2026-12-09T18:00:00Z")],
      ["buyer.name", (b) => (b.buyer.name = "")],
      ["buyer.email", (b) => (b.buyer.email = "nope")],
      ["payment.paymentIntentId", (b) => (b.payment.paymentIntentId = "pi 1")],
      ["payment.currency", (b) => (b.payment.currency = "cad")],
      ["discount", (b) => delete b.discount],
      ["discount.code", (b) => (b.discount.code = "X".repeat(81))],
      ["units", (b) => (b.units = [])],
      ["units[1].unitRef", (b) => (b.units[1].unitRef = b.units[0].unitRef)],
      ["units[0].unitRef", (b) => (b.units[0].unitRef = " MA-1001-1")],
      ["units[2].sku", (b) => (b.units[2].sku = "CUSTOM-PINK  UNICORN")],
      ["units[0].bodyStyle", (b) => (b.units[0].bodyStyle = "")],
      ["units[2].bodyStyle", (b) => (b.units[2].bodyStyle = "Pink Uni")],
      ["units[2].bodyStyle", (b) => (b.units[2].bodyStyle = "unicorn")],
      ["units[0].message", (b) => (b.units[0].message = "Hi\u0000there")],
      ["units[0].bodyStyle", (b) => (b.units[0].bodyStyle = "B".repeat(41))],
      ["units[0].fillings", (b) => (b.units[0].fillings = "Candy")],
      ["units[0].addOns", (b) => (b.units[0].addOns = [""])],
      ["units[0].art.frontUrl", (b) => (b.units[0].art.frontUrl = "https://evil.example/x.png")],
      ["units[2].art.frontUrl", (b) => (b.units[2].art.frontUrl = b.units[2].art.frontUrl.replace("/builder-art/", "/other/"))],
      ["units[0].art.hash", (b) => (b.units[0].art.hash = null)],
      ["units[0].art.insideHash", (b) => (b.units[0].art.insideHash = "a".repeat(64))],
      ["units[0].message", (b) => (b.units[0].message = "x".repeat(5001))],
      ["units[0].recipient.name", (b) => (b.units[0].recipient.name = "N".repeat(81))],
      ["units[0].recipient.address1", (b) => (b.units[0].recipient.address1 = "A".repeat(101))],
      ["units[0].recipient.state", (b) => (b.units[0].recipient.state = "Texas")],
      ["units[1].recipient.zip", (b) => (b.units[1].recipient.zip = "741031234")],
      ["units[0].recipient.country", (b) => (b.units[0].recipient.country = "CA")],
      ["units[0].recipient.phone", (b) => (b.units[0].recipient.phone = "555-0100")],
      ["units[0].recipient.phone", (b) => (b.units[0].recipient.phone = "512-555-0100 x1234567")],
      ["units[0].recipient.name", (b) => (b.units[0].recipient.name = "Sam\u0007Rivera")],
      ["buyer.name", (b) => (b.buyer.name = "Pat\nLee")],
      ["units[0].art.frontUrl", (b) => (b.units[0].art.frontUrl = "https://cdn.shopify.com/s/files/1/9999/0002/files/x.png")],
      ["units[0].recipient.address1", (b) => (b.units[0].recipient.address1 = "PO Box 12")],
      ["units[0].recipient.state", (b) => (b.units[0].recipient.city = "APO")],
      ["units[0].requestedDate", (b) => (b.units[0].requestedDate = "2026-02-30")],
      ["units[0].requestedDate", (b) => (b.units[0].requestedDate = "2026-12-07")],
      ["units[0].requestedDate", (b) => (b.units[0].requestedDate = "2028-06-01")],
      ["units[0].carrier", (b) => (b.units[0].carrier = "ups")],
      ["units[0].shippingTitle", (b) => (b.units[0].shippingTitle = "Overnight")],
      ["units[0].taxCents", (b) => (b.units[0].taxCents = 3.5)],
      ["units[0].priceCents", (b) => (b.units[0].priceCents = -1)],
    ];
    for (const [field, change] of cases) expect([field, broken(change)]).toEqual([field, field]);
    expect(intakeProblem(body, { ...opts, key: "" })?.field).toBe("Idempotency-Key");
    expect(intakeProblem(body, { ...opts, key: "has space" })?.field).toBe("Idempotency-Key");
  });

  it("every shipping title the builder can produce is one Paper's table recognises", async () => {
    const { shippingTitle } = await import("@/lib/order-core");
    const { unitProblem } = await import("@/lib/multi/paper-contract");
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    const [cart] = await carts();
    const base = unit((await giftsOf(db, cart.id))[0]);
    for (const carrier of ["fedex", "usps"] as const)
      for (const guaranteeCents of [null, 500])
        for (const guaranteedUnits of [0, 1])
          for (const freeShip of [false, true]) {
            const title = shippingTitle({ carrier, guaranteeCents, guaranteedUnits, freeShip });
            expect([title, unitProblem({ ...base, shippingTitle: title }, "units[0]", undefined, { fedexNeedsPhone: false })]).toEqual([title, null]);
          }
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
    // asked twice: for the price (no email), then — the total agreed — for this buyer
    expect(f.hub.hubRequests.filter((u) => u.includes("/api/public/discount?code=SAVE10"))).toHaveLength(2);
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
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: false } } });
    const first = await start({ discountCodes: ["ONCE"], expectedTotalCents: SAVE10_TOTAL });
    if (!first.ok) throw new Error(`${first.code}: ${first.error}`);
    // not counted until it is paid: an abandoned payment page uses nothing up
    const { recordPayment } = await import("@/lib/multi/settle");
    const [cart] = await carts();
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    expect(await ledger()).toEqual([{ code: "ONCE", buyer_email: "buyer@example.com", cents: 740, status: "used" }]);

    const again = await start({ discountCodes: ["ONCE"], email: "Buyer@Example.com", expectedTotalCents: SAVE10_TOTAL });
    // one neutral sentence and no quote, so it reveals nothing about where it was used
    expect(again).toEqual({ ok: false, status: 409, code: "code_refused", error: CODE_REFUSED });
    // someone else may still use it
    const other = await start({ discountCodes: ["ONCE"], email: "someone.else@example.com", expectedTotalCents: SAVE10_TOTAL });
    expect(other.ok).toBe(true);
  });

  it("FAIL CLOSED: a code the hub describes the way it does today (no restrictions stated) is refused on a group order", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10: { ...SAVE10, bare: true } } });
    const r = await start({ discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toMatchObject({ ok: false, code: "total_changed" });
    if (r.ok) throw new Error();
    expect(r.quote?.codes).toEqual([{ code: "SAVE10", cents: 0, note: "This code can't be used on a group order — use it when sending to one person." }]);
    expect(r.quote?.totalCents).toBe(TWO_TOTAL);
  });

  it("the buyer's email goes to the hub only once the total matches (for once-per-customer), never before", async () => {
    f = await install({ variant: "version-b", discounts: { SAVE10 } });
    const asked = () => f.hub.hubRequests.filter((u) => u.includes("/api/public/discount"));
    // a wrong total: refused before the email is ever sent
    expect(await start({ discountCodes: ["SAVE10"], expectedTotalCents: 1 })).toMatchObject({ ok: false, code: "total_changed" });
    expect(asked().some((u) => u.includes("email="))).toBe(false);
    await start({ discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    expect(asked().filter((u) => u.includes("email=buyer%40example.com"))).toHaveLength(1);
  });

  it("SECURITY: the answer to a wrong total never depends on the email typed (no telling who used a code)", async () => {
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: true } } });
    const a = await start({ discountCodes: ["ONCE"], email: "someone@example.com", expectedTotalCents: 1 });
    const b = await start({ discountCodes: ["ONCE"], email: "other@example.com", expectedTotalCents: 1 });
    expect(a).toEqual(b);
    if (a.ok) throw new Error();
    expect(a.quote?.codes).toEqual([{ code: "ONCE", cents: 740, note: "" }]);
  });

  it("a once-per-customer code the hub can't answer for this buyer is refused", async () => {
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true } } });
    const r = await start({ discountCodes: ["ONCE"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toEqual({ ok: false, status: 409, code: "code_refused", error: CODE_REFUSED });
  });

  it("a once-per-customer code already used at SHOPIFY by this buyer (the hub says so) is refused", async () => {
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: true } } });
    const r = await start({ discountCodes: ["ONCE"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toEqual({ ok: false, status: 409, code: "code_refused", error: CODE_REFUSED });
  });

  it("a single-use code already used at Shopify (the hub's count) is used up here too", async () => {
    f = await install({ variant: "version-b", discounts: { ONE: { ...SAVE10, code: "ONE", usageLimit: 1, timesUsed: 1 } } });
    const r = await start({ discountCodes: ["ONE"], expectedTotalCents: SAVE10_TOTAL });
    if (r.ok) throw new Error("should have been refused");
    expect(r.quote?.codes[0].note).toBe("That code has been used up.");
  });

  it("the last use of a code can't be taken by two buyers paying at the same moment", async () => {
    f = await install({ variant: "version-b", discounts: { LAST: { ...SAVE10, code: "LAST", usageLimit: 1, timesUsed: 0 } } });
    const [a, b] = await Promise.all([
      start({ discountCodes: ["LAST"], email: "a@example.com", expectedTotalCents: SAVE10_TOTAL }),
      start({ discountCodes: ["LAST"], email: "b@example.com", expectedTotalCents: SAVE10_TOTAL }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect((await ledger()).filter((l) => l.code === "LAST")).toHaveLength(1);
    const lost = a.ok ? b : a;
    // refused either while being priced, or by the locked check just before saving
    expect(lost.ok).toBe(false);
    if (lost.ok) throw new Error();
    expect(["total_changed", "code_taken"]).toContain(lost.code);
  });

  it("once per customer: the same buyer's still-open payment page counts", async () => {
    f = await install({ variant: "version-b", discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: false } } });
    expect((await start({ discountCodes: ["ONCE"], expectedTotalCents: SAVE10_TOTAL })).ok).toBe(true);
    // a second, separate cart from the same buyer, while the first page is still open
    const again = await start({ discountCodes: ["ONCE"], gifts: [TWO[1], TWO[0]], expectedTotalCents: SAVE10_TOTAL });
    expect(again).toEqual({ ok: false, status: 409, code: "code_refused", error: CODE_REFUSED });
  });
});
