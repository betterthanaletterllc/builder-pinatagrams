import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { shippedEmail } from "@/lib/multi/receipt";
import type { SessionInput } from "@/lib/multi/stripe";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftRow, PaperUnit } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, LIBRARY_GRAPHIC, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/** Pins the review fixes in lib/multi/checkout (and the helpers it uses). */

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
// default store: 3499 + 1000; Texas tax 289 + 83 → 4871; Oklahoma → 4499
const ONE_TX = 4871;
const TWO = [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })];
const TWO_TOTAL = 4871 + 4499;
const SAVE10 = { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
// 10% of 6998 = 700 → 350 each; Texas taxes 3149 + 1000 → 260 + 83
const SAVE10_TOTAL = 3149 + 1000 + 343 + 3149 + 1000;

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

const carts = async () => (await db.query<CartRow>("select * from builder_multi_carts order by created_at, ref")).rows;
const held = async (cartId: string) =>
  (await db.query<{ code: string; status: string }>("select code, status from builder_multi_redemptions where cart_id = $1", [cartId])).rows;
const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const unit = (g: GiftRow): PaperUnit => {
  if (g.order_input.kind !== "paper") throw new Error("expected the Paper route");
  return g.order_input.unit;
};

/** Make the next createSession throw (once), recording what it was asked. */
function failNextSession(): SessionInput[] {
  const seen: SessionInput[] = [];
  const real = f.stripe.createSession.bind(f.stripe);
  let failed = false;
  f.stripe.createSession = async (input) => {
    seen.push(input);
    if (!failed) {
      failed = true;
      throw new Error("boom");
    }
    return real(input);
  };
  return seen;
}

describe("a retry of the same key", () => {
  it("with a different total than the saved cart → cart_changed; no new page; the saved cart untouched", async () => {
    const key = clientKey();
    const first = await start({ clientKey: key });
    if (!first.ok) throw new Error(first.error);
    const [before] = await carts();

    const r = await start({ clientKey: key, expectedTotalCents: TWO_TOTAL + 1 });
    expect(r).toMatchObject({ ok: false, status: 409, code: "cart_changed" });
    expect(f.stripe.sessions.size).toBe(1);
    const all = await carts();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual(before);

    const same = await start({ clientKey: key });
    expect(same).toEqual({ ok: true, url: first.url, token: first.token, ref: first.ref });
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("a cart saved without a payment page: a retry within 10 minutes opens it", async () => {
    const key = clientKey();
    failNextSession();
    expect(await start({ clientKey: key })).toMatchObject({ ok: false, code: "payment_unavailable" });
    const [saved] = await carts();
    expect(saved.stripe_session_id).toBeNull();
    later(9 * 60_000);
    const r = await start({ clientKey: key });
    expect(r.ok).toBe(true);
    expect(f.stripe.sessions.size).toBe(1);
    expect((await cartById(db, saved.id))!.stripe_session_id).not.toBeNull();
  });

  it("a cart saved without a payment page: a retry after more than 10 minutes → expired, its held codes released", async () => {
    f = await install({ discounts: { SAVE10 } });
    const key = clientKey();
    failNextSession();
    expect(await start({ clientKey: key, discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL })).toMatchObject({
      ok: false,
      code: "payment_unavailable",
    });
    const [saved] = await carts();
    expect(saved.stripe_session_id).toBeNull();
    expect(await held(saved.id)).toEqual([{ code: "SAVE10", status: "held" }]);

    later(10 * 60_000 + 1000);
    const r = await start({ clientKey: key, discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    expect(r).toMatchObject({ ok: false, status: 409, code: "expired" });
    expect(f.stripe.sessions.size).toBe(0);
    expect((await cartById(db, saved.id))!.status).toBe("expired");
    expect(await held(saved.id)).toEqual([]);
  });

  it("asks Stripe for the same expiry on the retry: counted from when the cart was saved", async () => {
    const key = clientKey();
    const seen = failNextSession();
    await start({ clientKey: key });
    later(5 * 60_000);
    expect((await start({ clientKey: key })).ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1].expiresAt).toBe(seen[0].expiresAt);
    expect(seen[0].expiresAt).toBe(NOW.getTime() / 1000 + 3600);
  });
});

describe("replacing an earlier cart", () => {
  it("whose page was open: the page is expired at Stripe and its held codes are released", async () => {
    f = await install({ discounts: { SAVE10 } });
    const first = await start({ discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    if (!first.ok) throw new Error(first.error);
    const [old] = await carts();
    expect(await held(old.id)).toHaveLength(1);

    const second = await start({ gifts: [TWO[0]], expectedTotalCents: ONE_TX, replacesToken: first.token });
    expect(second.ok).toBe(true);
    expect((await cartById(db, old.id))!.status).toBe("expired");
    expect(f.stripe.sessions.get(old.stripe_session_id!)!.status).toBe("expired");
    expect(await held(old.id)).toEqual([]);
  });

  it("whose page never opened: marked expired without asking Stripe", async () => {
    f = await install({ discounts: { SAVE10 } });
    failNextSession();
    const firstKey = clientKey();
    await start({ clientKey: firstKey, discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL });
    const [old] = await carts();
    expect(old.stripe_session_id).toBeNull();
    const expire = vi.spyOn(f.stripe, "expireSession");
    const retrieve = vi.spyOn(f.stripe, "retrieveSession");

    const second = await start({ gifts: [TWO[0]], expectedTotalCents: ONE_TX, replacesToken: old.token });
    expect(second.ok).toBe(true);
    expect(expire).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    expect((await cartById(db, old.id))!.status).toBe("expired");
    expect(await held(old.id)).toEqual([]);
    // and a late retry of the old key can't open a page for it
    expect(await start({ clientKey: firstKey, discountCodes: ["SAVE10"], expectedTotalCents: SAVE10_TOTAL })).toMatchObject({
      ok: false,
      code: "expired",
    });
    expect(f.stripe.sessions.size).toBe(1);
  });
});

describe("what is sent on", () => {
  it("a 9-digit ZIP without a hyphen goes to Paper as ZIP+4", async () => {
    const r = await start({ gifts: [gift({ id: "z", address: { ...ADDRESS_A, zip: "787011234" } })], expectedTotalCents: ONE_TX });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const [cart] = await carts();
    const [g] = await giftsOf(db, cart.id);
    expect(unit(g).recipient.zip).toBe("78701-1234");
  });

  it("MULTI_REF_PREFIX sets the letters of the cart and gift references", async () => {
    vi.stubEnv("MULTI_REF_PREFIX", "MT");
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    expect(r.ref).toBe("MT-1001");
    const [cart] = await carts();
    expect((await giftsOf(db, cart.id)).map((g) => g.ref)).toEqual(["MT-1001-1", "MT-1001-2"]);
    expect(unit((await giftsOf(db, cart.id))[0]).unitRef).toBe("MT-1001-1");
  });

  it("an invalid MULTI_REF_PREFIX falls back to MA", async () => {
    vi.stubEnv("MULTI_REF_PREFIX", "m1");
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    expect(r.ref).toBe("MA-1001");
  });

  it("a recipient name with a line break never reaches a payment line or an email subject with one", async () => {
    const name = "Sam Rivera\r\nBcc: x@example.com";
    const r = await start({ gifts: [gift({ id: "n", address: { ...ADDRESS_A, name } })], expectedTotalCents: ONE_TX });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    const session = [...f.stripe.sessions.values()][0];
    for (const item of session.input.items) expect(item.name).not.toMatch(/[\r\n]/);
    const [cart] = await carts();
    const [g] = await giftsOf(db, cart.id);
    const mail = shippedEmail(cart, { ...g, tracking_number: "794600000001", tracking_url: "https://www.fedex.com/fedextrack/?trknbr=794600000001" });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    for (const kind of ["added", "replaced"] as const) expect(shippedEmail(cart, g, { kind }).subject).not.toMatch(/[\r\n]/);
  });

  it("a library design outside the store's CDN folder is refused before anything is saved or downloaded", async () => {
    const foreign = { ...LIBRARY_GRAPHIC, art: "https://cdn.shopify.com/s/files/1/9999/9999/files/x.png" };
    const r = await start({ gifts: [gift({ id: "x", graphic: foreign })], expectedTotalCents: ONE_TX });
    expect(r).toMatchObject({ ok: false, code: "art_unavailable" });
    expect(await carts()).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
    expect(f.hub.artRequests).toEqual([]);
  });
});
