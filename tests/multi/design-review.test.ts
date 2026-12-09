import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { arrivalPhrase } from "@/lib/multi/carrier-label";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { fixByDate, receiptEmail, refundEmail } from "@/lib/multi/receipt";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import type { CartRow } from "@/lib/multi/types";
import { validateAddress } from "@/v2/lib/address";
import { ADDRESS_A, ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * The design review of /send and its emails (parent session, 2026-12-09):
 * military addresses on the group cart, Priority's "aiming for" wording,
 * the receipt (subject, messages, a way to fix a mistake, the footer) and
 * the refund email. The page itself was checked in screenshots at 390px.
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
  vi.stubEnv("MULTI_BUSINESS_ADDRESS", "100 Example Rd, Austin, TX 78701");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder.pinatagrams.com";
const MILITARY = { name: "Sgt Lee", address1: "Unit 2050 Box 4190", address2: "", city: "APO", province: "AE", zip: "09096", phone: "" };

describe("military addresses (the blocker)", () => {
  it("the group cart takes AA, AE and AP; the one-person journey's check is unchanged", () => {
    for (const st of ["AA", "AE", "AP"]) {
      expect(validateAddress({ ...MILITARY, province: st }, "usps", true, { military: true }).province).toBeUndefined();
      expect(validateAddress({ ...MILITARY, province: st }, "usps", true).province).toBe("Choose a US state.");
    }
    expect(validateAddress({ ...MILITARY, province: "ZZ" }, "usps", true, { military: true }).province).toBe("Choose a US state.");
  });

  it("a FedEx piñata to an AE address is priced, shipped by Priority (after the OK), and paid", async () => {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: MILITARY })],
      email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: 1,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null, priorityConfirmed: ["b"],
    });
    if (r.ok || !r.quote) throw new Error("expected the shown total");
    const b = r.quote.gifts.find((g) => g.id === "b")!;
    expect(b.problems).toEqual([]);
    expect(b.rows.map((x) => x.label)).toContain("USPS Priority Mail");
    expect(b.notice).toMatch(/military addresses/);
    const ok = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: MILITARY })],
      email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: r.quote.totalCents!,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null, priorityConfirmed: ["b"],
    });
    expect(ok.ok).toBe(true);
  });
});

describe("the receipt and the refund email", () => {
  async function paid() {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: { ...ADDRESS_B, address1: "PO Box 123" } })],
      email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: 1,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null, priorityConfirmed: ["b"],
    });
    if (r.ok || !r.quote) throw new Error("expected the shown total");
    const ok = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b", address: { ...ADDRESS_B, address1: "PO Box 123" } })],
      email: "buyer@example.com", clientKey: clientKey(), expectedTotalCents: r.quote.totalCents!,
      reqHost: HOST, origin: `https://${HOST}`, flow: "v2", previewVariant: null, priorityConfirmed: ["b"],
    });
    if (!ok.ok) throw new Error(ok.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [ok.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    await settleCart(db, cart.id);
    return (await cartById(db, cart.id))!;
  }

  it("says the order is confirmed (not 'on the way'), shows each card's message, how to fix a mistake, and who sent it", async () => {
    const cart = await paid();
    const m = f.mail.sent.find((x) => x.mail.subject.startsWith("Order confirmed"))!.mail;
    expect(m.subject).toBe(`Order confirmed: ${cart.ref} (2 piñatas)`);
    expect(m.text).toContain('Card message: "Happy birthday! From: Alex"');
    expect(m.html).toContain("Happy birthday!");
    // the earliest is FedEx on Tue Dec 15: four days before
    expect(m.text).toContain("Spotted a mistake in an address or message? Reply to this email before Fri, Dec 11 and we'll fix it.");
    expect(m.text).toContain("Better Than A Letter LLC · 100 Example Rd, Austin, TX 78701");
    expect(m.html).toContain("Better Than A Letter LLC · 100 Example Rd, Austin, TX 78701");
    // Priority is aimed at a day, not promised one
    expect(m.text).toMatch(/Aiming for Tue, Dec 15 \(not guaranteed\) \(USPS Priority Mail\)/);
    expect(m.text).toMatch(/Arrives Tue, Dec 15 \(FedEx\)/);
  });

  it("too close to the ship day: 'reply right away'", () => {
    const g = (d: string, carrier = "fedex") => ({ delivery_date: d, carrier, refund_status: "none" }) as never;
    expect(fixByDate([g("2026-12-15")], NOW.getTime())).toBe("Fri, Dec 11");
    expect(fixByDate([g("2026-12-15", "usps")], NOW.getTime())).toBe("");
    expect(fixByDate([g("2026-12-11")], NOW.getTime())).toBe("");
  });

  it("the refund email says what happens to the piñata, in the receipt's frame", async () => {
    const cart = await paid();
    const [a] = await giftsOf(db, cart.id);
    const cancelled = refundEmail(cart, a, 4871);
    expect(cancelled.text).toContain("This piñata has been cancelled and won't be delivered.");
    const ships = refundEmail(cart, a, 4871, true);
    expect(ships.text).toContain("It had already shipped, so it will still arrive. Keep it, with our apologies.");
    expect(ships.html).toMatch(/background:#faf6ee/);
    expect(ships.html).toContain("Piñatagrams");
    expect(ships.html).toContain("Better Than A Letter LLC");
    // and the receipt keeps working without the address set (footer = the name)
    vi.stubEnv("MULTI_BUSINESS_ADDRESS", "");
    expect(receiptEmail(cart, await giftsOf(db, cart.id), "https://x").text).toMatch(/Better Than A Letter LLC$/);
  });

  it("arrival wording: exact for what was bought, 'aiming for' when it ships by USPS instead", () => {
    expect(arrivalPhrase("Thu, Dec 17", false)).toBe("Arrives Thu, Dec 17");
    expect(arrivalPhrase("Thu, Dec 17", true)).toBe("Aiming for Thu, Dec 17 (not guaranteed)");
    void ADDRESS_A;
  });
});
