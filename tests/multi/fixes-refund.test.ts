import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { refundGift, type RefundResult } from "@/lib/multi/refund";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { cartById, giftById, giftsOf } from "@/lib/multi/store";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/** Pins the review fixes in lib/multi/refund. */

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
const TOTAL = 4871 + 4499;

async function paidCart() {
  const r = await startMultiCheckout(db, {
    gifts: [gift({ id: "a" }), gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    phone: "512-555-0100",
    clientKey: clientKey(),
    expectedTotalCents: TOTAL,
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
  return { cart, gifts: await giftsOf(db, cart.id) };
}
const who = { actor: "Kelsey", reason: "arrived crushed" };

/** Hold Paper's cancel answer until `release()`; `reached` resolves once it is asked. */
function gateCancel() {
  const real = f.paper.cancelUnit.bind(f.paper);
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  f.paper.cancelUnit = async (ref, unitRef) => {
    reached();
    await open;
    return real(ref, unitRef);
  };
  return { release, reached: reachedP };
}

describe("one refund at a time", () => {
  it("a second press while the first is running is told 'busy'; exactly one refund at Stripe", async () => {
    const { gifts } = await paidCart();
    const gate = gateCancel();
    const first = refundGift(db, gifts[0].id, who);
    await gate.reached;
    expect(await refundGift(db, gifts[0].id, { actor: "Dana", reason: "dup" })).toMatchObject({ ok: false, code: "busy" });
    gate.release();
    expect(await first).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect((await giftById(db, gifts[0].id))!.refund_status).toBe("refunded");
  });

  it("a refund left 'started' by a dead server can be taken over once its hold is old; not before", async () => {
    const { gifts } = await paidCart();
    const startedBy = async (agoMs: number) =>
      db.query(
        `update builder_multi_gifts
            set refund_status = 'started', refund_step = 'claimed', refund_by = 'Kelsey', refund_reason = 'arrived crushed',
                refund_cents = total_cents, refund_started_at = $2, refund_claimed_at = $2
          where id = $1`,
        [gifts[0].id, new Date(Date.now() - agoMs).toISOString()],
      );
    await startedBy(60_000);
    expect(await refundGift(db, gifts[0].id, { actor: "Dana", reason: "again" })).toMatchObject({ ok: false, code: "busy" });
    expect(f.stripe.refunds).toHaveLength(0);

    await startedBy(3 * 60_000);
    expect(await refundGift(db, gifts[0].id, { actor: "Dana", reason: "again" })).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect(await giftById(db, gifts[0].id)).toMatchObject({ refund_status: "refunded", refund_by: "Kelsey" });
  });

  it("refund-even-if-shipped in flight: a second press WITHOUT the tick is 'busy' (not 'shipped'), and the first completes", async () => {
    const { gifts } = await paidCart();
    f.paper.ship("MA-1001", "MA-1001-1");
    const gate = gateCancel();
    const a = refundGift(db, gifts[0].id, { ...who, evenIfShipped: true });
    await gate.reached;
    const b = await refundGift(db, gifts[0].id, { actor: "Dana", reason: "dup" });
    expect(b).toMatchObject({ ok: false, code: "busy" });
    gate.release();
    expect(await a).toMatchObject({ ok: true, done: true });
    const row = (await db.query<{ refund_status: string }>("select refund_status from builder_multi_gifts where id = $1", [gifts[0].id])).rows[0];
    expect(row.refund_status).toBe("refunded");
    expect(f.stripe.refunds).toHaveLength(1);
  });
});

describe("refund even if shipped", () => {
  it("says it will still arrive, records 'too_late', leaves the order as made, and logs it", async () => {
    const { gifts } = await paidCart();
    f.paper.ship("MA-1001", "MA-1001-1");
    const r: RefundResult = await refundGift(db, gifts[0].id, { ...who, evenIfShipped: true });
    expect(r).toMatchObject({ ok: true, done: true });
    if (!r.ok) throw new Error();
    expect(r.message).toContain("it will still arrive");
    expect(await giftById(db, gifts[0].id)).toMatchObject({ paper_cancel: "too_late", order_status: "created", refund_status: "refunded" });
    const log = await db.query<{ action: string }>("select action from builder_multi_log where gift_id = $1 order by id", [gifts[0].id]);
    expect(log.rows.map((l) => l.action)).toContain("refund_but_still_ships");
    expect(log.rows.map((l) => l.action)).not.toContain("cancelled_at_paper");
  });
});

describe("a tax record whose answer was lost", () => {
  /** The first record call reaches Stripe (the fake keeps it) but the answer never comes back. */
  function loseFirstTaxAnswer(opts: { idempotent: boolean }) {
    const real = f.stripe.taxTransaction.bind(f.stripe);
    let n = 0;
    f.stripe.taxTransaction = async (calculation: string, reference: string) => {
      if (++n === 1) {
        await real(calculation, reference);
        throw new Error("socket hang up");
      }
      // Stripe's idempotency key (ma-tax-<reference>) hands back the same record; the plain fake refuses.
      const before = f.stripe.taxTxns.find((t) => t.reference === reference);
      if (opts.idempotent && before) return before;
      return real(calculation, reference);
    };
  }

  it("fake as is (a second create is refused): the refund completes and the cart is flagged about Stripe Tax", async () => {
    loseFirstTaxAnswer({ idempotent: false });
    const { cart, gifts } = await paidCart();
    expect(gifts[0]).toMatchObject({ tax_txn_status: "failed", tax_txn_id: null, tax_txn_attempts: 1 });
    expect(f.stripe.taxTxns.map((t) => t.reference)).toContain("MA-1001-1");

    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(f.stripe.refunds).toHaveLength(1);
    expect((await giftById(db, gifts[0].id))!.refund_status).toBe("refunded");
    expect((await cartById(db, cart.id))!.needs_review).toMatch(/Stripe Tax/);
    expect(f.stripe.reversals).toHaveLength(0);
  });

  it("Stripe replays the record (idempotency key): the refund finds it and reverses it", async () => {
    loseFirstTaxAnswer({ idempotent: true });
    const { cart, gifts } = await paidCart();
    expect(gifts[0]).toMatchObject({ tax_txn_status: "failed", tax_txn_id: null, tax_txn_attempts: 1 });
    const recorded = f.stripe.taxTxns.find((t) => t.reference === "MA-1001-1")!;

    expect(await refundGift(db, gifts[0].id, who)).toMatchObject({ ok: true, done: true });
    expect(await giftById(db, gifts[0].id)).toMatchObject({ refund_status: "refunded", tax_txn_id: recorded.id, tax_txn_status: "recorded" });
    expect(f.stripe.reversals).toEqual([{ id: expect.any(String), original: recorded.id, reference: "MA-1001-1-refund" }]);
    expect((await cartById(db, cart.id))!.needs_review).toBeNull();
  });
});
