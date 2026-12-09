import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/lib/multi/db";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import {
  assign,
  DRAW_COOKIE,
  BACK_COOKIE,
  setKill,
  shareBasisPoints,
  singleBlocker,
  tokenFromPendingId,
} from "@/lib/multi/single-share";
import { compareSinglePaths } from "@/lib/multi/single-compare";
import { SINGLE_SUBMIT_TEXT } from "@/lib/multi/stripe";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_B, line, NOW } from "../helpers/fixtures";
import { runCheckout } from "../helpers/harness";
import { freshDb, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Phase 3: a share of single-piñata carts pays on Stripe (the group path,
 * as an order of one) instead of Shopify. Off by default; sticky per
 * visitor; recorded on the cart and in analytics; a kill switch; anything
 * the Stripe path can't do goes to Shopify.
 */

let db: Db;
let pg: PGlite;
let f: Fakes;
beforeAll(async () => {
  ({ db, pg } = await freshDb());
});
const ALL = {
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
};
beforeEach(async () => {
  await wipe(pg);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  f = await install();
  for (const [k, v] of Object.entries(ALL)) vi.stubEnv(k, v);
  // as deployed (cookies are Secure in a production build)
  vi.stubEnv("NODE_ENV", "production");
  (await import("@/lib/multi/db")).setDbForTests(db);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const VISITOR = "testvisitor01";
const cookie = (draw: number, extra = "") => ({ cookie: `${DRAW_COOKIE}=${draw}.${VISITOR}${extra}` });
const checkout = async (body: unknown, headers: Record<string, string> = {}) => {
  const r = await runCheckout(f.hub, body, { headers });
  return { ...r, setCookies: r.setCookies ?? [] };
};
const carts = async () => (await db.query<CartRow>("select * from builder_multi_carts order by created_at")).rows;
const rows = async () =>
  (await db.query<Record<string, unknown>>("select * from builder_pay_checkouts order by at, id")).rows;
const attrs = (draft: unknown) =>
  Object.fromEntries(((draft as { customAttributes: { key: string; value: string }[] }).customAttributes ?? []).map((a) => [a.key, a.value]));

describe("the share setting", () => {
  it("reads a percentage with up to two decimals; anything else is off", () => {
    const at = (v: string) => {
      vi.stubEnv("SINGLE_STRIPE_SHARE", v);
      return shareBasisPoints();
    };
    expect(at("")).toBe(0);
    expect(at("0")).toBe(0);
    expect(at("abc")).toBe(0);
    expect(at("-5")).toBe(0);
    expect(at("101")).toBe(0);
    expect(at("5%")).toBe(0);
    expect(at("5")).toBe(500);
    expect(at("0.5")).toBe(50);
    expect(at("12.25")).toBe(1225);
    expect(at("100")).toBe(10_000);
  });

  it("draws once per visitor, keeps the draw in a cookie, and compares it with the share", () => {
    const fresh = assign(null, 500);
    expect(fresh.setCookies).toHaveLength(1);
    expect(fresh.setCookies[0]).toMatch(new RegExp(`^${DRAW_COOKIE}=${fresh.draw}\\.${fresh.visitor}; Path=/; Max-Age=15552000; SameSite=Lax; HttpOnly; Secure$`));
    expect(assign(`${DRAW_COOKIE}=499.${VISITOR}`, 500)).toMatchObject({ draw: 499, visitor: VISITOR, assigned: "stripe", setCookies: [] });
    expect(assign(`${DRAW_COOKIE}=500.${VISITOR}`, 500)).toMatchObject({ draw: 500, assigned: "shopify", setCookies: [] });
    // an older cookie (the draw alone) keeps its draw and is given a visitor id
    const older = assign(`${DRAW_COOKIE}=499`, 500);
    expect(older).toMatchObject({ draw: 499, assigned: "stripe" });
    expect(older.setCookies[0]).toMatch(new RegExp(`^${DRAW_COOKIE}=499\\.${older.visitor};`));
    // raising the share keeps everyone already on Stripe, and adds more
    expect(assign(`${DRAW_COOKIE}=499`, 1000).assigned).toBe("stripe");
    expect(assign(`${DRAW_COOKIE}=500`, 1000).assigned).toBe("stripe");
    // a tampered cookie is drawn again
    expect(assign(`${DRAW_COOKIE}=99999`, 500).setCookies).toHaveLength(1);
    expect(assign(`x=1; ${BACK_COOKIE}=1; ${DRAW_COOKIE}=3`, 500)).toMatchObject({ cameBack: true, draw: 3 });
  });

  it("the cookie is Secure in a production build only (next dev over http would drop it)", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(assign(null, 500).setCookies[0]).toMatch(/HttpOnly$/);
  });

  it("sends to Shopify what the Stripe path can't do", () => {
    const one = { lines: [line()] };
    expect(singleBlocker(one)).toBeNull();
    expect(singleBlocker({ lines: [line(), line({ id: "l2" })] })).toBe("not_one_line");
    expect(singleBlocker({ lines: [line({ qty: 2 })] })).toBe("not_one_piece");
    expect(singleBlocker({ ...one, sendInvoice: true })).toBe("invoice");
    expect(singleBlocker({ ...one, supersedes: { draftOrderId: "gid://shopify/DraftOrder/1", nonce: "a".repeat(32) } })).toBe(
      "replaces_shopify_draft",
    );
    expect(singleBlocker({ ...one, supersedes: { draftOrderId: `stripe:${"t".repeat(32)}`, nonce: "a".repeat(32) } })).toBeNull();
    expect(singleBlocker({ ...one, discountCodes: ["SAVE10"] })).toBe("code_without_email");
    expect(singleBlocker({ ...one, discountCodes: ["SAVE10"], email: "buyer@example.com" })).toBeNull();
    expect(tokenFromPendingId(`stripe:${"t".repeat(32)}`)).toBe("t".repeat(32));
    expect(tokenFromPendingId("stripe:../x")).toBeNull();
    expect(tokenFromPendingId("gid://shopify/DraftOrder/1")).toBeNull();
  });
});

describe("the checkout route with the share setting", () => {
  it("off (unset): no cookie, no attribute, no row — today's checkout", async () => {
    const r = await checkout({ lines: [line()] }, cookie(0));
    expect(r.status).toBe(200);
    expect(r.setCookies).toEqual([]);
    expect(Object.keys(attrs(r.draftInputs[0])).filter((k) => k.startsWith("_pay"))).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("\"Shopify only\" (the ordering connector's source \"mcp\", or payPath \"shopify\"): never drawn, even at 100%", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    for (const flag of [{ source: "mcp" }, { payPath: "shopify" }]) {
      // a visitor already drawn for Stripe, and one with no cookie (the connector sends none)
      for (const headers of [cookie(0), {}]) {
        const r = await checkout({ lines: [line()], ...flag }, headers);
        expect(r.status).toBe(200);
        expect(r.draftInputs).toHaveLength(1);
        expect(r.setCookies).toEqual([]);
        expect(Object.keys(attrs(r.draftInputs[0])).filter((k) => k.startsWith("_pay"))).toEqual([]);
        expect((r.json as { payPath?: string }).payPath).not.toBe("stripe");
      }
    }
    expect(await rows()).toEqual([]);
    expect(f.stripe.sessions.size).toBe(0);
    // without the flag, the same visitor is drawn for Stripe as usual
    expect((await checkout({ lines: [line()] }, cookie(0))).draftInputs).toEqual([]);
  });

  it("\"Shopify only\" replacing a Stripe page still closes that page first", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line()] }, cookie(1));
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    const [cart] = await carts();
    const again = await checkout({ lines: [line()], payPath: "shopify", supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } }, cookie(1));
    expect(again.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.get(cart.stripe_session_id!)!.status).toBe("expired");
  });

  it("set but not fully set up (a group-order setting missing): today's checkout", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    vi.stubEnv("RESEND_API_KEY", "");
    const r = await checkout({ lines: [line()] });
    expect(r.setCookies).toEqual([]);
    expect(r.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("drawn for Stripe: Stripe's page, no Shopify draft, recorded on the cart and in the comparison", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "5");
    const r = await checkout({ lines: [line()] }, cookie(42));
    expect(r.status).toBe(200);
    expect(r.draftInputs).toEqual([]);
    const j = r.json as { dryRun: boolean; payPath: string; orders: { draftOrderId: string; invoiceUrl: string; groupKey: string }[] };
    expect(j.dryRun).toBe(false);
    expect(j.payPath).toBe("stripe");
    expect(j.orders[0].invoiceUrl).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const [cart] = await carts();
    expect(cart.kind).toBe("single");
    expect(cart.pay_draw).toBe(42);
    expect(cart.analytics).toMatchObject({ payPath: "stripe", payDraw: 42 });
    expect(cart.buyer_email).toBe("");
    expect(j.orders[0].draftOrderId).toBe(`stripe:${cart.token}`);
    // Stripe's page: asks the email itself, says how to pay another way,
    // and its back arrow closes the page and goes to the cart
    const session = [...f.stripe.sessions.values()][0];
    expect(session.input.email).toBe("");
    expect(session.input.kind).toBe("single");
    expect(session.input.cancelUrl).toBe(`https://builder.pinatagrams.com/api/multi/single-back?c=${cart.token}`);
    const { sessionParams } = await import("@/lib/multi/stripe");
    const params = sessionParams(session.input) as Record<string, unknown>;
    expect(params.customer_email).toBeUndefined();
    expect(params.custom_text).toEqual({ submit: { message: SINGLE_SUBMIT_TEXT } });
    expect((params.payment_intent_data as { description: string }).description).toBe(`Piñatagrams order ${cart.ref}`);
    expect(await rows()).toMatchObject([{ draw: 42, share_bp: 500, assigned: "stripe", path: "stripe", reason: null, cart_id: cart.id }]);
    // the visitor already had a draw: no new cookie
    expect(r.setCookies).toEqual([]);
  });

  it("drawn for Shopify: the Shopify draft, with attributes that say so, and a cookie for a new visitor", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "5");
    const r = await checkout({ lines: [line()] }, cookie(9000));
    expect(r.draftInputs).toHaveLength(1);
    const a = attrs(r.draftInputs[0]);
    expect(a._payPath).toBe("shopify");
    expect(a._payAssigned).toBe("shopify");
    expect(a._payCheckout).toMatch(/^pc_/);
    expect(await rows()).toMatchObject([{ assigned: "shopify", path: "shopify", reason: null, id: a._payCheckout }]);
    const fresh = await checkout({ lines: [line()] });
    expect(fresh.setCookies.some((c) => c.startsWith(`${DRAW_COOKIE}=`))).toBe(true);
  });

  it("a cart of more than one piñata is today's checkout: no attributes, not compared", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line(), line({ id: "l2" })] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect(Object.keys(attrs(r.draftInputs[0])).filter((k) => k.startsWith("_pay"))).toEqual([]);
    expect(await rows()).toEqual([]);
    const two = await checkout({ lines: [line({ qty: 2 })] }, cookie(1));
    expect(two.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.size).toBe(0);
  });

  it("a code the Stripe path doesn't take sends the cart to Shopify, with the reason recorded", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line()], discountCodes: ["NOPE"], email: "buyer@example.com" }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect(attrs(r.draftInputs[0])._payAssigned).toBe("stripe");
    expect(await rows()).toMatchObject([{ assigned: "stripe", path: "shopify", reason: "stripe_code_not_taken" }]);
    const noEmail = await checkout({ lines: [line()], discountCodes: ["NOPE"] }, cookie(1));
    expect(noEmail.draftInputs).toHaveLength(1);
    expect((await rows()).map((x) => x.reason).sort()).toEqual(["code_without_email", "stripe_code_not_taken"]);
  });

  it("FedEx to a PO box (Priority needs the buyer's OK, which this page doesn't ask) goes to Shopify", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line({ address: { ...ADDRESS_B, address1: "PO Box 123" } })] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect((await rows()).at(-1)).toMatchObject({ path: "shopify", reason: "stripe_priority_unconfirmed" });
  });

  it("Paper not answering its dry run sends the cart to Shopify (nothing charged on Stripe)", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    f.paper.dryRunMode = "down";
    const r = await checkout({ lines: [line()] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.size).toBe(0);
    expect((await rows()).at(-1)).toMatchObject({ path: "shopify", reason: "stripe_paper_unavailable" });
  });

  it("the staff kill switch returns everyone to Shopify at once, exactly as today", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    await setKill(db, true, "Sam");
    const r = await checkout({ lines: [line()] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect(r.setCookies).toEqual([]);
    expect(Object.keys(attrs(r.draftInputs[0])).filter((k) => k.startsWith("_pay"))).toEqual([]);
    expect(await rows()).toEqual([]);
    await setKill(db, false, "Sam");
    const back = await checkout({ lines: [line()] }, cookie(1));
    expect(back.draftInputs).toEqual([]);
  });

  it("the environment kill switch does the same", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    vi.stubEnv("SINGLE_STRIPE_KILL", "on");
    const r = await checkout({ lines: [line()] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect(r.setCookies).toEqual([]);
  });

  it("a buyer who came back from Stripe's page checks out on Shopify next (gift cards live there)", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line()] }, cookie(1, `; ${BACK_COOKIE}=1`));
    expect(r.draftInputs).toHaveLength(1);
    expect(r.setCookies).toContain(`${BACK_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`);
    expect((await rows()).at(-1)).toMatchObject({ assigned: "stripe", path: "shopify", reason: "came_back" });
  });
});

