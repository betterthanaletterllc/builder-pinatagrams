import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { cartSignature, EMPTY_MULTI, parseMultiCart } from "@/lib/multi/cart-client";
import { startMultiCheckout, type StartInput } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { deliverPaidCart } from "@/lib/multi/deliver";
import { intakeProblem } from "@/lib/multi/paper-contract";
import { recordPayment } from "@/lib/multi/settle";
import { cartById } from "@/lib/multi/store";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Round 2, contract D: a marketing opt-in on the group checkout, unticked
 * by default, saved on the order and sent to Paper as buyer.marketingOptIn
 * — the last only once PAPER_MARKETING_OPT_IN is on (Paper refuses a field
 * it doesn't know yet).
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
const cartOf = async (token: string) =>
  (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [token])).rows[0];
async function payAndSend(token: string) {
  let cart = await cartOf(token);
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  cart = (await cartById(db, cart.id))!;
  await deliverPaidCart(db, cart, { force: false, deadline: Date.now() + 60_000 });
  return f.paper.intakeCalls.at(-1)!.body;
}

describe("the marketing opt-in", () => {
  it("is saved as the buyer left it: unticked unless ticked (anything but true is no)", async () => {
    const no = await start();
    const yes = await start({ marketingOptIn: true, gifts: [gift({ id: "c" }), gift({ id: "d", address: ADDRESS_B })] });
    const odd = await start({ marketingOptIn: "yes", gifts: [gift({ id: "e" }), gift({ id: "f", address: ADDRESS_B })] });
    if (!no.ok || !yes.ok || !odd.ok) throw new Error("checkout failed");
    expect((await cartOf(no.token)).marketing_opt_in).toBe(false);
    expect((await cartOf(yes.token)).marketing_opt_in).toBe(true);
    expect((await cartOf(odd.token)).marketing_opt_in).toBe(false);
  });

  it("is NOT sent to Paper while PAPER_MARKETING_OPT_IN is off (Paper refuses a field it doesn't know)", async () => {
    const r = await start({ marketingOptIn: true });
    if (!r.ok) throw new Error(r.error);
    expect(f.paper.dryRunCalls[0].buyer).not.toHaveProperty("marketingOptIn");
    const body = await payAndSend(r.token);
    expect(body.buyer).not.toHaveProperty("marketingOptIn");
  });

  it("is sent as buyer.marketingOptIn once the switch is on — in the dry run and in the order", async () => {
    vi.stubEnv("PAPER_MARKETING_OPT_IN", "on");
    const r = await start({ marketingOptIn: true });
    if (!r.ok) throw new Error(r.error);
    expect(f.paper.dryRunCalls[0].buyer).toMatchObject({ marketingOptIn: true });
    const body = await payAndSend(r.token);
    expect(body.buyer).toMatchObject({ email: "buyer@example.com", marketingOptIn: true });
    expect(intakeProblem(body, { fedexNeedsPhone: false })).toBeNull();
  });

  it("decided at Pay and kept: flipping the switch later never changes what a cart's order sends", async () => {
    const before = await start({ marketingOptIn: true });
    if (!before.ok) throw new Error(before.error);
    vi.stubEnv("PAPER_MARKETING_OPT_IN", "on");
    expect((await payAndSend(before.token)).buyer).not.toHaveProperty("marketingOptIn"); // paid before the switch
    const after = await start({ marketingOptIn: false, gifts: [gift({ id: "c" }), gift({ id: "d", address: ADDRESS_B })] });
    if (!after.ok) throw new Error(after.error);
    vi.stubEnv("PAPER_MARKETING_OPT_IN", "");
    expect((await payAndSend(after.token)).buyer).toMatchObject({ marketingOptIn: false }); // paid while it was on
  });

  it("an order from before the opt-in was asked leaves the field out (Paper's 'did not say')", async () => {
    vi.stubEnv("PAPER_MARKETING_OPT_IN", "on");
    const r = await start();
    if (!r.ok) throw new Error(r.error);
    await db.query(`update builder_multi_carts set marketing_opt_in = null where token = $1`, [r.token]);
    expect((await payAndSend(r.token)).buyer).not.toHaveProperty("marketingOptIn");
  });

  it("Paper's rule as the builder checks it: true, false or null only", async () => {
    expect((await start()).ok).toBe(true);
    const body = { ...f.paper.dryRunCalls[0], buyer: { name: "x", email: "buyer@example.com", marketingOptIn: "yes" } };
    expect(intakeProblem(body)?.field).toBe("buyer.marketingOptIn");
  });

  it("on the cart page: unticked by default, kept with the cart, and a change makes a new payment page", () => {
    expect(EMPTY_MULTI.marketingOptIn).toBe(false);
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts: [], email: "", phone: "", codes: [] })).marketingOptIn).toBe(false);
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts: [], email: "", phone: "", codes: [], marketingOptIn: true })).marketingOptIn).toBe(true);
    expect(cartSignature([], "a@example.com", [], true)).not.toBe(cartSignature([], "a@example.com", [], false));
  });
});
