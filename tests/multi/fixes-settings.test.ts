import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import { databaseUrl, multiBackendReady, multiEnabled, multiMissing, refPrefix } from "@/lib/multi/config";
import { setDbForTests, type Db } from "@/lib/multi/db";
import { cartById, flagForReview } from "@/lib/multi/store";
import { forgetQuotedTax, quotedGiftTax, TaxUnavailable, type TaxRequest } from "@/lib/multi/tax";
import { ADDRESS_A, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/** Pins the review fixes in lib/multi/tax, config, store+alert and the staff sign-in route. */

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
  setDbForTests(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

describe("the cart page's tax look-ups: a cap for the whole site", () => {
  const req = (shippingCents: number): TaxRequest => ({
    address: ADDRESS_A,
    lines: [{ reference: "pinata", cents: 3499 }],
    shippingCents,
  });

  it("past the hourly cap a NEW request is refused without asking Stripe; remembered ones still answer; an hour later it opens again", async () => {
    vi.stubEnv("MULTI_TAX_PREVIEWS_PER_HOUR", "3");
    for (const s of [1000, 1001, 1002]) expect((await quotedGiftTax(db, req(s))).ok).toBe(true);
    expect(f.stripe.calcs).toHaveLength(3);
    await expect(quotedGiftTax(db, req(1003))).rejects.toBeInstanceOf(TaxUnavailable);
    expect(f.stripe.calcs).toHaveLength(3);
    expect((await quotedGiftTax(db, req(1000))).ok).toBe(true);
    expect(f.stripe.calcs).toHaveLength(3);

    later(61 * 60_000);
    expect((await quotedGiftTax(db, req(1003))).ok).toBe(true);
    expect(f.stripe.calcs).toHaveLength(4);
  });

  it("a forgotten answer is asked from Stripe again", async () => {
    await quotedGiftTax(db, req(1000));
    await quotedGiftTax(db, req(1000));
    expect(f.stripe.calcs).toHaveLength(1);
    await forgetQuotedTax(db, [req(1000)]);
    await quotedGiftTax(db, req(1000));
    expect(f.stripe.calcs).toHaveLength(2);
  });
});

describe("settings", () => {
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
  const setAll = (vals: Record<string, string>) => {
    for (const [k, v] of Object.entries(vals)) vi.stubEnv(k, v);
  };
  const blank = Object.fromEntries(Object.keys(ALL).map((k) => [k, ""]));

  it("databaseUrl() reads only BUILDER_DATABASE_URL, never a generic DATABASE_URL", () => {
    setAll(blank);
    vi.stubEnv("DATABASE_URL", "postgres://someone-else@db.test/other");
    expect(databaseUrl()).toBe("");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    expect(multiBackendReady()).toBe(false);
    vi.stubEnv("BUILDER_DATABASE_URL", ALL.BUILDER_DATABASE_URL);
    expect(databaseUrl()).toBe(ALL.BUILDER_DATABASE_URL);
  });

  it("multiMissing() names every setting when none is set, and none when all are", () => {
    setAll(blank);
    expect(multiMissing()).toEqual(Object.keys(ALL));
    setAll(ALL);
    expect(multiMissing()).toEqual([]);
  });

  it("a HUB_DISCOUNT_TOKEN under 32 characters counts as not set (the hub ignores it), and is named as missing", async () => {
    setAll(ALL);
    vi.stubEnv("HUB_DISCOUNT_TOKEN", "a".repeat(31));
    const { hubDiscountToken } = await import("@/lib/multi/config");
    expect(hubDiscountToken()).toBe("");
    expect(multiMissing()).toEqual(["HUB_DISCOUNT_TOKEN"]);
    vi.stubEnv("HUB_DISCOUNT_TOKEN", " " + "a".repeat(32) + " ");
    expect(hubDiscountToken()).toBe("a".repeat(32));
    expect(multiMissing()).toEqual([]);
  });

  it("multiEnabled() needs the switch AND every setting", () => {
    setAll(ALL);
    vi.stubEnv("MULTI_ADDRESS_CHECKOUT", "on");
    expect(multiEnabled()).toBe(true);
    for (const k of Object.keys(ALL)) {
      setAll(ALL);
      vi.stubEnv(k, "");
      expect(multiEnabled()).toBe(false);
    }
    setAll(ALL);
    vi.stubEnv("PAPER_INTAKE_URL", "http://paper.test"); // not https
    expect(multiEnabled()).toBe(false);
    setAll(ALL);
    vi.stubEnv("MULTI_ADDRESS_CHECKOUT", "");
    expect(multiEnabled()).toBe(false);
  });

  it("refPrefix(): 2–4 capital letters, else MA", () => {
    const cases: [string, string][] = [
      ["", "MA"], ["MT", "MT"], [" MT ", "MT"], ["ABCD", "ABCD"], ["m1", "MA"], ["mt", "MA"], ["M", "MA"], ["ABCDE", "MA"], ["M-T", "MA"],
    ];
    for (const [given, want] of cases) {
      vi.stubEnv("MULTI_REF_PREFIX", given);
      expect(refPrefix(), given).toBe(want);
    }
  });
});

describe("flagging a cart tells the alert address — references only", () => {
  const HOST = "builder.pinatagrams.com";
  async function aCart() {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" })],
      email: "buyer@example.com",
    phone: "512-555-0100",
      clientKey: clientKey(),
      expectedTotalCents: 4871,
      reqHost: HOST,
      origin: `https://${HOST}`,
      flow: "v2",
      previewVariant: null,
    });
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    return (await db.query<{ id: string; ref: string }>("select id, ref from builder_multi_carts where token = $1", [r.token])).rows[0];
  }
  const REASON = "Paper said: secret upstream detail about Sam Rivera";

  it("one email with the ref and the staff link, none of the reason or personal details; a second flag keeps the first reason and sends nothing", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    const cart = await aCart();
    await flagForReview(db, cart.id, REASON);
    expect(f.mail.sent).toHaveLength(1);
    const { to, mail } = f.mail.sent[0];
    expect(to).toBe("owner@example.com");
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    expect(mail.text).toContain(cart.ref);
    expect(mail.text).toContain(`https://${HOST}/staff/multi/${cart.id}`);
    expect(all).not.toContain("secret upstream detail");
    expect(all).not.toContain("buyer@example.com");
    expect(all).not.toContain("Sam Rivera");
    expect(all).not.toContain("Sam R.");

    later(60_000);
    await flagForReview(db, cart.id, "a second reason");
    expect((await cartById(db, cart.id))!.needs_review).toBe(REASON);
    expect(f.mail.sent).toHaveLength(1);
  });

  it("no alert address: flagged, nothing sent", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "");
    const cart = await aCart();
    await flagForReview(db, cart.id, REASON);
    expect((await cartById(db, cart.id))!.needs_review).toBe(REASON);
    expect(f.mail.sent).toHaveLength(0);
  });
});

