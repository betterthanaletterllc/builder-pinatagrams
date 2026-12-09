import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { needsPaperCancel } from "@/lib/multi/deliver";
import { signPaperNotice, type PaperNotice } from "@/lib/multi/paper";
import { handlePaperNotice } from "@/lib/multi/paper-notice";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById, giftsOf } from "@/lib/multi/store";
import { sweep } from "@/lib/multi/sweep";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * Round 2, contract C: staff refund a piñata from Paper's order page; Paper
 * asks the builder (unit.refund_requested, signed like its other notices);
 * the builder refunds it through Stripe with the staff page's own code,
 * emails the buyer, and answers as the contract says. Paper cancels the
 * piñata itself if its staff chose to.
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
async function paidCart() {
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
  });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  let cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
  f.stripe.pay(cart.stripe_session_id!);
  await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
  await settleCart(db, cart.id);
  cart = (await cartById(db, cart.id))!;
  return cart;
}

/** Paper's request, as the contract shows it (the made-up staff email is ours). */
const request = (over: Partial<PaperNotice> = {}): PaperNotice => ({
  event: "unit.refund_requested",
  eventId: "refund-evt-1",
  reference: "MA-1001",
  unitRef: "MA-1001-1",
  carrier: "",
  trackingNumber: "",
  trackingUrl: "",
  shippedAt: "",
  amountCents: 4871,
  includesShipping: true,
  reason: "Arrived damaged",
  requestedBy: "staff@example.com",
  ...over,
});

