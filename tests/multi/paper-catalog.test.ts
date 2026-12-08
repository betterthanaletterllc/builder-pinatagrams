import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { deliverPaidCart } from "@/lib/multi/deliver";
import { realPaper } from "@/lib/multi/paper";
import { forgetPaperCatalog, paperBodyProblems, paperCatalog } from "@/lib/multi/paper-catalog";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { recordPayment } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Paper's catalog (GET /api/intake/catalog) and dry run (POST
 * /api/intake/orders?dryRun=1), per its updated contract:
 * - the buyer is asked for a phone only while Paper has no number of its
 *   own for FedEx labels (the owner prefers Paper's number);
 * - a body the hub sells that Paper doesn't know is refused before payment,
 *   and staff are told the two catalogs disagree;
 * - Paper's dry run is the last thing before the payment page; anything but
 *   "ok" means nothing is charged.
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
  vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder.pinatagrams.com";
const TWO: GiftInput[] = [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })];
const start = (over: Partial<StartInput> = {}) =>
  startMultiCheckout(db, {
    gifts: TWO,
    email: "buyer@example.com",
    phone: "512-555-0100",
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    ...over,
  });
const alerts = () => f.mail.sent.filter((m) => m.to === "owner@example.com");

describe("the phone: asked only while Paper has no number of its own", () => {
  it("Paper has its own number: no phone is needed, and none goes on the labels — not even the buyer's", async () => {
    f.paper.fedexNeedsRecipientPhone = false;
    const none = await start({ phone: "" });
    expect(none.ok).toBe(true);
    const withPhone = await start({ phone: "512-555-0100", gifts: [gift({ id: "c" }), gift({ id: "d", address: ADDRESS_B })] });
    expect(withPhone.ok).toBe(true);
    const carts = (await db.query<CartRow>("select * from builder_multi_carts order by ref")).rows;
    for (const cart of carts) {
      for (const g of await giftsOf(db, cart.id)) {
        if (g.order_input.kind !== "paper") throw new Error("expected Paper");
        expect(g.order_input.unit.recipient.phone).toBeUndefined();
      }
    }
    // the dry run saw the same: FedEx piñatas without phones, which Paper takes now
    expect(f.paper.dryRunCalls.every((b) => b.units.every((u) => u.recipient.phone === undefined))).toBe(true);
  });

  it("Paper needs one (or its catalog can't be read): the buyer must give one, and it goes on each FedEx label", async () => {
    expect(await start({ phone: "" })).toMatchObject({ ok: false, code: "phone" });
    forgetPaperCatalog();
    f.paper.catalogDown = true;
    expect(await start({ phone: "" })).toMatchObject({ ok: false, code: "phone" });
    const r = await start();
    expect(r.ok).toBe(true);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts")).rows[0];
    const [a] = await giftsOf(db, cart.id);
    expect(a.order_input.kind === "paper" && a.order_input.unit.recipient.phone).toBe("512-555-0100");
  });

  it("the cart page is told which (and the catalog is asked once per five minutes, not per request)", async () => {
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(TWO, w, null);
    expect(await paperBodyProblems(quote, TWO)).toEqual({ fedexNeedsPhone: true });
    f.paper.fedexNeedsRecipientPhone = false;
    expect(await paperBodyProblems(quote, TWO)).toEqual({ fedexNeedsPhone: true }); // still the kept answer
    vi.setSystemTime(new Date(NOW.getTime() + 301_000));
    expect(await paperBodyProblems(quote, TWO)).toEqual({ fedexNeedsPhone: false });
    expect(f.paper.catalogCalls).toBe(2);
  });

  it("paid while Paper had its own number: the order goes to Paper without phones", async () => {
    f.paper.fedexNeedsRecipientPhone = false;
    const r = await start({ phone: "" });
    if (!r.ok) throw new Error(r.error);
    let cart = (await db.query<CartRow>("select * from builder_multi_carts")).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    cart = (await cartById(db, cart.id))!;
    expect(await deliverPaidCart(db, cart, { force: false, deadline: Date.now() + 60_000 })).toBe(2);
    expect(f.paper.intakeCalls.at(-1)!.body.units.map((u) => u.recipient.phone)).toEqual([undefined, undefined]);
  });
});

describe("a body the hub sells that Paper doesn't know", () => {
  it("is refused before payment, beside that piñata and at Pay, and staff are told the two catalogs disagree", async () => {
    f.paper.bodies = ["STANDARD", "PINK UNICORN"]; // no Googly
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(TWO, w, null);
    await paperBodyProblems(quote, TWO);
    expect(quote.ready).toBe(false);
    expect(quote.totalCents).toBeNull();
    expect(quote.gifts[0].problems.map((p) => p.message)).toContain(
      "This piñata can't be ordered just now — remove it or choose another body style.",
    );

    const r = await start();
    expect(r).toMatchObject({ ok: false, status: 503, code: "style_unavailable" });
    expect(f.stripe.sessions.size).toBe(0);
    expect(f.paper.dryRunCalls).toHaveLength(0);
    // one alert a day per body, however many buyers meet it
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].mail.subject).toBe("Group orders: the hub sells a body Paper doesn't know");
    expect(alerts()[0].mail.text).toContain('body "googly"');
    expect(alerts()[0].mail.text).toContain("Paper knows: STANDARD, PINK UNICORN.");
  });

  it("bodies are compared on letters and digits only (Pink Unicorn = PINK-UNICORN)", async () => {
    f.paper.bodies = ["GOOGLY", "PINK-UNICORN"];
    const r = await start({ gifts: [gift({ id: "a" }), gift({ id: "b", styleId: "pink-uni", styleName: "Pink Uni", address: ADDRESS_B })], expectedTotalCents: 1 });
    // (the total is wrong on purpose: getting as far as the total check means the body passed)
    expect(r).toMatchObject({ ok: false, code: "total_changed" });
  });
});