describe("after Stripe's page", () => {
  async function openSingle() {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    const r = await checkout({ lines: [line()] }, cookie(1));
    const [cart] = await carts();
    return { r, cart };
  }

  it("paid: the email comes from Stripe, Paper gets one unit, the paid event says pay_path stripe", async () => {
    const { cart } = await openSingle();
    f.stripe.pay(cart.stripe_session_id!, { customer_details: { email: "buyer@example.com", name: "Alex Buyer" } });
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    await settleCart(db, cart.id);
    const paid = (await carts())[0];
    expect(paid.status).toBe("paid");
    expect(paid.buyer_email).toBe("buyer@example.com");
    expect(paid.needs_review).toBeNull();
    const body = f.paper.intakeCalls.at(-1)!.body as { channel: string; buyer: { email: string }; units: unknown[] };
    expect(body.channel).toBe("builder-multi");
    expect(body.buyer.email).toBe("buyer@example.com");
    expect(body.units).toHaveLength(1);
    expect(f.mail.sent.some((m) => m.to === "buyer@example.com")).toBe(true);
    expect(f.paidEvents.at(-1)).toMatchObject({ properties: { pay_path: "stripe", pay_draw: 1, recipients: 1 } });
    const cmp = await compareSinglePaths(db, 30, NOW.getTime() + 60_000);
    expect(cmp.byAssignment.stripe).toMatchObject({ checkouts: 1, paid: 1, conversion: 1, averageCents: paid.paid_cents, refundedOrders: 0, problems: 0 });
  });

  it("paid with no email anywhere: held for a person, nothing sent", async () => {
    const { cart } = await openSingle();
    f.stripe.pay(cart.stripe_session_id!, { customer_details: { email: null, name: null } });
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    await settleCart(db, cart.id);
    expect((await carts())[0].needs_review).toMatch(/no email/);
    expect(f.paper.intakeCalls).toHaveLength(0);
  });

  it("the page's pending-order check knows the stripe: ids (open, paid, gone)", async () => {
    const { r, cart } = await openSingle();
    const id = (r.json as { orders: { draftOrderId: string }[] }).orders[0].draftOrderId;
    const { POST } = await import("@/app/api/order-status/route");
    const ask = async (draftOrderId: string) =>
      (
        await (
          await POST(
            new Request("https://builder.pinatagrams.com/api/order-status", {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-forwarded-for": "10.9.9.9" },
              body: JSON.stringify({ draftOrderId }),
            }),
          )
        ).json()
      ).status;
    expect(await ask(id)).toBe("open");
    expect(await ask(`stripe:${"x".repeat(32)}`)).toBe("gone");
    f.stripe.pay(cart.stripe_session_id!, { customer_details: { email: "buyer@example.com", name: null } });
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    expect(await ask(id)).toBe("paid");
  });

  it("Stripe's back arrow closes the page, notes the buyer came back, and goes to the cart", async () => {
    const { cart } = await openSingle();
    const { GET } = await import("@/app/api/multi/single-back/route");
    const res = await GET(
      new Request(`https://builder.pinatagrams.com/api/multi/single-back?c=${cart.token}`, {
        headers: { host: "builder.pinatagrams.com", "x-forwarded-for": "10.9.9.8" },
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://builder.pinatagrams.com/cart");
    expect(res.headers.getSetCookie()).toContain(`${BACK_COOKIE}=1; Path=/; Max-Age=86400; SameSite=Lax; HttpOnly; Secure`);
    expect((await carts())[0].status).toBe("expired");
    expect(f.stripe.sessions.get(cart.stripe_session_id!)!.status).toBe("expired");
  });

  it("changing the order replaces the Stripe page (the old one is closed first)", async () => {
    const { r, cart } = await openSingle();
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    const again = await checkout(
      { lines: [line({ message: "Happy birthday!\nLove, Alex" })], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } },
      cookie(1),
    );
    expect(again.draftInputs).toEqual([]);
    expect((await carts()).map((c) => c.status)).toEqual(["expired", "awaiting_payment"]);
    expect(f.stripe.sessions.get(cart.stripe_session_id!)!.status).toBe("expired");
  });

  it("changing it into a cart of two (Shopify) still closes the Stripe page first", async () => {
    const { r } = await openSingle();
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    const again = await checkout(
      { lines: [line(), line({ id: "l2" })], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } },
      cookie(1),
    );
    expect(again.draftInputs).toHaveLength(1);
    expect((await carts())[0].status).toBe("expired");
  });

  it("a replaced Stripe page that was paid a moment ago: that order stands, and this checkout goes on (never stuck on a 409)", async () => {
    const { r, cart } = await openSingle();
    f.stripe.pay(cart.stripe_session_id!, { customer_details: { email: "buyer@example.com", name: null } });
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    const again = await checkout({ lines: [line()], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } }, cookie(1));
    expect(again.status).toBe(200);
    expect((again.json as { payPath: string }).payPath).toBe("stripe");
    expect((await carts()).map((c) => c.status)).toEqual(["paid", "awaiting_payment"]);
  });

  it("the kill switch flipped while a Stripe page is open: the next checkout (Shopify) still closes that page first", async () => {
    const { r, cart } = await openSingle();
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    await setKill(db, true, "Sam");
    const again = await checkout({ lines: [line()], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } }, cookie(1));
    expect(again.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.get(cart.stripe_session_id!)!.status).toBe("expired");
    expect((await carts())[0].status).toBe("expired");
  });

  it("the share set back to 0 while a Stripe page is open: the same", async () => {
    const { r, cart } = await openSingle();
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    vi.stubEnv("SINGLE_STRIPE_SHARE", "");
    const again = await checkout({ lines: [line()], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } }, cookie(1));
    expect(again.draftInputs).toHaveLength(1);
    expect(f.stripe.sessions.get(cart.stripe_session_id!)!.status).toBe("expired");
  });

  it("the earlier page can't be closed for sure (Stripe silent): no Shopify draft either", async () => {
    const { r } = await openSingle();
    const old = (r.json as { orders: { draftOrderId: string; nonce: string }[] }).orders[0];
    f.stripe.down = true;
    const again = await checkout({ lines: [line()], supersedes: { draftOrderId: old.draftOrderId, nonce: old.nonce } }, cookie(1));
    expect(again.status).toBeGreaterThanOrEqual(500);
    expect(again.draftInputs).toEqual([]);
  });
});