describe("staff sign-in route", () => {
  const KEY = "made-up-staff-key-for-tests-0001";
  let ipN = 0;
  const ip = () => `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`;
  const login = async (key: string, from = ip()) => {
    const { POST } = await import("@/app/api/staff/multi/login/route");
    return POST(
      new Request("https://builder.pinatagrams.com/api/staff/multi/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": from },
        body: JSON.stringify({ key }),
      }),
    );
  };
  const fails = async () =>
    Number((await db.query<{ n: string | number }>("select count(*) as n from builder_multi_events where type = 'staff_login_failed'")).rows[0].n);

  beforeEach(() => {
    vi.stubEnv("MULTI_STAFF_KEY", KEY);
    vi.stubEnv("BUILDER_DATABASE_URL", "postgres://user:pass@db.test/builder");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    setDbForTests(db);
  });

  it("a wrong key → 401 and a failure on record", async () => {
    expect((await login("not-the-key")).status).toBe(401);
    expect(await fails()).toBe(1);
  });

  it("10 wrong keys from ONE address close sign-in for that address only; 16 minutes later it signs in with an HttpOnly cookie", async () => {
    const from = ip();
    for (let i = 0; i < 10; i++) {
      if (i === 5) later(61_000); // past the in-memory one-minute limit
      expect((await login(`wrong-${i}`, from)).status).toBe(401);
    }
    expect(await fails()).toBe(10);
    later(61_000);
    expect((await login(KEY, from)).status).toBe(429);
    // a trickle of wrong keys from one place can't keep everybody else out
    expect((await login(KEY)).status).toBe(200);

    later(16 * 60_000);
    const res = await login(KEY, from);
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^pg_staff=/);
    expect(cookie).toMatch(/HttpOnly/i);
  });

  it("300 wrong keys from many addresses within 15 minutes close sign-in for everyone (a ceiling against a spread-out guesser)", async () => {
    for (let i = 0; i < 300; i++) await login(`wrong-${i}`);
    expect(await fails()).toBe(300);
    expect((await login(KEY)).status).toBe(429);
    later(16 * 60_000);
    expect((await login(KEY)).status).toBe(200);
  });

  it("the per-address limit: a 6th try within a minute from one address → 429", async () => {
    const from = ip();
    for (let i = 0; i < 5; i++) expect((await login(`wrong-${i}`, from)).status).toBe(401);
    expect((await login(KEY, from)).status).toBe(429);
  });

  it("no MULTI_STAFF_KEY: sign-in and sign-out don't exist", async () => {
    vi.stubEnv("MULTI_STAFF_KEY", "");
    const { DELETE } = await import("@/app/api/staff/multi/login/route");
    expect((await login(KEY)).status).toBe(404);
    expect((await DELETE()).status).toBe(404);
    expect(await fails()).toBe(0);
  });
});