describe("Paper's dry run, just before the payment page", () => {
  it("is asked once, with the cart's real number and piñata refs; it stores nothing", async () => {
    const r = await start();
    expect(r.ok).toBe(true);
    expect(f.paper.dryRunCalls).toHaveLength(1);
    const dry = f.paper.dryRunCalls[0];
    expect(dry.reference).toBe("MA-1001");
    expect(dry.units.map((u) => u.unitRef)).toEqual(["MA-1001-1", "MA-1001-2"]);
    expect(f.paper.orders.size).toBe(0);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts")).rows[0];
    expect(cart.ref).toBe("MA-1001");
  });

  it("Paper can't be asked: nothing is charged, and the buyer is told to try again in a minute", async () => {
    f.paper.dryRunMode = "down";
    expect(await start()).toMatchObject({ ok: false, status: 503, code: "paper_unavailable" });
    expect(f.stripe.sessions.size).toBe(0);
    expect(alerts()).toHaveLength(0);
  });

  it("Paper refuses what the builder's own rules let through: nothing is charged, and staff are told they disagree", async () => {
    f.paper.dryRunMode = "refuse";
    f.paper.refusal = { error: "A ZIP is five digits, or ZIP+4.", field: "units[1].recipient.zip" };
    expect(await start()).toMatchObject({
      ok: false,
      status: 400,
      code: "not_ready",
      error: "One of the addresses can't go on a shipping label as it is — check it and try again.",
    });
    expect(f.stripe.sessions.size).toBe(0);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].mail.text).toContain("units[1].recipient.zip");
  });
});

describe("the real client reads Paper's catalog and dry run", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let seen: { url: string; method: string }[];
  const serve = (answer: () => Response) => {
    seen = [];
    vi.stubEnv("PAPER_INTAKE_URL", "https://paper.test");
    vi.stubEnv("PAPER_INTAKE_SECRET", "intake-token-for-tests");
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? "GET" });
      return answer();
    }) as typeof fetch);
  };

  it("the catalog as Paper's document shows it", async () => {
    serve(() =>
      json({
        channel: "builder-multi",
        today: "2026-12-08",
        cacheSeconds: 300,
        bodies: ["CHONKY", "PINK UNICORN", "STANDARD", "WHITE UNICORN"],
        shippingTitles: [{ title: "fedex", carrier: "fedex" }],
        fedexNeedsRecipientPhone: false,
        limits: {},
      }),
    );
    expect(await realPaper.catalog()).toEqual({
      bodies: ["CHONKY", "PINK UNICORN", "STANDARD", "WHITE UNICORN"],
      fedexNeedsRecipientPhone: false,
      cacheSeconds: 300,
    });
    expect(seen).toEqual([{ url: "https://paper.test/api/intake/catalog", method: "GET" }]);
  });

  it("a catalog in a shape it doesn't know, or an error, is 'couldn't ask' — never 'Paper takes nothing'", async () => {
    serve(() => json({ bodies: [], fedexNeedsRecipientPhone: false }));
    await expect(realPaper.catalog()).rejects.toThrow(/shape/);
    serve(() => json({ bodies: ["STANDARD"] }));
    await expect(realPaper.catalog()).rejects.toThrow(/shape/);
    serve(() => json({ error: "Switched off." }, 503));
    await expect(realPaper.catalog()).rejects.toThrow(/Switched off/);
    forgetPaperCatalog();
    const { setPaperForTests } = await import("@/lib/multi/paper");
    setPaperForTests(null);
    expect(await paperCatalog()).toBeNull();
  });

  it("the dry run: ok, a refusal with its field, and no answer", async () => {
    const body = JSON.parse(JSON.stringify(f.paper.dryRunCalls[0] ?? { reference: "MA-1001" }));
    serve(() => json({ ok: true, units: [{ unitRef: "u1", shipDay: "2026-12-14" }] }));
    expect(await realPaper.dryRun(body)).toEqual({ ok: true });
    expect(seen[0]).toEqual({ url: "https://paper.test/api/intake/orders?dryRun=1", method: "POST" });
    serve(() => json({ error: "A ZIP is five digits, or ZIP+4.", field: "units[1].recipient.zip" }, 422));
    expect(await realPaper.dryRun(body)).toMatchObject({ ok: false, refused: true, status: 422, field: "units[1].recipient.zip" });
    serve(() => json({ error: "That reference is already an order.", field: "reference" }, 409));
    expect(await realPaper.dryRun(body)).toMatchObject({ ok: false, refused: true, status: 409, field: "reference" });
    serve(() => json({ error: "Switched off." }, 503));
    expect(await realPaper.dryRun(body)).toMatchObject({ ok: false, refused: false, status: 503 });
    serve(() => json({ error: "unauthorized" }, 401));
    expect(await realPaper.dryRun(body)).toMatchObject({ ok: false, refused: false });
  });
});
