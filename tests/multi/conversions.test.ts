import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import {
  googleAdsConversion,
  googleAdsSettings,
  metaCapiSettings,
  metaPurchaseEvent,
  purchaseEventId,
  sendConversions,
  sha256,
} from "@/lib/multi/conversions";
import type { Db } from "@/lib/multi/db";
import { recordPayment } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Round 2, contract D: server-side purchase conversions for Stripe-paid
 * group orders — Meta Conversions API and Google Ads click-conversion
 * upload, each behind its own switch and keys. (Every key and id here is
 * made up.)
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
  f = await install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder.pinatagrams.com";
const META_ON = { META_CAPI: "on", META_CAPI_TOKEN: "meta-token-for-tests", META_CAPI_PIXEL_ID: "1234567890" };
const GOOGLE_ON = {
  GOOGLE_ADS_CONVERSIONS: "on",
  GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
  GOOGLE_ADS_CONVERSION_ACTION_ID: "987654",
  GOOGLE_ADS_DEVELOPER_TOKEN: "dev-token-for-tests",
  GOOGLE_ADS_CLIENT_ID: "client-id-for-tests",
  GOOGLE_ADS_CLIENT_SECRET: "client-secret-for-tests",
  GOOGLE_ADS_REFRESH_TOKEN: "refresh-token-for-tests",
};
const stubEnv = (o: Record<string, string>) => Object.entries(o).forEach(([k, v]) => vi.stubEnv(k, v));

async function paidCart(over: Partial<StartInput> = {}) {
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "Buyer@Example.com",
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    analytics: { fbp: "fb.1.1700000000.111", fbc: "fb.1.1700000000.AbCd", gclid: "Cj0KCQiA-testclickid" },
    clientIp: "203.0.113.7",
    clientUa: "Mozilla/5.0 (test)",
    ...over,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  let cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  // a real (live) payment
  await db.query(`update builder_multi_carts set livemode = true where id = $1`, [cart.id]);
  cart = (await cartById(db, cart.id))!;
  return { cart, gifts: await giftsOf(db, cart.id) };
}

type Call = { url: string; headers: Record<string, string>; body: string };
function recordFetch(answer: (url: string) => Response = () => new Response("{}", { status: 200 })): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body ?? "") });
    if (url.includes("oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "access-for-tests" }), { status: 200 });
    return answer(url);
  }) as typeof fetch);
  return calls;
}

describe("the switches", () => {
  it("both off by default; each needs its switch AND all its keys", () => {
    expect(metaCapiSettings().on).toBe(false);
    expect(googleAdsSettings().on).toBe(false);
    vi.stubEnv("META_CAPI", "on");
    expect(metaCapiSettings().on).toBe(false); // no token
    vi.stubEnv("META_CAPI_TOKEN", "t");
    expect(metaCapiSettings().on).toBe(true);
    stubEnv({ ...GOOGLE_ON, GOOGLE_ADS_REFRESH_TOKEN: "" });
    expect(googleAdsSettings().on).toBe(false);
    vi.stubEnv("GOOGLE_ADS_REFRESH_TOKEN", "r");
    expect(googleAdsSettings()).toMatchObject({ on: true, customerId: "1234567890" });
  });
});

describe("what is sent", () => {
  it("Meta: a Purchase with the cart's event id, value and order id; the email hashed only with the opt-in", async () => {
    stubEnv(META_ON);
    const { cart, gifts } = await paidCart();
    const e = metaPurchaseEvent(cart, gifts);
    expect(e).toMatchObject({
      event_name: "Purchase",
      event_id: purchaseEventId(cart),
      action_source: "website",
      event_source_url: `https://${HOST}/send`,
      user_data: { fbp: "fb.1.1700000000.111", fbc: "fb.1.1700000000.AbCd", client_ip_address: "203.0.113.7", client_user_agent: "Mozilla/5.0 (test)" },
      custom_data: { currency: "usd", value: 93.7, order_id: "MA-1001", num_items: 2 },
    });
    expect((e.user_data as Record<string, unknown>).em).toBeUndefined(); // not opted in
    const optedIn = { ...cart, marketing_opt_in: true };
    expect((metaPurchaseEvent(optedIn, gifts).user_data as Record<string, unknown>).em).toEqual([sha256("buyer@example.com")]);
    vi.stubEnv("CONVERSIONS_EMAIL", "all");
    expect((metaPurchaseEvent(cart, gifts).user_data as Record<string, unknown>).em).toEqual([sha256("buyer@example.com")]);
    // never the plain email, never a recipient
    expect(JSON.stringify(metaPurchaseEvent(cart, gifts))).not.toMatch(/example\.com|Sam Rivera|Example St/);
  });

  it("Google Ads: the click id, the value, the order id; the hashed email and consent only with the opt-in; nothing without either", async () => {
    const { cart } = await paidCart();
    const c = googleAdsConversion(cart, "1234567890", "987654")!;
    expect(c).toMatchObject({
      conversionAction: "customers/1234567890/conversionActions/987654",
      conversionValue: 93.7,
      currencyCode: "USD",
      orderId: "MA-1001",
      gclid: "Cj0KCQiA-testclickid",
      consent: { adUserData: "DENIED" },
    });
    expect(c.conversionDateTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+00:00$/);
    expect(c.userIdentifiers).toBeUndefined();
    const opted = googleAdsConversion({ ...cart, marketing_opt_in: true }, "1234567890", "987654")!;
    expect(opted).toMatchObject({ userIdentifiers: [{ hashedEmail: sha256("buyer@example.com") }], consent: { adUserData: "GRANTED" } });
    expect(googleAdsConversion({ ...cart, analytics: { ...cart.analytics, gclid: undefined } }, "1234567890", "987654")).toBeNull();
  });

  it("the buyer's IP and browser are kept only while Meta's switch is on", async () => {
    const off = await paidCart();
    expect(off.cart.analytics).not.toHaveProperty("clientIp");
    expect(off.cart.analytics).toMatchObject({ fbp: "fb.1.1700000000.111", gclid: "Cj0KCQiA-testclickid" });
    stubEnv(META_ON);
    const metaOn = await paidCart({ gifts: [gift({ id: "c" }), gift({ id: "d", address: ADDRESS_B })] });
    expect(metaOn.cart.analytics).toMatchObject({ clientIp: "203.0.113.7", clientUa: "Mozilla/5.0 (test)" });
  });
});

