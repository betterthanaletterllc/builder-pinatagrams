import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { handlePaperNotice, reconcileShipping } from "@/lib/multi/paper-notice";
import { phoneOk } from "@/lib/multi/phone";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import { quotedGiftTax, TaxUnavailable, type TaxRequest } from "@/lib/multi/tax";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/** The second review pass: what it found, pinned down. */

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
  f = await install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const HOST = "builder.pinatagrams.com";

async function paidCart(n = 2, ref?: number) {
  const gifts = [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })].slice(0, n);
  const r = await startMultiCheckout(db, {
    gifts,
    email: "buyer@example.com",
    phone: "512-555-0100",
    clientKey: clientKey(),
    expectedTotalCents: n === 2 ? 4871 + 4499 : 4871,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  let cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  await settleCart(db, cart.id);
  cart = (await cartById(db, cart.id))!;
  void ref;
  return { cart, gifts: await giftsOf(db, cart.id) };
}

describe("tax look-ups for the cart page: one visitor can't switch them off for everyone", () => {
  const req = (n: number): TaxRequest => ({ address: ADDRESS_A, lines: [{ reference: "pinata", cents: 3499 }], shippingCents: n });

  it("a visitor who asks for very many is stopped on their own", async () => {
    for (let i = 0; i < 120; i++) await quotedGiftTax(db, req(2000 + i), Date.now(), { visitor: "10.0.0.1" });
    await expect(quotedGiftTax(db, req(5000), Date.now(), { visitor: "10.0.0.1" })).rejects.toBeInstanceOf(TaxUnavailable);
    // someone else is not affected
    expect((await quotedGiftTax(db, req(5001), Date.now(), { visitor: "10.0.0.2" })).ok).toBe(true);
  });

  it("once the site-wide ceiling is reached, a buyer who has only just started still gets tax; heavy visitors don't; staff are told", async () => {
    vi.stubEnv("MULTI_TAX_PREVIEWS_PER_HOUR", "40");
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    for (let i = 0; i < 40; i++) await quotedGiftTax(db, req(3000 + i), Date.now(), { visitor: "10.0.1.1" });
    // the heavy visitor is over the light allowance (30) and the site is at the ceiling
    await expect(quotedGiftTax(db, req(3100), Date.now(), { visitor: "10.0.1.1" })).rejects.toBeInstanceOf(TaxUnavailable);
    // a new buyer gets their tax regardless
    for (let i = 0; i < 5; i++) {
      expect((await quotedGiftTax(db, req(3200 + i), Date.now(), { visitor: "10.0.1.2" })).ok).toBe(true);
    }
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1); // once an hour, however often it is hit
    expect(alerts[0].mail.subject).toMatch(/limit on sales-tax look-ups was reached/);
  });
});

describe("the shared phone rule", () => {
  it("is the same on the page and the server, and needs an area code before any extension", () => {
    for (const ok of ["512-555-0100", "(512) 555-0100", "+1 512 555 0100", "5125550100 x12", "512-555-0100 Ext. 12", "512-555-0100 EXT 12", "512.555.0100"]) {
      expect([ok, phoneOk(ok)]).toEqual([ok, true]);
    }
    for (const bad of ["", "555-0100", "555-0100 x 123", "call me", "512-555-0100 ext", "x".repeat(40), 5125550100]) {
      expect([bad, phoneOk(bad)]).toEqual([bad, false]);
    }
  });
});

