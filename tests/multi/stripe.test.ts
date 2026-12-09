import { describe, expect, it } from "vitest";
import {
  formEncode,
  sessionParams,
  signStripePayload,
  taxCalculationParams,
  verifyStripeWebhook,
} from "@/lib/multi/stripe";
import spec from "../fixtures/stripe-request-params.json";

/**
 * The Stripe client: what it sends, and whether it believes a webhook.
 * Request parameter NAMES are checked against Stripe's published API
 * description (tests/fixtures/stripe-request-params.json, cut from Stripe's
 * OpenAPI file) — the closest thing to a live call this run may make.
 */

type Shape = string | Shape[] | { [k: string]: Shape };

/** Every key path in `params` must exist in the endpoint's schema. */
function unknownParams(params: unknown, shape: Shape, path = ""): string[] {
  if (params === null || params === undefined) return [];
  if (shape === "*") return []; // free-form map (metadata)
  if (Array.isArray(params)) {
    if (!Array.isArray(shape)) return [`${path}: sent a list where Stripe takes ${JSON.stringify(shape)}`];
    return params.flatMap((p, i) => unknownParams(p, shape[0], `${path}[${i}]`));
  }
  if (typeof params === "object") {
    if (typeof shape !== "object" || Array.isArray(shape)) return [`${path}: sent an object where Stripe takes ${JSON.stringify(shape)}`];
    return Object.entries(params as Record<string, unknown>).flatMap(([k, v]) =>
      k in shape ? unknownParams(v, shape[k], path ? `${path}.${k}` : k) : [`${path ? `${path}.` : ""}${k}: not a Stripe parameter`],
    );
  }
  return [];
}

const schemas = spec as unknown as Record<string, Shape>;

describe("requests", () => {
  it("encodes nested parameters the way Stripe reads them", () => {
    expect(
      decodeURIComponent(
        formEncode({ a: 1, b: { c: "x y", d: [{ e: true }, { e: null }] }, skip: undefined, list: ["p", "q"] }),
      ),
    ).toBe("a=1&b[c]=x y&b[d][0][e]=true&list[0]=p&list[1]=q");
  });

  it("a tax calculation uses only parameters Stripe has, taxes the delivery address, adds tax on top", () => {
    const p = taxCalculationParams({
      address: { line1: "100 Example St", line2: "Apt 2", city: "Austin", state: "TX", postal_code: "78701" },
      lines: [{ amount: 3499, reference: "pinata", tax_code: "txcd_99999999" }],
      shipping: { amount: 1000, tax_code: "txcd_92010001" },
    });
    expect(unknownParams(p, schemas["/v1/tax/calculations"])).toEqual([]);
    const flat = decodeURIComponent(formEncode(p));
    expect(flat).toContain("customer_details[address_source]=shipping");
    expect(flat).toContain("customer_details[address][country]=US");
    expect(flat).toContain("line_items[0][amount]=3499");
    expect(flat).toContain("line_items[0][tax_behavior]=exclusive");
    expect(flat).toContain("shipping_cost[amount]=1000");
    expect(flat).toContain("expand[0]=line_items.data.tax_breakdown");
  });

  it("a payment page uses only parameters Stripe has, takes no codes, and carries the cart's id", () => {
    const p = sessionParams({
      cartId: "mc_abc",
      ref: "MA-1001",
      email: "buyer@example.com",
      successUrl: "https://builder.pinatagrams.com/send/thanks?c=tok",
      cancelUrl: "https://builder.pinatagrams.com/send?back=1",
      expiresAt: 1_800_000_000,
      items: [
        { name: "Piñata for Sam R. — Austin, TX", description: "d", cents: 4499 },
        { name: "Sales tax", cents: 371 },
      ],
    });
    expect(unknownParams(p, schemas["/v1/checkout/sessions"])).toEqual([]);
    const flat = decodeURIComponent(formEncode(p));
    expect(flat).toContain("mode=payment");
    expect(flat).toContain("client_reference_id=mc_abc");
    expect(flat).toContain("allow_promotion_codes=false");
    expect(flat).toContain("line_items[1][price_data][unit_amount]=371");
    // Removed from Stripe's API in the pinned version: sending it is a 400.
    expect(flat).not.toMatch(/(^|&)payment_method_types/);
    // cards only (wallets are cards): no bank payment that settles days later
    expect(flat).toContain("allowed_payment_method_types[0]=card");
    expect(flat).not.toContain("allowed_payment_method_types[1]");
    // No automatic tax: one page has one tax address; ours has several.
    expect(flat).not.toContain("automatic_tax");
  });

  it("the other calls use only parameters Stripe has", () => {
    expect(
      unknownParams({ calculation: "c", reference: "r", metadata: { a: "b" } }, schemas["/v1/tax/transactions/create_from_calculation"]),
    ).toEqual([]);
    expect(
      unknownParams({ mode: "full", original_transaction: "t", reference: "r", metadata: {} }, schemas["/v1/tax/transactions/create_reversal"]),
    ).toEqual([]);
    expect(
      unknownParams({ payment_intent: "pi", amount: 1, reason: "requested_by_customer", metadata: {} }, schemas["/v1/refunds"]),
    ).toEqual([]);
    // The checker itself notices a wrong name.
    expect(unknownParams({ payment_method_types: ["card"] }, schemas["/v1/checkout/sessions"])).toHaveLength(1);
  });
});

describe("webhook signatures", () => {
  const secret = "whsec_test_secret";
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: t, livemode: false, data: { object: { id: "cs_1" } } });

  it("accepts a correctly signed event", () => {
    const e = verifyStripeWebhook(body, signStripePayload(body, secret, t), secret, now);
    expect(e.id).toBe("evt_1");
  });

  it("accepts when one of several signatures matches (a secret being rolled)", () => {
    const good = signStripePayload(body, secret, t);
    const header = `t=${t},v1=${"0".repeat(64)},${good.split(",")[1]},v0=ignored`;
    expect(verifyStripeWebhook(body, header, secret, now).type).toBe("checkout.session.completed");
  });

  it("refuses a changed body, a wrong secret, a missing or malformed header", () => {
    const header = signStripePayload(body, secret, t);
    expect(() => verifyStripeWebhook(body.replace("cs_1", "cs_2"), header, secret, now)).toThrow(/does not match/);
    expect(() => verifyStripeWebhook(body, signStripePayload(body, "whsec_other", t), secret, now)).toThrow(/does not match/);
    expect(() => verifyStripeWebhook(body, null, secret, now)).toThrow(/missing/);
    expect(() => verifyStripeWebhook(body, "nonsense", secret, now)).toThrow(/malformed/);
    expect(() => verifyStripeWebhook(body, `t=${t},v1=zz`, secret, now)).toThrow(/does not match/);
    expect(() => verifyStripeWebhook(body, header, "", now)).toThrow(/not configured/);
  });

  it("refuses a replay older than five minutes, and one dated in the future", () => {
    const header = signStripePayload(body, secret, t);
    expect(() => verifyStripeWebhook(body, header, secret, now + 301_000)).toThrow(/tolerance/);
    expect(() => verifyStripeWebhook(body, header, secret, now - 301_000)).toThrow(/tolerance/);
    expect(verifyStripeWebhook(body, header, secret, now + 299_000).id).toBe("evt_1");
  });

  it("refuses a signed body that isn't an event", () => {
    const junk = JSON.stringify({ hello: "world" });
    expect(() => verifyStripeWebhook(junk, signStripePayload(junk, secret, t), secret, now)).toThrow(/not a Stripe event/);
  });
});
