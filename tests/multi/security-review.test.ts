import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import type { GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * The security review of the group checkout (parent session, 2026-12-09).
 * Medium 1 (telling whether an email used a code) is in checkout.test.ts
 * ("SECURITY: …"); medium 2 and the lows are here.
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
const many = (n: number): GiftInput[] => Array.from({ length: n }, (_, i) => gift({ id: `g${i}`, address: i % 2 ? ADDRESS_B : gift().address }));
const start = (over: Partial<StartInput> = {}) =>
  startMultiCheckout(db, {
    gifts: many(20), email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: 1,
    reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null, clientIp: "10.9.8.7", ...over,
  });

describe("medium 2: a refused checkout doesn't pay for Stripe Tax", () => {
  it("five Pays with a wrong total on a 20-piñata cart: only the page's remembered answers, no fresh calls, nothing saved", async () => {
    expect(await start()).toMatchObject({ ok: false, code: "total_changed" });
    // each distinct tax question asked once (as the cart page would), then remembered
    const first = f.stripe.calcs.length;
    expect(first).toBeLessThan(20);
    for (let i = 0; i < 4; i++) expect(await start()).toMatchObject({ ok: false, code: "total_changed" });
    expect(f.stripe.calcs).toHaveLength(first);
    expect(f.stripe.sessions.size).toBe(0);
    expect((await db.query("select 1 from builder_multi_carts")).rows).toHaveLength(0);
  });

  it("fresh answers come only once the total matches, and are counted against the visitor's hourly limit", async () => {
    const wrong = await start();
    if (wrong.ok || !wrong.quote?.totalCents) throw new Error("expected the shown total");
    const before = f.stripe.calcs.length;
    const r = await start({ expectedTotalCents: wrong.quote.totalCents });
    expect(r.ok).toBe(true);
    expect(f.stripe.calcs.length - before).toBe(20); // one fresh calculation per piñata, recorded after payment
    const counted = await db.query("select 1 from builder_multi_tax_cache where key like 'chk:%'");
    expect(counted.rows).toHaveLength(20);
    // the visitor's hourly limit (120 new answers) is shared with the cart page
    let refused = 0;
    for (let i = 0; i < 6; i++) {
      const again = await start({ expectedTotalCents: wrong.quote.totalCents });
      if (!again.ok && again.code === "tax_unavailable") refused++;
    }
    expect(refused).toBeGreaterThan(0);
  });
});

describe("the lows", () => {
  const SAVE10 = { code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0 };
  it("discount look-ups are POSTed: the email is in the body, never in the address", async () => {
    f = await install({ discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: false } } });
    const two = [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })];
    const wrong = await start({ gifts: two, discountCodes: ["ONCE"], clientIp: "10.1.1.1" });
    if (wrong.ok || !wrong.quote?.totalCents) throw new Error("expected the shown total");
    expect((await start({ gifts: two, discountCodes: ["ONCE"], clientIp: "10.1.1.1", expectedTotalCents: wrong.quote.totalCents })).ok).toBe(true);
    const posts = f.hub.discountPosts ?? [];
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every((p) => !p.url.includes("email") && !p.url.includes("?"))).toBe(true);
    expect(posts.some((p) => p.body.email === "buyer@example.com")).toBe(true);
  });

  it("only a plain email goes to the hub; any other (e.g. with *) can't be looked up, so a once-per-customer code is refused", async () => {
    const { describeCodes, PLAIN_EMAIL_RE } = await import("@/lib/multi/discount");
    expect(PLAIN_EMAIL_RE.test("buyer@example.com")).toBe(true);
    expect(PLAIN_EMAIL_RE.test("first.last+tag@mail.example.co")).toBe(true);
    for (const bad of ["*@*.**", "a*b@example.com", "\"q\"@example.com", "a b@example.com", "a\\b@example.com"]) {
      expect(PLAIN_EMAIL_RE.test(bad)).toBe(false);
    }
    f = await install({ discounts: { ONCE: { ...SAVE10, code: "ONCE", oncePerCustomer: true, customerHasUsed: false } } });
    const d = await describeCodes(["ONCE"], { db, email: "a*b@example.com" });
    expect(d.refused.map((r) => r.code)).toEqual(["ONCE"]);
    expect((f.hub.discountPosts ?? []).some((p) => p.body.email)).toBe(false);
  });

  it("Paper's client sends its token only over https (or to this machine), and never follows a redirect", async () => {
    const { realPaper } = await import("@/lib/multi/paper");
    vi.stubEnv("PAPER_INTAKE_SECRET", "intake-token-for-tests-0123456789abcdef");
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", (async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response(JSON.stringify({ units: [] }), { status: 200 });
    }) as unknown as typeof fetch);
    vi.stubEnv("PAPER_INTAKE_URL", "http://paper.example.com");
    await expect(realPaper.status("MA-1001")).rejects.toThrow(/https/);
    expect(seen).toHaveLength(0);
    vi.stubEnv("PAPER_INTAKE_URL", "https://paper.example.com");
    await realPaper.status("MA-1001");
    expect(seen[0].redirect).toBe("error");
  });

  it("Paper's notices are refused while PAPER_NOTIFY_SECRET is shorter than 32 characters", async () => {
    for (const [k, v] of Object.entries({ BUILDER_DATABASE_URL: "postgres://user:pass@db.test/builder", STRIPE_SECRET_KEY: "sk_test_fake", PAPER_NOTIFY_SECRET: "short" })) vi.stubEnv(k, v);
    const { POST } = await import("@/app/api/webhooks/paper/route");
    const res = await POST(new Request(`https://${HOST}/api/webhooks/paper`, { method: "POST", headers: { "x-paper-signature": "sha256=00" }, body: "{}" }));
    expect(res.status).toBe(503);
  });

  it("the sweep's cron secret: wrong or missing → 401, right → runs", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret-for-tests-0123456789");
    vi.stubEnv("BUILDER_DATABASE_URL", "");
    const { GET } = await import("@/app/api/cron/multi-sweep/route");
    const call = (auth?: string) => GET(new Request(`https://${HOST}/api/cron/multi-sweep`, { headers: auth ? { authorization: auth } : {} }));
    expect((await call()).status).toBe(401);
    expect((await call("Bearer nope")).status).toBe(401);
    expect((await call("Bearer cron-secret-for-tests-012345678")).status).toBe(401);
    expect(await (await call("Bearer cron-secret-for-tests-0123456789")).json()).toEqual({ skipped: "not set up" });
  });
});