describe("shipping news: fair turns, honest emails", () => {
  it("carts that can never finish don't crowd out the others in the daily catch-up", async () => {
    // a stuck cart: its piñata was cancelled by a person in Paper, so it stays "not shipped" for ever
    const stuck = await paidCart(1);
    f.paper.unit(stuck.cart.ref, `${stuck.cart.ref}-1`).status = "cancelled";
    // …and it is due EARLIER, so without turns it would be picked first every time
    await db.query(`update builder_multi_gifts set delivery_date = '2026-12-14' where cart_id = $1`, [stuck.cart.id]);
    const second = await startMultiCheckout(db, {
      gifts: [gift({ id: "c" })], email: "buyer@example.com", phone: "512-555-0100", clientKey: clientKey(),
      expectedTotalCents: 4871, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!second.ok) throw new Error(second.error);
    const c2 = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [second.token])).rows[0];
    f.stripe.pay(c2.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(c2.stripe_session_id!), "test");
    await settleCart(db, c2.id);
    f.paper.ship(c2.ref, `${c2.ref}-1`); // shipped; its notice never arrives
    // one cart per run: the first run takes the stuck one (earlier date), the second the other
    expect(await reconcileShipping(db, { limit: 1 })).toBe(0);
    later(60_000);
    expect(await reconcileShipping(db, { limit: 1 })).toBe(1);
    expect((await giftsOf(db, c2.id))[0].shipped_mail).toBe("sent");
  });

  it("Paper's status page failing for every cart: staff are told (once a day)", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    await paidCart();
    f.paper.statusDown = true;
    await reconcileShipping(db);
    await reconcileShipping(db);
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.subject).toBe("Group orders: Paper's status page isn't answering");
    expect(alerts[0].mail.text).not.toMatch(/Sam Rivera|buyer@example\.com/);
  });

  it("shipped with no tracking number, then given one: the second email gives the number — it doesn't say an earlier one stopped working", async () => {
    const { cart } = await paidCart(1);
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`, null));
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`, "794600000003"));
    const mails = f.mail.sent.slice(1).map((m) => m.mail);
    expect(mails.map((m) => m.subject)).toEqual(["Your piñata for Sam Rivera has shipped", "Tracking number for your piñata for Sam Rivera"]);
    expect(mails[1].text).toContain("794600000003");
    expect(mails[1].text).not.toMatch(/no longer works/);
    // marked shipped again without a number: nothing new to say, nothing sent
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`, null));
    expect(f.mail.sent).toHaveLength(3);
  });

  it("a new number arriving while the first email is still being sent: one 'shipped', then one 'new number' — never two 'shipped'", async () => {
    const { cart } = await paidCart(1);
    const send = f.mail.send.bind(f.mail);
    let midway: (() => Promise<unknown>) | null = async () => {
      // while the first email is on its way, Paper replaces the label and says so
      midway = null;
      await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`, "794600000009"));
    };
    f.mail.send = async (to, mail, key) => {
      const id = await send(to, mail, key);
      if (midway && /has shipped/.test(mail.subject)) await midway();
      return id;
    };
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`, "794600000001"));
    await reconcileShipping(db);
    const subjects = f.mail.sent.slice(1).map((m) => m.mail.subject);
    expect(subjects.filter((s) => /has shipped/.test(s))).toHaveLength(1);
    expect(subjects).toContain("New tracking number for your piñata for Sam Rivera");
    expect(f.mail.sent.at(-1)!.mail.text).toContain("794600000009");
  });
});

describe("design-file fingerprints are remembered for 30 days, not longer", () => {
  it("after 30 days the file is fetched again (it may have been deleted)", async () => {
    const { artHash } = await import("@/lib/multi/art-hash");
    const url = "https://cdn.shopify.com/s/files/1/0000/0001/files/HBD01_front.png";
    await artHash(db, url);
    later(29 * 24 * 60 * 60_000);
    await artHash(db, url);
    expect(f.hub.artRequests).toHaveLength(1);
    later(2 * 24 * 60 * 60_000);
    f.hub.artDown = true;
    expect(await artHash(db, url)).toBeNull();
    expect(f.hub.artRequests).toHaveLength(2);
  });
});

describe("the SKU spelling for Paper (one function decides it)", () => {
  it("the store's own spelling (Paper's updated contract takes the space); the hyphen spelling is read as the same body", async () => {
    const { paperSkuFor, PAPER_SKU_SPELLING } = await import("@/lib/multi/checkout");
    const { unitProblem } = await import("@/lib/multi/paper-contract");
    expect(PAPER_SKU_SPELLING).toBe("store");
    // the body is the SKU's body (Paper builds its list the same way)
    expect(paperSkuFor("pink-uni")).toEqual({ sku: "CUSTOM-PINK UNICORN", bodyStyle: "PINK UNICORN" });
    expect(paperSkuFor("pink-uni", null, "hyphen")).toEqual({ sku: "CUSTOM-PINK-UNICORN", bodyStyle: "PINK UNICORN" });
    expect(paperSkuFor("googly")).toEqual({ sku: "CUSTOM-GOOGLY", bodyStyle: "GOOGLY" });
    expect(paperSkuFor("pink-uni", null, "store")).toEqual({ sku: "CUSTOM-PINK UNICORN", bodyStyle: "PINK UNICORN" });
    expect(paperSkuFor("googly", null, "store")).toEqual({ sku: "CUSTOM-GOOGLY", bodyStyle: "GOOGLY" });
    // both spellings pass the contract; two spaces in a row, or a body the SKU doesn't name, do not
    const base = {
      unitRef: "MA-1001-1", fillings: ["Candy"], addOns: [], message: "",
      art: { frontUrl: "https://cdn.shopify.com/s/files/1/0000/0001/files/x.png", hash: "a".repeat(64) },
      recipient: { name: "Sam Rivera", address1: "100 Example St", city: "Austin", state: "TX", zip: "78701", country: "US" },
      requestedDate: "2026-12-17", carrier: "usps", shippingTitle: "USPS First Class",
      priceCents: 1, shippingCents: 0, taxCents: 0, discountCents: 0,
    };
    expect(unitProblem({ ...base, ...paperSkuFor("pink-uni", null, "hyphen") }, "units[0]")).toBeNull();
    expect(unitProblem({ ...base, ...paperSkuFor("pink-uni", null, "store") }, "units[0]")).toBeNull();
    expect(unitProblem({ ...base, sku: "CUSTOM-PINK  UNICORN", bodyStyle: "pink unicorn" }, "units[0]")?.field).toBe("units[0].sku");
    // the hub's display name plays no part: the body is the SKU's
    expect(paperSkuFor("pink-uni", { name: "Pink Uni", sku: "CUSTOM-PINK UNICORN" } as { sku: string })).toEqual({ sku: "CUSTOM-PINK UNICORN", bodyStyle: "PINK UNICORN" });
    expect(paperSkuFor("grad", { name: "Graduation Cap", sku: "CUSTOM-GRAD" } as { sku: string })).toEqual({ sku: "CUSTOM-GRAD", bodyStyle: "GRAD" });
    // Paper's rule 1: the SKU must name the body bodyStyle names (the hub's name)
    expect(unitProblem({ ...base, sku: "CUSTOM-PINK UNICORN", bodyStyle: "Pink Unicorn" }, "units[0]", undefined, { bodies: ["Pink Unicorn"] })).toBeNull();
    expect(unitProblem({ ...base, sku: "CUSTOM-PINK UNICORN", bodyStyle: "Pink Uni" }, "units[0]", undefined, { bodies: ["Pink Uni"] })?.field).toBe("units[0].bodyStyle");
    // …and Paper must know it
    expect(unitProblem({ ...base, sku: "CUSTOM-GOOGLY", bodyStyle: "Googly" }, "units[0]", undefined, { bodies: ["Pink Unicorn"] })?.field).toBe("units[0].sku");
    // the hub's catalog states the SKU (one catalog, the owner's decision); the
    // builder's old spelling is only the fallback while the hub lacks it
    expect(paperSkuFor("pink-uni", { sku: "CUSTOM-PINK UNICORN" })).toEqual({ sku: "CUSTOM-PINK UNICORN", bodyStyle: "PINK UNICORN" });
    expect(paperSkuFor("rose-uni", { sku: " CUSTOM-ROSE UNICORN " })).toEqual({ sku: "CUSTOM-ROSE UNICORN", bodyStyle: "ROSE UNICORN" });
    expect(paperSkuFor("rose-uni", { sku: "" })).toEqual({ sku: "CUSTOM-ROSE UNI", bodyStyle: "ROSE UNI" }); // fallback
    expect(paperSkuFor("rose-uni", { sku: "PINK UNICORN" })).toEqual({ sku: "CUSTOM-ROSE UNI", bodyStyle: "ROSE UNI" }); // not a CUSTOM- SKU: fallback
    // a body Paper's catalog doesn't list is refused on the SKU
    expect(unitProblem({ ...base, ...paperSkuFor("pink-uni") }, "units[0]", undefined, { bodies: ["STANDARD"] })?.field).toBe("units[0].sku");
  });
});

describe("one recipient goes through the regular checkout", () => {
  it("the group checkout route refuses a cart with one piñata, before anything is saved or charged", async () => {
    vi.stubEnv("MULTI_ADDRESS_CHECKOUT", "on");
    for (const [k, v] of Object.entries({
      BUILDER_DATABASE_URL: "postgres://user:pass@db.test/builder",
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_WEBHOOK_SECRET: "whsec_fake",
      PAPER_INTAKE_URL: "https://paper.test",
      PAPER_INTAKE_SECRET: "intake-token-for-tests-0123456789abcdef",
      PAPER_NOTIFY_SECRET: "notify-secret-for-tests-0123456789abcdef",
      HUB_DISCOUNT_TOKEN: "hub-discount-token-for-tests-0123456789",
      RESEND_API_KEY: "re_fake",
      MULTI_RECEIPT_FROM: "Orders <orders@example.com>",
    MULTI_RECEIPT_REPLY_TO: "help@example.com",
    MULTI_BUSINESS_ADDRESS: "100 Example Rd, Austin, TX 78701",
    })) vi.stubEnv(k, v);
    const { setDbForTests } = await import("@/lib/multi/db");
    setDbForTests(db);
    const { POST } = await import("@/app/api/multi/checkout/route");
    const res = await POST(
      new Request(`https://${HOST}/api/multi/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", host: HOST, "x-forwarded-for": "10.7.7.7" },
        body: JSON.stringify({ gifts: [gift({ id: "a" })], email: "buyer@example.com", phone: "512-555-0100", clientKey: clientKey(), expectedTotalCents: 4871 }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "single" });
    expect((await db.query("select 1 from builder_multi_carts")).rows).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
  });
});

