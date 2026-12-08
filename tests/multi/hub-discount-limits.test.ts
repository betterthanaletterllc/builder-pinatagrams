import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/lib/multi/db";
import { describeCodes, REFUSE_UNKNOWN } from "@/lib/multi/discount";
import { NOW } from "../helpers/fixtures";
import { freshDb, install, wipe, type Fakes } from "../helpers/multi";

/**
 * The hub states each discount code's limits (hub commit 064866b) when this
 * server sends `Authorization: Bearer <HUB_DISCOUNT_TOKEN>`: usageLimit,
 * timesUsed, oncePerCustomer, startsAt, endsAt, customerEligibility and
 * appliesTo ("all" | "restricted"), and with &email= also customerHasUsed
 * (true / false / null = can't tell). Group orders honour a code only when
 * every one of those is stated (fail closed).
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
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The hub's answer as its commit 064866b gives it (the code itself is made up). */
const HUB_ANSWER = {
  bare: true, // exactly these fields, nothing added by the test helper
  code: "WINTER10",
  kind: "order",
  type: "percent",
  value: 10,
  minSubtotalCents: 0,
  usageLimit: 500,
  timesUsed: 112,
  oncePerCustomer: false,
  startsAt: null,
  endsAt: null,
  customerEligibility: "all",
  appliesTo: "all",
};

describe("the hub's discount limits", () => {
  it("sends the token on every look-up, and honours a code whose limits are all stated (500 uses, 112 used)", async () => {
    vi.stubEnv("HUB_DISCOUNT_TOKEN", "hub-discount-token-for-tests-0123456789");
    f = await install({ discounts: { WINTER10: HUB_ANSWER } });
    const d = await describeCodes(["WINTER10"], { db, email: "buyer@example.com" });
    expect(d.refused).toEqual([]);
    expect(d.rules.map((r) => r.code)).toEqual(["WINTER10"]);
    expect(d.limits.WINTER10).toEqual({ usageLimit: 500, timesUsed: 112, oncePerCustomer: false });
    expect(f.hub.discountAuth).toEqual(["Bearer hub-discount-token-for-tests-0123456789"]);
  });

  it("no token set: no header is sent (and the hub then leaves the limits out, so the code is refused)", async () => {
    const { usageLimit: _u, timesUsed: _t, oncePerCustomer: _o, startsAt: _s, endsAt: _e, customerEligibility: _c, appliesTo: _a, ...without } = HUB_ANSWER;
    f = await install({ discounts: { WINTER10: without } });
    const d = await describeCodes(["WINTER10"], { db });
    expect(f.hub.discountAuth).toEqual([null]);
    expect(d.rules).toEqual([]);
    expect(d.refused).toEqual([{ code: "WINTER10", note: REFUSE_UNKNOWN }]);
  });

  it('"restricted" customers or products: refused, in plain words', async () => {
    f = await install({
      discounts: {
        VIP: { ...HUB_ANSWER, code: "VIP", customerEligibility: "restricted" },
        SOME: { ...HUB_ANSWER, code: "SOME", appliesTo: "restricted" },
      },
    });
    const d = await describeCodes(["VIP", "SOME"], { db });
    expect(d.rules).toEqual([]);
    expect(d.refused).toEqual([
      { code: "VIP", note: "This code can't be used on a group order — use it when sending to one person." },
      { code: "SOME", note: "This code can't be used on a group order — use it when sending to one person." },
    ]);
  });

  it("once per customer: honoured when the hub says this buyer hasn't used it; refused when it can't tell (null)", async () => {
    f = await install({
      discounts: {
        ONCE: { ...HUB_ANSWER, code: "ONCE", oncePerCustomer: true, customerHasUsed: false },
        OLD: { ...HUB_ANSWER, code: "OLD", oncePerCustomer: true, customerHasUsed: null },
      },
    });
    const d = await describeCodes(["ONCE", "OLD"], { db, email: "buyer@example.com" });
    expect(d.rules.map((r) => r.code)).toEqual(["ONCE"]);
    expect(d.refused).toEqual([{ code: "OLD", note: REFUSE_UNKNOWN }]);
  });
});
