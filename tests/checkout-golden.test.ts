import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADDRESS_A,
  ADDRESS_B,
  CLASSIC,
  CUSTOM_GRAPHIC,
  FEDEX_DATE,
  HUB_GRAPHIC,
  line,
  NOW,
  USPS_DATE,
} from "./helpers/fixtures";
import { newWorld, runCheckout } from "./helpers/harness";

/**
 * What POST /api/checkout sends to Shopify and answers the browser, pinned.
 *
 * These snapshots were recorded from the route as it stood on main BEFORE
 * the multi-address work moved its line rules into lib/order-core. They are
 * the proof that the single-recipient checkout still builds exactly the
 * same draft orders: a snapshot that changes here is a change to what
 * Paper and Shopify receive, and must be deliberate.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("checkout route, as Shopify receives it", () => {
  it("one library piñata, FedEx-only flat store", async () => {
    const r = await runCheckout(newWorld(), { lines: [line()] });
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("tiered store: Classic, library with add-on, custom design, hub graphic, filling price", async () => {
    const world = newWorld({ variant: "version-b" });
    const r = await runCheckout(
      world,
      {
        email: "buyer@example.com",
        analytics: { phDistinctId: "ph-1", phSessionId: "s-1", gaClientId: "1.2", fbp: "fb.1", fbc: "fb.c" },
        lines: [
          line({ id: "a", graphic: CLASSIC, carrier: "fedex" }),
          line({ id: "b", addons: ["double-candy"], qty: 2, carrier: "fedex" }),
          line({ id: "c", graphic: CUSTOM_GRAPHIC, styleId: "pink-uni", filling: "Dog Treats", carrier: "fedex" }),
          line({ id: "d", graphic: HUB_GRAPHIC, carrier: "fedex", message: "" }),
        ],
      },
      { host: "builder2.pinatagrams.com" },
    );
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("USPS order on a two-carrier store", async () => {
    const r = await runCheckout(
      newWorld({ variant: "version-b" }),
      { lines: [line({ carrier: "usps", deliveryDate: USPS_DATE })] },
      { host: "builder2.pinatagrams.com" },
    );
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("all-in store with the paid guaranteed date on one of two piñatas", async () => {
    const r = await runCheckout(newWorld({ variant: "all-in" }), {
      lines: [
        line({ id: "g1", guaranteed: true }),
        line({ id: "g2", styleId: "standard", addons: ["double-candy"] }),
      ],
    });
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("all-in store, nobody bought the guarantee", async () => {
    const r = await runCheckout(newWorld({ variant: "all-in" }), { lines: [line()] });
    expect(r).toMatchSnapshot();
  });

  it("two addresses in one request become two drafts", async () => {
    const r = await runCheckout(newWorld(), {
      lines: [line({ id: "x" }), line({ id: "y", address: ADDRESS_B }), line({ id: "z", address: ADDRESS_A })],
    });
    expect(r.status).toBe(200);
    expect(r.draftInputs).toHaveLength(2);
    expect(r).toMatchSnapshot();
  });

  it("a free-shipping code zeroes the shipping line and rides on the draft", async () => {
    const world = newWorld({
      discounts: { FREESHIP: { code: "FREESHIP", kind: "shipping", minSubtotalCents: 0 } },
    });
    const r = await runCheckout(world, { lines: [line()], discountCodes: ["freeship", "TENOFF"] });
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("a free-shipping code below its minimum leaves shipping charged", async () => {
    const world = newWorld({
      discounts: { FREESHIP: { code: "FREESHIP", kind: "shipping", minSubtotalCents: 999999 } },
    });
    const r = await runCheckout(world, { lines: [line()], discountCode: "FREESHIP" });
    expect(r).toMatchSnapshot();
  });

  it("dry run without Shopify credentials", async () => {
    const r = await runCheckout(
      newWorld({ variant: "version-b" }),
      { lines: [line({ addons: ["double-candy"], carrier: "fedex" })], supersedes: { draftOrderId: "gid://shopify/DraftOrder/1", nonce: "0".repeat(32) } },
      { creds: false, host: "builder2.pinatagrams.com" },
    );
    expect(r.status).toBe(200);
    expect(r).toMatchSnapshot();
  });

  it("every problem with every line comes back at once", async () => {
    const r = await runCheckout(newWorld(), {
      lines: [
        line({ id: "p1", styleId: "chonky" }),
        line({ id: "p2", styleId: "camo", filling: "Sprinkles", qty: 99 }),
        line({ id: "p3", filling: "Realsy Dates", addons: ["double-candy"], deliveryDate: "2026-12-09" }),
        line({ id: "p4", addons: ["nope"], address: { ...ADDRESS_A, zip: "", city: "" }, deliveryDate: "" }),
        line({ id: "p5", graphic: { ...CUSTOM_GRAPHIC, artSha256: "" }, address: {} }),
        line({ id: "p6", graphic: { ...CUSTOM_GRAPHIC, art: "https://example.com/x.png" } }),
        line({ id: "p7", graphic: { type: "shopify", design: "CHONKY01", title: "x", thumb: null, art: CLASSIC.art } }),
        line({ id: "p8", graphic: { type: "hub", design: "H0001", title: "x", thumb: null, art: null, artSha256: null }, styleId: "standard" }),
        line({ id: "p9", graphic: null }),
      ],
    });
    expect(r.status).toBe(400);
    expect(r.draftInputs).toHaveLength(0);
    expect(r).toMatchSnapshot();
  });

  it("refuses mixed carriers, USPS where it isn't offered, empty and oversized carts", async () => {
    const mixed = await runCheckout(newWorld({ variant: "version-b" }), {
      lines: [line({ id: "m1", carrier: "usps", deliveryDate: USPS_DATE }), line({ id: "m2" })],
    });
    const notOffered = await runCheckout(newWorld(), {
      lines: [line({ carrier: "usps", deliveryDate: USPS_DATE })],
    });
    const empty = await runCheckout(newWorld(), { lines: [] });
    const tooMany = await runCheckout(newWorld(), {
      lines: Array.from({ length: 21 }, (_, i) => line({ id: `n${i}` })),
    });
    const badEmail = await runCheckout(newWorld(), { lines: [line()], email: "nope" });
    expect({ mixed, notOffered, empty, tooMany, badEmail }).toMatchSnapshot();
  });

  it("hub down, and a second draft that Shopify refuses", async () => {
    const down = await runCheckout(newWorld({ hubDown: true }), { lines: [line()] });
    const partial = await runCheckout(newWorld({ failDraftFrom: 2 }), {
      lines: [line({ id: "x" }), line({ id: "y", address: ADDRESS_B })],
    });
    expect(down.status).toBe(503);
    expect(partial.status).toBe(502);
    expect({ down, partial }).toMatchSnapshot();
  });

  it("a long message is capped to nine lines; a custom design on a no-library request keeps its rails", async () => {
    const r = await runCheckout(newWorld(), {
      lines: [
        line({
          graphic: CUSTOM_GRAPHIC,
          message: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
          deliveryDate: FEDEX_DATE,
        }),
      ],
    });
    expect(r).toMatchSnapshot();
  });
});