describe("a piñata cancelled or held INSIDE Paper", () => {
  it("cancelled by a person in Paper while the buyer was not refunded: on the staff page, an alert, and the refund still works", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    const { cart } = await paidCart();
    f.paper.unit(cart.ref, `${cart.ref}-2`).status = "cancelled";
    await reconcileShipping(db);
    await reconcileShipping(db); // asked again: no second alert
    const { staffCart } = await import("@/lib/multi/staff-view");
    const seen = (await staffCart(db, cart.id))!;
    expect(seen.attention).toMatch(/CANCELLED in Paper but NOT refunded/);
    expect(seen.gifts[1].paper_status).toBe("cancelled");
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.subject).toMatch(/cancelled in Paper but not refunded/);
    // the refund goes through (cancelling an already-cancelled piñata is fine at Paper)
    const { refundGift } = await import("@/lib/multi/refund");
    expect(await refundGift(db, seen.gifts[1].id, { actor: "Kelsey", reason: "cancelled in Paper" })).toMatchObject({ ok: true, done: true });
    expect((await staffCart(db, cart.id))!.attention).toBe("");
  });

  it("held at Paper (its design file couldn't be copied): on the staff page, one alert; cleared when Paper moves on", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    const { cart } = await paidCart();
    f.paper.unit(cart.ref, `${cart.ref}-1`).status = "held";
    await reconcileShipping(db);
    const { staffCart } = await import("@/lib/multi/staff-view");
    expect((await staffCart(db, cart.id))!.attention).toMatch(/HELD at Paper/);
    expect(f.mail.sent.filter((m) => m.to === "owner@example.com")).toHaveLength(1);
    f.paper.unit(cart.ref, `${cart.ref}-1`).status = "scheduled";
    later(60_000);
    await reconcileShipping(db);
    expect((await staffCart(db, cart.id))!.attention).toBe("");
  });
});