describe("after the phase-3 review", () => {
  it("a Stripe attempt that fails after saving its cart closes that cart (no payable page left behind)", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "100");
    f.stripe.createSession = async () => {
      throw new Error("Stripe hiccup");
    };
    const r = await checkout({ lines: [line()] }, cookie(1));
    expect(r.draftInputs).toHaveLength(1);
    expect((await carts()).map((c) => c.status)).toEqual(["expired"]);
    expect((await rows()).at(-1)).toMatchObject({ path: "shopify", reason: "stripe_payment_unavailable" });
  });

  it("a Shopify checkout that makes no draft is not counted", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "5");
    const r = await checkout({ lines: [line({ styleId: "no-such-body" })] }, cookie(9000));
    expect(r.status).not.toBe(200);
    expect(await rows()).toEqual([]);
  });

  it("the comparison counts visitors as well as checkouts", async () => {
    vi.stubEnv("SINGLE_STRIPE_SHARE", "5");
    await checkout({ lines: [line()] }, cookie(9000));
    await checkout({ lines: [line()] }, cookie(9000));
    await checkout({ lines: [line()] }, { cookie: `${DRAW_COOKIE}=9001.othervisitor1` });
    const cmp = await compareSinglePaths(db, 30, NOW.getTime() + 60_000);
    expect(cmp.byAssignment.shopify).toMatchObject({ visitors: 2, checkouts: 3 });
  });
});
