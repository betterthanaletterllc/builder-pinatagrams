import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realPaper, type PaperIntakeBody } from "@/lib/multi/paper";

/** The real Paper Next client over the wire (fetch stubbed; no network). */

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined };
let seen: Seen[];
let answer: () => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  seen = [];
  answer = () => json({});
  vi.stubEnv("PAPER_INTAKE_URL", "https://paper.test");
  vi.stubEnv("PAPER_INTAKE_SECRET", "intake-token-for-tests");
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return answer();
  }) as typeof fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const BODY: PaperIntakeBody = {
  channel: "builder-multi",
  reference: "MA-1001",
  placedAt: "2026-12-08T18:00:00.000Z",
  buyer: { name: "Alex Buyer", email: "buyer@example.com" },
  payment: { provider: "stripe", paymentIntentId: "pi_test_1", paidCents: 4871, currency: "usd" },
  discount: null,
  units: [
    {
      unitRef: "MA-1001-1",
      sku: "CUSTOM-GOOGLY",
      bodyStyle: "googly",
      fillings: ["Candy"],
      addOns: [],
      art: { frontUrl: "https://cdn.shopify.com/s/files/1/0000/0001/files/HBD01_front.png", hash: "a".repeat(64) },
      message: "Happy birthday!",
      recipient: { name: "Sam Rivera", address1: "100 Example St", city: "Austin", state: "TX", zip: "78701", country: "US" },
      requestedDate: "2026-12-15",
      carrier: "fedex",
      shippingTitle: "Guaranteed delivery on your selected dates",
      priceCents: 3499,
      shippingCents: 1000,
      taxCents: 372,
      discountCents: 0,
    },
  ],
};
const OK = { orderId: "po_1", units: [{ unitRef: "MA-1001-1", paperUnitId: "pu_1", shipDay: "2026-12-13" }] };

describe("intake", () => {
  it("POSTs the body as given, with the bearer token and the idempotency key", async () => {
    answer = () => json(OK);
    expect(await realPaper.intake(BODY, "mc_key")).toEqual({ ok: true, ...OK });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "https://paper.test/api/intake/orders", method: "POST" });
    expect(seen[0].headers).toMatchObject({
      authorization: "Bearer intake-token-for-tests",
      "idempotency-key": "mc_key",
      "content-type": "application/json",
    });
    expect(JSON.parse(seen[0].body!)).toEqual(BODY);
  });

  it.each(["https://paper.test/", "https://paper.test/api/intake/orders", "https://paper.test/api/intake/orders/"])(
    "PAPER_INTAKE_URL %s posts to the same place",
    async (setting) => {
      vi.stubEnv("PAPER_INTAKE_URL", setting);
      answer = () => json(OK);
      await realPaper.intake(BODY, "mc_key");
      expect(seen[0].url).toBe("https://paper.test/api/intake/orders");
    },
  );

  it("takes numeric ids as text; a missing shipDay is null; no units is not an answer", async () => {
    answer = () => json({ orderId: 4412, units: [{ unitRef: "MA-1001-1", paperUnitId: 99001, shipDay: "2026-12-13" }] });
    expect(await realPaper.intake(BODY, "k")).toEqual({
      ok: true,
      orderId: "4412",
      units: [{ unitRef: "MA-1001-1", paperUnitId: "99001", shipDay: "2026-12-13" }],
    });
    answer = () => json({ orderId: "po_1", units: [{ unitRef: "MA-1001-1", paperUnitId: "pu_1" }] });
    const r = await realPaper.intake(BODY, "k");
    expect(r.ok && r.units[0].shipDay).toBeNull();
    answer = () => json({ orderId: "po_1", units: [] });
    expect(await realPaper.intake(BODY, "k")).toMatchObject({ ok: false, refused: false });
    answer = () => json({ orderId: "po_1" });
    expect(await realPaper.intake(BODY, "k")).toMatchObject({ ok: false, refused: false });
  });

  it.each([400, 409, 422])("HTTP %i is a refusal, with Paper's error and field", async (status) => {
    answer = () => json({ error: "zip is not valid", field: "units[1].recipient.zip" }, status);
    const r = await realPaper.intake(BODY, "k");
    expect(r).toMatchObject({ ok: false, refused: true });
    if (r.ok) throw new Error();
    expect(r.error).toContain("zip is not valid");
    expect(r.error).toContain("units[1].recipient.zip");
  });

  it.each([401, 403, 404, 408, 429, 500, 503])("HTTP %i is not a refusal (try again later)", async (status) => {
    answer = () => json({ error: "nope" }, status);
    expect(await realPaper.intake(BODY, "k")).toMatchObject({ ok: false, refused: false });
  });

  it("no answer at all is not a refusal", async () => {
    answer = () => {
      throw new TypeError("fetch failed");
    };
    const r = await realPaper.intake(BODY, "k");
    expect(r).toMatchObject({ ok: false, refused: false });
    if (r.ok) throw new Error();
    expect(r.error).toMatch(/fetch failed/);
  });

  it("an error that is an object is kept", async () => {
    answer = () => json({ error: { code: "bad_zip", detail: "zip is not valid" } }, 422);
    const r = await realPaper.intake(BODY, "k");
    if (r.ok) throw new Error();
    expect(r.error).toContain("bad_zip");
    answer = () => json({ error: { message: "zip is not valid" } }, 422);
    const m = await realPaper.intake(BODY, "k");
    if (m.ok) throw new Error();
    expect(m.error).toContain("zip is not valid");
  });
});

