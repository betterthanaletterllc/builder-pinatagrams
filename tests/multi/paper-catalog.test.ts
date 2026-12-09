import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { deliverPaidCart } from "@/lib/multi/deliver";
import { realPaper } from "@/lib/multi/paper";
import { forgetPaperCatalog, paperCartProblems, paperCatalog } from "@/lib/multi/paper-catalog";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { recordPayment } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Paper's catalog (GET /api/intake/catalog) and dry run (POST
 * /api/intake/orders?dryRun=1), per its updated contract:
 * - nobody is asked for a phone: FedEx labels carry the company number
 *   Paper holds. Paper saying it needs one means that number isn't set:
 *   FedEx is refused before payment (USPS offered) and staff are told;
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
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    ...over,
  });
const alerts = () => f.mail.sent.filter((m) => m.to === "owner@example.com");

describe("the phone: nobody is asked; FedEx labels carry Paper's company number", () => {
  it("Paper has its number (the owner's set-up): no phone anywhere — not on labels, not from the buyer", async () => {
    expect((await start()).ok).toBe(true);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts")).rows[0];
    for (const g of await giftsOf(db, cart.id)) {
      if (g.order_input.kind !== "paper") throw new Error("expected Paper");
      expect(g.order_input.unit.recipient.phone).toBeUndefined();
    }
    expect(f.paper.dryRunCalls[0].units.every((u) => u.recipient.phone === undefined)).toBe(true);
  });

  it("Paper's number isn't set: FedEx is refused before payment in plain words, and staff are told (once a day)", async () => {
    f.paper.fedexNeedsRecipientPhone = true;
    const r = await start();
    // (this store offers FedEx only, so there is no USPS to suggest)
    expect(r).toMatchObject({
      ok: false,
      status: 400,
      code: "fedex_unavailable",
      error: "FedEx delivery isn't available just now — please try again later.",
    });
    expect(f.stripe.sessions.size).toBe(0);
    await start();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].mail.subject).toBe("Group orders: FedEx is off — Paper's FedEx label number isn't set");
    expect(alerts()[0].mail.text).toContain("Settings → Buying labels");

    // the cart page says it beside each FedEx piñata, offering USPS where the store sells it
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(TWO, w, null);
    await paperCartProblems(quote, TWO, { ...w.ctx, uspsOffered: true });
    expect(quote.ready).toBe(false);
    expect(quote.gifts.map((g) => g.problems.map((p) => p.code))).toEqual([["carrier_unavailable"], ["carrier_unavailable"]]);
    expect(quote.gifts[0].problems[0].message).toBe(
      "FedEx delivery isn't available just now — choose USPS for this piñata, or try again later.",
    );
  });

  it("Paper labels FedEx without the company's number (its setting is empty): FedEx still goes, and staff are told to set it", async () => {
    f.paper.fedexLabelPhone = "shipstation";
    expect((await start()).ok).toBe(true);
    expect(alerts().map((a) => a.mail.subject)).toEqual(["Group orders: Paper's FedEx label phone isn't set"]);
  });

  it("Paper's catalog can't be read: nobody can say Paper has its number, so FedEx isn't offered (USPS is), and staff are told", async () => {
    f.paper.catalogDown = true;
    expect(await start()).toMatchObject({ ok: false, status: 400, code: "fedex_unavailable" });
    expect(f.stripe.sessions.size).toBe(0);
    expect(f.paper.dryRunCalls).toHaveLength(0);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].mail.subject).toBe("Group orders: FedEx is off — Paper's catalog can't be read");
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(TWO, w, null);
    await paperCartProblems(quote, TWO, { ...w.ctx, uspsOffered: true });
    expect(quote.ready).toBe(false);
    expect(quote.gifts[0].problems.map((p) => p.message)).toEqual([
      "FedEx delivery isn't available just now — choose USPS for this piñata, or try again later.",
    ]);
  });

  it("Paper cleared its number since the builder last asked: its dry run refuses, and the buyer reads the same plain words", async () => {
    expect((await start()).ok).toBe(true); // the catalog (number set) is now kept
    f.paper.fedexNeedsRecipientPhone = true; // …and Paper changes its mind
    const r = await start({ gifts: [gift({ id: "c" }), gift({ id: "d", address: ADDRESS_B })] });
    expect(r).toMatchObject({
      ok: false,
      code: "not_ready",
      error: "FedEx delivery isn't available just now — choose USPS, or try again later. Nothing was charged.",
    });
    expect(alerts().some((a) => a.mail.text.includes("recipient.phone"))).toBe(true);
  });

  it("the catalog is asked once per five minutes, not per request", async () => {
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const fresh = async () => (await quoteCart(TWO, w, null)).quote;
    let q = await fresh();
    await paperCartProblems(q, TWO, w.ctx);
    expect(q.gifts[0].problems).toEqual([]);
    f.paper.bodies = ["STANDARD"];
    q = await fresh();
    await paperCartProblems(q, TWO, w.ctx);
    expect(q.gifts[0].problems).toEqual([]); // still the kept answer
    vi.setSystemTime(new Date(NOW.getTime() + 301_000));
    q = await fresh();
    await paperCartProblems(q, TWO, w.ctx);
    expect(q.gifts[0].problems.map((p) => p.code)).toEqual(["style_unavailable"]);
    expect(f.paper.catalogCalls).toBe(2);
  });

  it("paid, the order goes to Paper without phones", async () => {
    const r = await start();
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
    await paperCartProblems(quote, TWO, w.ctx);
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
    expect(alerts()[0].mail.text).toContain('body "GOOGLY"');
    expect(alerts()[0].mail.text).toContain("Paper knows: STANDARD, PINK UNICORN.");
  });

  it("a made-up style sent to the price check raises no staff alert (only bodies the hub offers are compared)", async () => {
    f.paper.bodies = ["STANDARD"];
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const made = [0, 1, 2].map((i) => gift({ id: `x${i}`, styleId: `nope${i}`, styleName: `Visit evil.example ${i}` }));
    const { quote } = await quoteCart(made, w, null);
    await paperCartProblems(quote, made, w.ctx);
    expect(alerts()).toHaveLength(0);
    expect(quote.gifts.every((g) => g.problems.some((p) => p.code === "style_unavailable"))).toBe(true);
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
    // field and status only: Paper's own words could repeat a recipient's details
    expect(alerts()[0].mail.text).not.toContain("A ZIP is five digits");
    // and what the builder held about Paper is asked afresh
    const before = f.paper.catalogCalls;
    f.paper.dryRunMode = "ok";
    expect((await start()).ok).toBe(true);
    expect(f.paper.catalogCalls).toBe(before + 1);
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
        fedexPhoneWithoutRecipientPhone: "settings",
        limits: {},
      }),
    );
    expect(await realPaper.catalog()).toEqual({
      bodies: ["CHONKY", "PINK UNICORN", "STANDARD", "WHITE UNICORN"],
      fedexNeedsRecipientPhone: false,
      fedexLabelPhone: "settings",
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

  it("Paper's order answer: carrierChanged (an object) is read, with its reason", async () => {
    const { realPaper: rp } = await import("@/lib/multi/paper");
    serve(() =>
      json({
        orderId: 123,
        units: [
          {
            unitRef: "MA-1001-1",
            paperUnitId: 456,
            shipDay: "2026-12-10",
            carrierChanged: { fromCarrier: "fedex", toCarrier: "usps", service: "USPS Priority Mail", reason: "po_box", reasonText: "FedEx does not deliver to PO boxes; sent by USPS Priority instead." },
          },
          { unitRef: "MA-1001-2", paperUnitId: 457, shipDay: "2026-12-12" },
        ],
      }),
    );
    const r = await rp.intake({ reference: "MA-1001" } as never, "key-1");
    expect(r).toEqual({
      ok: true,
      orderId: "123",
      units: [
        { unitRef: "MA-1001-1", paperUnitId: "456", shipDay: "2026-12-10", carrierChanged: { reason: "po_box", reasonText: "FedEx does not deliver to PO boxes; sent by USPS Priority instead.", service: "USPS Priority Mail" } },
        { unitRef: "MA-1001-2", paperUnitId: "457", shipDay: "2026-12-12" },
      ],
    });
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