describe("sending", () => {
  it("real payments on the production site only, once per platform per cart", async () => {
    stubEnv({ ...META_ON, ...GOOGLE_ON });
    const { cart, gifts } = await paidCart();
    let calls = recordFetch();
    await sendConversions(db, cart, gifts);
    expect(calls).toHaveLength(0); // not the production site
    vi.stubEnv("VERCEL_ENV", "production");
    await sendConversions(db, { ...cart, livemode: false }, gifts);
    expect(calls).toHaveLength(0); // a test payment
    await sendConversions(db, cart, gifts);
    const meta = calls.find((c) => c.url.startsWith("https://graph.facebook.com/"))!;
    expect(meta.url).toBe("https://graph.facebook.com/v24.0/1234567890/events");
    expect(JSON.parse(meta.body)).toMatchObject({ data: [{ event_name: "Purchase", event_id: purchaseEventId(cart) }], access_token: "meta-token-for-tests" });
    const ads = calls.find((c) => c.url.includes("googleads.googleapis.com"))!;
    expect(ads.url).toBe("https://googleads.googleapis.com/v22/customers/1234567890:uploadClickConversions");
    expect(ads.headers).toMatchObject({ authorization: "Bearer access-for-tests", "developer-token": "dev-token-for-tests" });
    expect(JSON.parse(ads.body)).toMatchObject({ partialFailure: true, conversions: [{ orderId: "MA-1001" }] });
    expect(await cartById(db, cart.id)).toMatchObject({ meta_capi: "sent", google_ads: "sent" });
    calls = recordFetch();
    await sendConversions(db, (await cartById(db, cart.id))!, gifts);
    expect(calls).toHaveLength(0);
  });

  it("the daily sweep tries a failed one again (within Meta's week); Google's 'already counted' answer is sent", async () => {
    stubEnv({ ...META_ON, ...GOOGLE_ON, VERCEL_ENV: "production" });
    const { cart, gifts } = await paidCart();
    recordFetch((url) =>
      url.includes("graph.facebook.com")
        ? new Response("{}", { status: 500 })
        : new Response(JSON.stringify({ partialFailureError: { message: "Conversion already exists for this order id" } }), { status: 200 }),
    );
    await sendConversions(db, cart, gifts);
    expect(await cartById(db, cart.id)).toMatchObject({ meta_capi: "failed", google_ads: "sent" });
    const { sweep } = await import("@/lib/multi/sweep");
    const calls = recordFetch();
    await sweep(db);
    expect(calls.filter((c) => c.url.includes("graph.facebook.com"))).toHaveLength(1);
    expect(await cartById(db, cart.id)).toMatchObject({ meta_capi: "sent" });
  });

  it("a platform that says no is marked failed and tried again later; Google with nothing to match is skipped", async () => {
    stubEnv({ ...META_ON, ...GOOGLE_ON, VERCEL_ENV: "production" });
    const { cart, gifts } = await paidCart({ analytics: {} });
    recordFetch((url) => (url.includes("graph.facebook.com") ? new Response("{}", { status: 500 }) : new Response("{}")));
    await sendConversions(db, cart, gifts);
    expect(await cartById(db, cart.id)).toMatchObject({ meta_capi: "failed", google_ads: "skipped" });
    const calls = recordFetch();
    await sendConversions(db, (await cartById(db, cart.id))!, gifts);
    expect(calls.filter((c) => c.url.includes("graph.facebook.com"))).toHaveLength(1);
    expect(await cartById(db, cart.id)).toMatchObject({ meta_capi: "sent", google_ads: "skipped" });
  });
});
