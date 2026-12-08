import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadWorld, quoteCart, type World } from "@/lib/multi/quote";
import { freshGiftTax } from "@/lib/multi/tax";
import {
  ADDRESS_A,
  ADDRESS_B,
  CLASSIC,
  CUSTOM_GRAPHIC,
  FEDEX_DATE,
  line,
  NOW,
  USPS_DATE,
} from "../helpers/fixtures";
import { newWorld, runCheckout } from "../helpers/harness";
import { gift, install, type Fakes } from "../helpers/multi";

let f: Fakes;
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

async function world(variant: "default" | "version-b" | "all-in" = "default", host = "builder.pinatagrams.com"): Promise<World> {
  f = await install({ variant });
  const w = await loadWorld(host, null);
  if ("error" in w) throw new Error(w.error);
  return w;
}

describe("pricing a several-recipient cart", () => {
  it("each gift has its own carrier, date, address and tax; totals are sums of whole cents", async () => {
    const w = await world("version-b", "builder2.pinatagrams.com");
    const { quote } = await quoteCart(
      [
        gift({ id: "a", carrier: "fedex" }), // library +200, FedEx 1000, Texas
        gift({ id: "b", carrier: "usps", deliveryDate: USPS_DATE, address: ADDRESS_B, graphic: CLASSIC }), // USPS 650, Oklahoma: no tax
        gift({ id: "c", carrier: "fedex", graphic: CUSTOM_GRAPHIC, filling: "Dog Treats", addons: ["double-candy"], address: { ...ADDRESS_A, name: "Pat Lee" } }),
      ],
      w,
      freshGiftTax,
    );
    expect(quote.ready).toBe(true);
    const [a, b, c] = quote.gifts;
    expect(a).toMatchObject({ merchCents: 3699, shippingCents: 1000, taxCents: 305 + 83, totalCents: 3699 + 1000 + 388, carrier: "fedex", arrives: "Tue, Dec 15", taxLabel: "Sales tax (TX)" });
    expect(b).toMatchObject({ merchCents: 3499, shippingCents: 650, taxCents: 0, totalCents: 4149, carrier: "usps", arrives: "Dec 15 – Dec 19", taxLabel: "" });
    // 3499 + custom 500 + Dog Treats 150 = 4149; + Double Candy 499
    expect(c.rows).toEqual([
      { label: "Googly piñata", cents: 4149 },
      { label: "Double Candy", cents: 499 },
      { label: "FedEx delivery", cents: 1000 },
    ]);
    expect(c.merchCents).toBe(4648);
    expect(quote.merchCents).toBe(3699 + 3499 + 4648);
    expect(quote.shippingCents).toBe(2650);
    expect(quote.taxCents).toBe(a.taxCents! + c.taxCents!);
    expect(quote.totalCents).toBe(quote.merchCents + quote.shippingCents + quote.taxCents!);
    for (const g of quote.gifts) {
      for (const n of [g.merchCents, g.shippingCents, g.taxCents, g.totalCents]) expect(Number.isInteger(n)).toBe(true);
      expect(g.totalCents).toBe(g.merchCents + g.shippingCents + g.taxCents!);
    }
    // one Stripe Tax calculation per piñata
    expect(f.stripe.calcs).toHaveLength(3);
  });

  it("a piñata costs here exactly what the single-recipient checkout charges for it", async () => {
    for (const variant of ["default", "version-b", "all-in"] as const) {
      const host = variant === "version-b" ? "builder2.pinatagrams.com" : "builder.pinatagrams.com";
      const w = await world(variant, host);
      const g = gift({ addons: ["double-candy"], filling: "Dog Treats", guaranteed: true });
      const { quote } = await quoteCart([g], w, null);
      const one = await runCheckout(
        newWorld({ variant }),
        { lines: [line({ addons: ["double-candy"], filling: "Dog Treats", guaranteed: true })] },
        { host },
      );
      const draft = one.draftInputs[0] as {
        lineItems: { priceOverride: { amount: string }; quantity: number }[];
        shippingLine: { priceWithCurrency: { amount: string } };
      };
      const cents = (s: string) => Math.round(Number(s) * 100);
      const merch = draft.lineItems.reduce((s, l) => s + cents(l.priceOverride.amount) * l.quantity, 0);
      expect(quote.gifts[0].problems).toEqual([]);
      expect(quote.gifts[0].merchCents, variant).toBe(merch);
      expect(quote.gifts[0].shippingCents, variant).toBe(cents(draft.shippingLine.priceWithCurrency.amount));
    }
  });

  it("names every problem on the gift it belongs to, and asks no tax until all are fixed", async () => {
    const w = await world();
    const { quote } = await quoteCart(
      [
        gift({ id: "ok" }),
        gift({ id: "usps", carrier: "usps", deliveryDate: USPS_DATE }), // not offered on this store
        gift({ id: "zip", address: { ...ADDRESS_A, zip: "787" } }),
        gift({ id: "pobox", address: { ...ADDRESS_A, address1: "PO Box 12" } }),
        gift({ id: "state", address: { ...ADDRESS_A, province: "Texas" } }),
        gift({ id: "soon", deliveryDate: "2026-12-09" }),
        gift({ id: "stock", styleId: "camo" }),
        gift({ id: "noaddr", address: { name: "", address1: "", address2: "", city: "", province: "", zip: "", phone: "" } }),
      ],
      w,
      freshGiftTax,
    );
    expect(quote.ready).toBe(false);
    expect(quote.totalCents).toBeNull();
    expect(quote.taxCents).toBeNull();
    const codes = Object.fromEntries(quote.gifts.map((g) => [g.id, g.problems.map((p) => p.code)]));
    expect(codes).toEqual({
      ok: [],
      usps: ["carrier_unavailable"],
      zip: ["address_invalid"],
      pobox: [], // goes by USPS Priority instead (tests/multi/priority.test.ts)
      state: ["address_invalid"],
      soon: ["date_too_soon"],
      stock: ["style_out_of_stock"],
      noaddr: ["address_incomplete"],
    });
    // problems read as plain sentences (no piñata name in front)
    expect(quote.gifts[5].problems[0].message).toBe("That's too soon — the earliest it can arrive is Fri, Dec 11.");
    expect(f.stripe.calcs).toHaveLength(0);
  });

  it("an address Stripe can't place for tax is that gift's problem", async () => {
    const w = await world();
    const { quote } = await quoteCart([gift({ id: "a" }), gift({ id: "b", address: { ...ADDRESS_A, zip: "00000" } })], w, freshGiftTax);
    expect(quote.ready).toBe(false);
    expect(quote.gifts[1].problems.map((p) => p.code)).toEqual(["address_tax"]);
    expect(quote.gifts[0].taxCents).toBe(289 + 83); // 3499 and 1000 at 8.25%, each rounded
  });

  it("the paid guaranteed date is charged per piñata, FedEx only, where the store sells it", async () => {
    const w = await world("all-in");
    const { quote } = await quoteCart([gift({ id: "a", guaranteed: true }), gift({ id: "b" })], w, null);
    expect(quote.gifts[0].rows).toEqual([
      { label: "Googly piñata", cents: 4000 },
      { label: "FedEx delivery", cents: 1000 },
      { label: "Guaranteed delivery date", cents: 700 },
    ]);
    expect(quote.gifts[0].shippingCents).toBe(1700);
    expect(quote.gifts[1].shippingCents).toBe(1000);
    // priced without tax → not payable
    expect(quote.ready).toBe(false);
  });

  it("the same gift twice in one request is refused rather than charged twice", async () => {
    const w = await world();
    const { quote } = await quoteCart([gift({ id: "same" }), gift({ id: "same" })], w, freshGiftTax);
    expect(quote.ready).toBe(false);
    expect(quote.gifts[1].problems[0].code).toBe("duplicate");
  });

  it("hub down → a plain 503, no prices", async () => {
    f = await install({ hubDown: true });
    expect(await loadWorld("builder.pinatagrams.com", null)).toEqual({
      error: "The catalog is unavailable right now — try again shortly.",
      status: 503,
    });
  });

  it("dates are checked per gift against that gift's own carrier", async () => {
    const w = await world("version-b", "builder2.pinatagrams.com");
    // Dec 11 is reachable by FedEx, too soon for USPS.
    const { quote } = await quoteCart(
      [gift({ id: "f", carrier: "fedex", deliveryDate: "2026-12-11" }), gift({ id: "u", carrier: "usps", deliveryDate: "2026-12-11" })],
      w,
      null,
    );
    expect(quote.gifts[0].problems).toEqual([]);
    expect(quote.gifts[1].problems.map((p) => p.code)).toEqual(["date_too_soon"]);
    expect(FEDEX_DATE).toBe("2026-12-15");
  });
});