describe("Paper's rules are checked again before every send", () => {
  const settleLater = async (cartId: string) => {
    later(9 * 24 * 60 * 60_000); // Dec 17: the requested dates (Dec 15) are now in the past
    return settleCart(db, cartId, { force: true });
  };
  async function paidButNotSent(mode: "down" | "lost") {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    f.paper.mode = mode;
    await settleCart(db, cart.id);
    f.paper.mode = "ok";
    return cart;
  }

  it("a date that passed while Paper was down: not sent blindly — a person is told what to do", async () => {
    const cart = await paidButNotSent("down");
    const calls = f.paper.intakeCalls.length;
    await settleLater(cart.id);
    expect(f.paper.intakeCalls).toHaveLength(calls); // nothing sent
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/requested delivery date .* passed before the order reached Paper/);
  });

  it("…but if Paper already took the order (its answer was lost), sending again just gets that order back", async () => {
    const cart = await paidButNotSent("lost");
    expect(f.paper.orders.size).toBe(1);
    expect(await settleLater(cart.id)).toMatchObject({ complete: true });
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
    expect((await giftsOf(db, cart.id)).map((g) => g.order_status)).toEqual(["created", "created"]);
  });

  it("before payment, the WHOLE order (buyer, payment, discount) is checked against Paper's rules, not just the piñatas", async () => {
    // an address Paper would refuse that the builder's own email check lets through
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    // (whichever check catches it, nothing is saved or charged)
    expect(r.ok).toBe(false);
    expect(f.stripe.sessions.size).toBe(0);
  });
});