describe("a refund started in Paper", () => {
  it("is refunded through Stripe, the buyer is emailed, and Paper hears refunded + the refund id", async () => {
    const cart = await paidCart();
    const r = await handlePaperNotice(db, request());
    const [a, b] = await giftsOf(db, cart.id);
    expect(r).toMatchObject({ status: 200, body: { result: "refunded", refundId: a.stripe_refund_id, amountCents: 4871 } });
    expect(a).toMatchObject({ refund_status: "refunded", refund_cents: 4871, paper_cancel: "paper_decides" });
    expect(a.refund_by).toBe("Paper (staff@example.com)");
    expect(a.refund_reason).toBe("Arrived damaged");
    expect(b.refund_status).toBe("none");
    expect(f.stripe.refunds).toHaveLength(1);
    expect(f.mail.sent.filter((m) => m.key === `ma-refund-mail-${a.id}`)).toHaveLength(1);
    // Paper cancels it itself if its staff chose to: nothing is cancelled from here, now or by the sweep
    expect(f.paper.cancelCalls).toEqual([]);
    expect(needsPaperCancel(a)).toBe(false);
    await sweep(db);
    expect(f.paper.cancelCalls).toEqual([]);
  });

  it("the same request again (Ask again: same eventId) gets the first refund back and no second refund; a NEW request for it is refused", async () => {
    const cart = await paidCart();
    await handlePaperNotice(db, request());
    const [a] = await giftsOf(db, cart.id);
    expect(await handlePaperNotice(db, request())).toMatchObject({
      status: 200,
      body: { result: "already_refunded", refundId: a.stripe_refund_id, amountCents: 4871 },
    });
    const again = await handlePaperNotice(db, request({ eventId: "refund-evt-2" }));
    expect(again).toMatchObject({ status: 422 });
    expect((again.body as { error: string }).error).toMatch(/^This piñata was already refunded in full \(\$48\.71/);
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("two requests at once: the one that lost the claim is never told 'refunded' — not even on Ask again", async () => {
    const cart = await paidCart();
    const [a] = await giftsOf(db, cart.id);
    // B arrived, wrote its row, and lost the claim to A
    await db.query(
      `insert into builder_multi_events (id, type, cart_id, received_at, outcome) values ('paper:refund-evt-B', 'unit.refund_requested', $1, now(), 'received')`,
      [cart.id],
    );
    expect(await handlePaperNotice(db, request({ eventId: "refund-evt-A" }))).toMatchObject({ status: 200, body: { result: "refunded" } });
    expect((await giftsOf(db, cart.id))[0].refund_event_id).toBe("refund-evt-A");
    expect((await handlePaperNotice(db, request({ eventId: "refund-evt-B" }))).status).toBe(422);
    expect((await handlePaperNotice(db, request({ eventId: "refund-evt-B" }))).status).toBe(422);
    expect(f.stripe.refunds).toHaveLength(1);
    expect(a.id).toBeTruthy();
  });

  it("a staff-page refund under way: Paper's request is refused, and Ask again too", async () => {
    const cart = await paidCart();
    const [a] = await giftsOf(db, cart.id);
    await db.query(
      `update builder_multi_gifts set refund_status = 'started', refund_step = 'claimed', refund_claimed_at = now(), refund_by = 'Staff' where id = $1`,
      [a.id],
    );
    expect((await handlePaperNotice(db, request())).status).toBe(422);
    expect((await handlePaperNotice(db, request())).status).toBe(422);
    expect(f.stripe.refunds).toHaveLength(0);
  });

  it("a piñata already refunded in full on the builder's staff page: Paper hears already_refunded with that refund, nothing refunded twice", async () => {
    const cart = await paidCart();
    const { refundGift } = await import("@/lib/multi/refund");
    const [a] = await giftsOf(db, cart.id);
    expect((await refundGift(db, a.id, { actor: "Staff", reason: "Asked by phone" })).ok).toBe(true);
    const [a2] = await giftsOf(db, cart.id);
    expect(await handlePaperNotice(db, request())).toMatchObject({
      status: 200,
      body: { result: "already_refunded", refundId: a2.stripe_refund_id, amountCents: 4871 },
    });
    // the same answer on Ask again; a part of it is still refused
    expect((await handlePaperNotice(db, request())).body).toMatchObject({ result: "already_refunded", refundId: a2.stripe_refund_id });
    expect((await handlePaperNotice(db, request({ eventId: "refund-evt-9", amountCents: 1000 }))).status).toBe(422);
    expect(f.stripe.refunds).toHaveLength(1);
  });

  it("refused (422, in plain words): more than was paid, part of a piñata, no such piñata", async () => {
    await paidCart();
    expect(await handlePaperNotice(db, request({ amountCents: 9999 }))).toMatchObject({
      status: 422,
      body: { error: "That is more than was paid for this piñata ($48.71)." },
    });
    expect((await handlePaperNotice(db, request({ amountCents: 1000 }))).status).toBe(422);
    expect((await handlePaperNotice(db, request({ amountCents: null }))).status).toBe(422);
    expect(await handlePaperNotice(db, request({ unitRef: "MA-1001-9" }))).toMatchObject({ status: 422 });
    expect(f.stripe.refunds).toHaveLength(0);
  });

  it("refused (422): a disputed payment, and one too old to refund through Stripe", async () => {
    const cart = await paidCart();
    await db.query(`insert into builder_multi_log (cart_id, at, actor, action) values ($1, now(), 'stripe', 'dispute')`, [cart.id]);
    expect(await handlePaperNotice(db, request())).toMatchObject({ status: 422, body: { error: expect.stringMatching(/dispute/) } });
    await db.query(`delete from builder_multi_log where action = 'dispute'`);
    vi.setSystemTime(new Date(NOW.getTime() + 181 * 86_400_000));
    expect(await handlePaperNotice(db, request())).toMatchObject({ status: 422, body: { error: expect.stringMatching(/180 days/) } });
    expect(f.stripe.refunds).toHaveLength(0);
  });

  it("Stripe doesn't answer: 503 (ask again), and the next try finishes the same refund", async () => {
    const cart = await paidCart();
    f.stripe.failRefund = true;
    expect((await handlePaperNotice(db, request())).status).toBe(503);
    f.stripe.failRefund = false;
    vi.setSystemTime(new Date(NOW.getTime() + 3 * 60_000)); // past the refund's lease
    const again = await handlePaperNotice(db, request());
    const [a] = await giftsOf(db, cart.id);
    expect(again).toMatchObject({ status: 200, body: { result: "refunded", refundId: a.stripe_refund_id } });
    expect(f.stripe.refunds).toHaveLength(1);
  });
});

describe("over the wire", () => {
  it("signed like Paper's other notices; answered with exactly the contract's body", async () => {
    const cart = await paidCart();
    const SECRET = "notify-secret-for-tests-0123456789abcdef";
    for (const [k, v] of Object.entries({
      BUILDER_DATABASE_URL: "postgres://user:pass@db.test/builder",
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_WEBHOOK_SECRET: "whsec_fake",
      PAPER_INTAKE_URL: "https://paper.test",
      PAPER_INTAKE_SECRET: "intake-token-for-tests-0123456789abcdef",
      PAPER_NOTIFY_SECRET: SECRET,
      HUB_DISCOUNT_TOKEN: "hub-discount-token-for-tests-0123456789",
      RESEND_API_KEY: "re_fake",
      MULTI_RECEIPT_FROM: "Orders <orders@example.com>",
    MULTI_RECEIPT_REPLY_TO: "help@example.com",
    MULTI_BUSINESS_ADDRESS: "100 Example Rd, Austin, TX 78701",
    })) vi.stubEnv(k, v);
    const { setDbForTests } = await import("@/lib/multi/db");
    setDbForTests(db);
    const { POST } = await import("@/app/api/webhooks/paper/route");
    const raw = JSON.stringify({
      event: "unit.refund_requested",
      eventId: "0b6f2c1e-7b8a-4c0d-9e1f-2a3b4c5d6e7f",
      reference: "MA-1001",
      unitRef: "MA-1001-2",
      paperOrderNumber: "MA-1001",
      paperUnitNumber: 2,
      amountCents: 4499,
      includesShipping: true,
      reason: "Customer asked",
      requestedBy: "staff@example.com",
      requestedAt: "2026-12-09T10:00:00Z",
    });
    const res = await POST(new Request(`https://${HOST}/api/webhooks/paper`, { method: "POST", body: raw, headers: { "x-paper-signature": signPaperNotice(raw, SECRET) } }));
    const [, b] = await giftsOf(db, cart.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "refunded", refundId: b.stripe_refund_id, amountCents: 4499 });
    const bad = await POST(new Request(`https://${HOST}/api/webhooks/paper`, { method: "POST", body: raw, headers: { "x-paper-signature": signPaperNotice(raw, "wrong") } }));
    expect(bad.status).toBe(401);
  });
});