describe("status", () => {
  const unitJson = { unitRef: "MA-1001-1", status: "shipped", shipDay: "2026-12-13", carrier: "fedex", trackingNumber: 794600000001, trackingUrl: "https://www.fedex.com/fedextrack/?trknbr=794600000001" };
  const expected = [{ ...unitJson, trackingNumber: "794600000001" }];

  it("GETs the order, with the bearer token; reads {units:[…]} and a bare list; a numeric tracking number is text", async () => {
    answer = () => json({ units: [unitJson] });
    expect(await realPaper.status("MA-1001")).toEqual(expected);
    expect(seen[0]).toMatchObject({ url: "https://paper.test/api/intake/orders/MA-1001", method: "GET" });
    expect(seen[0].headers.authorization).toBe("Bearer intake-token-for-tests");
    answer = () => json([unitJson]);
    expect(await realPaper.status("MA-1001")).toEqual(expected);
  });

  it("404 → no such order", async () => {
    answer = () => json({ error: "not found" }, 404);
    expect(await realPaper.status("MA-1001")).toBeNull();
  });

  it("an unknown shape or an error status throws — never 'nothing shipped'", async () => {
    answer = () => json({ order: { units: [] } });
    await expect(realPaper.status("MA-1001")).rejects.toThrow();
    answer = () => json({ error: "down" }, 503);
    await expect(realPaper.status("MA-1001")).rejects.toThrow();
  });
});

describe("cancelUnit", () => {
  it("POSTs to the unit's cancel address with the bearer token; 200 → ok", async () => {
    answer = () => json({ ok: true });
    expect(await realPaper.cancelUnit("MA-1001", "MA-1001-2")).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ url: "https://paper.test/api/intake/orders/MA-1001/units/MA-1001-2/cancel", method: "POST" });
    expect(seen[0].headers.authorization).toBe("Bearer intake-token-for-tests");
  });

  it("409 → too late; 500 or no answer → not too late", async () => {
    answer = () => json({ error: "already labelled" }, 409);
    expect(await realPaper.cancelUnit("MA-1001", "MA-1001-2")).toMatchObject({ ok: false, tooLate: true });
    answer = () => json({ error: "boom" }, 500);
    expect(await realPaper.cancelUnit("MA-1001", "MA-1001-2")).toMatchObject({ ok: false, tooLate: false });
    answer = () => {
      throw new TypeError("fetch failed");
    };
    expect(await realPaper.cancelUnit("MA-1001", "MA-1001-2")).toMatchObject({ ok: false, tooLate: false });
  });
});