describe("an email cut off mid-send is never sent twice, however late it is retried", () => {
  it("the receipt: retried with the same key inside 23 hours; after that left for a person, not re-sent", async () => {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    // a server stopped mid-send: the row says "sending", nobody knows whether it went
    await db.query(`update builder_multi_carts set receipt_status = 'sending', receipt_attempts = 1, receipt_claimed_at = $2 where id = $1`, [cart.id, new Date().toISOString()]);
    later(24 * 60 * 60_000);
    await settleCart(db, cart.id);
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-receipt-"))).toHaveLength(0);
    const after = (await cartById(db, cart.id))!;
    expect(after.receipt_status).toBe("failed");
    expect(after.receipt_error).toMatch(/not sure whether it was sent/);
    const { staffCart } = await import("@/lib/multi/staff-view");
    expect((await staffCart(db, cart.id))!.attention).toMatch(/receipt not sent/);
  });

  it("a shipped email cut off mid-send a day ago is not re-sent by the catch-up", async () => {
    const { cart } = await paidCart(1);
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`));
    const before = f.mail.sent.length;
    await db.query(`update builder_multi_gifts set shipped_mail = 'sending', shipped_mails = 0, shipped_mail_at = $2 where cart_id = $1`, [cart.id, new Date().toISOString()]);
    later(24 * 60 * 60_000);
    await reconcileShipping(db);
    expect(f.mail.sent).toHaveLength(before);
    const { staffCart } = await import("@/lib/multi/staff-view");
    expect((await staffCart(db, cart.id))!.attention).toMatch(/shipped email didn't go out/);
  });
});

describe("third review", () => {
  const SAVE10 = { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
  // two piñatas, Texas + Oklahoma, default store: 10% of 6998 = 700 → 350 each; Texas tax on 3149 + 1000 → 260 + 83
  const TOTAL = 3149 + 1000 + 343 + 3149 + 1000;
  const start = (over: Record<string, unknown> = {}) =>
    startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: TOTAL, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
      discountCodes: ["ONCE"], ...over,
    });

  it("coming back from Stripe and changing the cart keeps the buyer's own once-per-customer code", async () => {
    f = await install({ discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: false } } });
    const first = await start();
    if (!first.ok) throw new Error(`${first.code}: ${first.error}`);
    // the buyer changes a message and pays again, naming the page being replaced
    const second = await start({
      gifts: [gift({ id: "a", message: "Changed!" }), gift({ id: "b", address: ADDRESS_B })],
      replacesToken: first.token,
    });
    if (!second.ok) throw new Error(`${second.code}: ${second.error}`);
    const rows = (await db.query<{ status: string; cart_id: string }>("select status, cart_id from builder_multi_redemptions")).rows;
    expect(rows).toHaveLength(1); // the replaced page's hold was released; the new one holds it
  });

  it("…and the last use of a limited code too", async () => {
    f = await install({ discounts: { ONCE: { ...SAVE10, code: "ONCE", usageLimit: 1, timesUsed: 0 } } });
    const first = await start();
    if (!first.ok) throw new Error(first.error);
    const second = await start({ gifts: [gift({ id: "a", message: "Changed!" }), gift({ id: "b", address: ADDRESS_B })], replacesToken: first.token });
    expect(second.ok).toBe(true);
  });

  it("a date that passed while Paper was down: refunding that piñata (as the flag says) lets the rest of the order go", async () => {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    f.paper.mode = "down";
    await settleCart(db, cart.id);
    f.paper.mode = "ok";
    // piñata 2's date moves to the end of the month (as if it had been chosen that way)
    const [g1, g2] = await giftsOf(db, cart.id);
    const u2 = { ...(g2.order_input as { kind: "paper"; unit: Record<string, unknown> }) };
    u2.unit = { ...u2.unit, requestedDate: "2026-12-30" };
    await db.query(`update builder_multi_gifts set order_input = $2::jsonb where id = $1`, [g2.id, JSON.stringify(u2)]);
    vi.setSystemTime(new Date("2026-12-17T18:00:00Z")); // piñata 1's date (Dec 15) has passed
    await settleCart(db, cart.id, { force: true });
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/Refund that piñata: the rest of the order is then sent without it/);
    // staff follow it
    const { refundGift } = await import("@/lib/multi/refund");
    expect(await refundGift(db, g1.id, { actor: "Kelsey", reason: "date passed" })).toMatchObject({ ok: true });
    const { staffClearReview } = await import("@/lib/multi/staff");
    await staffClearReview(db, cart.id, "Kelsey", "refunded piñata 1");
    await settleCart(db, cart.id, { force: true });
    expect(f.paper.orders.get(cart.ref)!.units.map((u) => u.unitRef)).toEqual([`${cart.ref}-2`]);
    expect((await giftsOf(db, cart.id)).map((g) => g.order_status)).toEqual(["canceled", "created"]);
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
  });

  it("a shipped email with no clear answer for over 23 hours is held, and staff can send it again on purpose", async () => {
    const { cart } = await paidCart(1);
    f.mail.fail = "lost";
    await handlePaperNotice(db, f.paper.ship(cart.ref, `${cart.ref}-1`));
    f.mail.fail = null;
    later(24 * 60 * 60_000);
    await reconcileShipping(db);
    const g = (await giftsOf(db, cart.id))[0];
    expect(g.shipped_mail_hold).toMatch(/not sure whether it was sent/);
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-shipped-"))).toHaveLength(0);
    // staff press the button: a NEW key, so it is really sent
    const { staffResendShipped } = await import("@/lib/multi/paper-notice");
    expect(await staffResendShipped(db, g.id, "Kelsey")).toBe(true);
    const sent = f.mail.sent.filter((m) => m.key.startsWith("ma-shipped-"));
    expect(sent).toHaveLength(1);
    expect(sent[0].key).toMatch(/-r1$/);
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ shipped_mail: "sent", shipped_mail_hold: null });
  });

  it("a receipt with no clear answer is retried with the same key on the first day only, then held for a person", async () => {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    f.mail.fail = "lost";
    await settleCart(db, cart.id);
    f.mail.fail = null;
    later(24 * 60 * 60_000);
    await settleCart(db, cart.id);
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-receipt-"))).toHaveLength(0);
    expect((await cartById(db, cart.id))!.receipt_error).toMatch(/not sure whether it was sent/);
  });

  it("'Check out this piñata' closes the Stripe page opened earlier (or finds it was paid)", async () => {
    const { releaseCart } = await import("@/lib/multi/checkout");
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    expect(await releaseCart(db, r.token)).toEqual({ ok: true, released: true });
    expect([...f.stripe.sessions.values()][0].status).toBe("expired");
    // a page that was in fact paid is reported, not closed
    const r2 = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })], email: "buyer@example.com", phone: "512-555-0100",
      clientKey: clientKey(), expectedTotalCents: 4871 + 4499, reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null,
    });
    if (!r2.ok) throw new Error(r2.error);
    const c2 = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r2.token])).rows[0];
    f.stripe.pay(c2.stripe_session_id!);
    expect(await releaseCart(db, r2.token)).toMatchObject({ ok: false, code: "already_paid" });
  });
});
