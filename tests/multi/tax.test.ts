import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/lib/multi/db";
import { freshGiftTax, giftTaxFromCalculation, quotedGiftTax, taxLinesFor, TaxUnavailable, type TaxRequest } from "@/lib/multi/tax";
import { ADDRESS_A, ADDRESS_B } from "../helpers/fixtures";
import { freshDb, install, wipe, type Fakes } from "../helpers/multi";

let db: Db;
let pg: PGlite;
let f: Fakes;
beforeAll(async () => {
  ({ db, pg } = await freshDb());
});
beforeEach(async () => {
  await wipe(pg);
  f = await install();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const req = (over: Partial<TaxRequest> = {}): TaxRequest => ({
  address: ADDRESS_A, // Texas: 8.25% on goods and shipping (in the fake)
  lines: [
    { reference: "pinata", cents: 3499 },
    { reference: "addon:double-candy", cents: 499 },
  ],
  shippingCents: 1000,
  ...over,
});

describe("sales tax for one delivery address", () => {
  it("is taken per line from Stripe, in whole cents, and adds up", async () => {
    const a = await freshGiftTax(req());
    if (!a.ok) throw new Error("expected tax");
    // 3499 × 8.25% = 288.67 → 289; 499 → 41; 1000 → 83 (rounded per line, as Stripe does)
    expect(a.tax.lines.map((l) => l.cents)).toEqual([289, 41]);
    expect(a.tax.shipping.cents).toBe(83);
    expect(a.tax.taxCents).toBe(289 + 41 + 83);
    expect(a.tax.label).toBe("Sales tax (TX)");
    expect(a.tax.lines[0].taxLines).toEqual([{ title: "Texas Sales Tax", rate: "0.0825", cents: 289 }]);
    expect(a.tax.calculationId).toMatch(/^taxcalc_/);
  });

  it("is zero, marked not collecting, in a state the business isn't registered in", async () => {
    const a = await freshGiftTax(req({ address: ADDRESS_B })); // Oklahoma
    if (!a.ok) throw new Error("expected an answer");
    expect(a.tax.taxCents).toBe(0);
    expect(a.tax.notCollecting).toBe(true);
    expect(a.tax.label).toBe("");
    expect(a.tax.lines[0].taxLines).toEqual([]);
    expect(a.tax.shipping.taxLines).toEqual([]);
  });

  it("can tax goods and not shipping", async () => {
    const a = await freshGiftTax(req({ address: { ...ADDRESS_A, province: "CA", city: "Fresno", zip: "93650" } }));
    if (!a.ok) throw new Error("expected tax");
    expect(a.tax.shipping.cents).toBe(0);
    expect(a.tax.shipping.taxLines).toEqual([]);
    expect(a.tax.taxCents).toBe(254 + 36);
  });

  it("an address Stripe can't place is the address's problem, not an outage", async () => {
    expect(await freshGiftTax(req({ address: { ...ADDRESS_A, zip: "00000" } }))).toEqual({ ok: false, invalidAddress: true });
  });

  it("Stripe down → TaxUnavailable (the cart then takes no payment)", async () => {
    f.stripe.down = true;
    await expect(freshGiftTax(req())).rejects.toBeInstanceOf(TaxUnavailable);
  });

  it("refuses an answer that doesn't add up, is tax-included, or lacks line detail", () => {
    const good = {
      id: "taxcalc_x",
      amount_total: 4998 + 412,
      tax_amount_exclusive: 412,
      tax_amount_inclusive: 0,
      tax_breakdown: [],
      line_items: {
        data: [
          { amount: 3499, amount_tax: 289, reference: "pinata", tax_breakdown: [] },
          { amount: 499, amount_tax: 41, reference: "addon:double-candy", tax_breakdown: [] },
        ],
      },
      shipping_cost: { amount: 1000, amount_tax: 82, tax_breakdown: [] },
    };
    expect(giftTaxFromCalculation(good, req()).taxCents).toBe(412);
    const bad = (patch: object) => () => giftTaxFromCalculation({ ...good, ...patch } as never, req());
    expect(bad({ tax_amount_exclusive: 413 })).toThrow(TaxUnavailable);
    expect(bad({ amount_total: 5000 })).toThrow(TaxUnavailable);
    expect(bad({ tax_amount_inclusive: 5 })).toThrow(TaxUnavailable);
    expect(bad({ line_items: null })).toThrow(TaxUnavailable);
    expect(bad({ shipping_cost: null })).toThrow(TaxUnavailable);
    expect(bad({ shipping_cost: { amount: 999, amount_tax: 82 } })).toThrow(TaxUnavailable);
    expect(bad({ tax_amount_exclusive: 412.5 })).toThrow(TaxUnavailable);
    expect(bad({ line_items: { data: [good.line_items.data[0], { ...good.line_items.data[1], amount: 500 }] } })).toThrow(TaxUnavailable);
  });

  it("tax lines for Shopify always add up to the line's tax", () => {
    const parts = [
      { amount: 219, jurisdiction: { display_name: "Texas" }, tax_rate_details: { display_name: "Sales Tax", percentage_decimal: "6.25" } },
      { amount: 70, jurisdiction: { display_name: "Austin" }, tax_rate_details: { display_name: "Local Sales Tax", percentage_decimal: "2.0" } },
    ];
    expect(taxLinesFor(parts, 289, 3499)).toEqual([
      { title: "Texas Sales Tax", rate: "0.0625", cents: 219 },
      { title: "Austin Local Sales Tax", rate: "0.02", cents: 70 },
    ]);
    // Detail that doesn't add up → one plain line for the full amount.
    expect(taxLinesFor(parts, 290, 3499)).toEqual([{ title: "Sales tax", rate: "0.082881", cents: 290 }]);
    expect(taxLinesFor(null, 100, 1000)).toEqual([{ title: "Sales tax", rate: "0.1", cents: 100 }]);
    expect(taxLinesFor(parts, 0, 3499)).toEqual([]);
  });
});

describe("the cart page's tax cache", () => {
  it("asks Stripe once for the same address and amounts, again when anything differs", async () => {
    await quotedGiftTax(db, req());
    await quotedGiftTax(db, req());
    expect(f.stripe.calcs).toHaveLength(1);
    await quotedGiftTax(db, req({ shippingCents: 650 }));
    await quotedGiftTax(db, req({ address: { ...ADDRESS_A, zip: "78702" } }));
    expect(f.stripe.calcs).toHaveLength(3);
  });

  it("forgets an answer after a day", async () => {
    const day = 24 * 60 * 60 * 1000;
    await quotedGiftTax(db, req(), 1_000_000);
    await quotedGiftTax(db, req(), 1_000_000 + day - 1);
    expect(f.stripe.calcs).toHaveLength(1);
    await quotedGiftTax(db, req(), 1_000_000 + day + 1);
    expect(f.stripe.calcs).toHaveLength(2);
  });

  it("the charge never reads the cache", async () => {
    await quotedGiftTax(db, req());
    await freshGiftTax(req());
    await freshGiftTax(req());
    expect(f.stripe.calcs).toHaveLength(3);
  });
});
