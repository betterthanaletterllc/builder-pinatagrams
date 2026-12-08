import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { signPaperNotice, verifyPaperNotice } from "@/lib/multi/paper";
import { handlePaperNotice } from "@/lib/multi/paper-notice";
import { refundGift } from "@/lib/multi/refund";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { staffCart } from "@/lib/multi/staff-view";
import { cartStatus } from "@/lib/multi/status";
import { cartById, giftsOf } from "@/lib/multi/store";
import { sweep } from "@/lib/multi/sweep";
import type { CartRow } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * "A unit shipped", from Paper Next: the builder saves the tracking and
 * sends the buyer that piñata's shipped email itself (Shopify never sees
 * these carts, so nobody else will).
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
    phone: "512-555-0100",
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
  return { cart, gifts: await giftsOf(db, cart.id), token: r.token };
}

describe("checking a notice really came from Paper", () => {
  const SECRET = "notify-secret-for-tests";
  const raw = JSON.stringify({ event: "unit.shipped", eventId: "evt_1", reference: "MA-1001", unitRef: "MA-1001-1", carrier: "fedex", trackingNumber: "794600000001", trackingUrl: "https://www.fedex.com/fedextrack/?trknbr=794600000001", shippedAt: "2026-12-13T15:00:00Z" });

  it("accepts the HMAC-SHA256 of the raw body, and reads the notice", () => {
    const n = verifyPaperNotice(raw, signPaperNotice(raw, SECRET), SECRET);
    expect(n).toMatchObject({ event: "unit.shipped", eventId: "evt_1", reference: "MA-1001", unitRef: "MA-1001-1", trackingNumber: "794600000001" });
  });

  it("refuses a missing, malformed or wrong signature, a changed body, the wrong secret, and no secret at all", () => {
    const good = signPaperNotice(raw, SECRET);
    expect(() => verifyPaperNotice(raw, null, SECRET)).toThrow(/missing or malformed/);
    expect(() => verifyPaperNotice(raw, "sha256=nope", SECRET)).toThrow(/missing or malformed/);
    expect(() => verifyPaperNotice(raw, good.replace("sha256=", ""), SECRET)).toThrow(/missing or malformed/);
    expect(() => verifyPaperNotice(raw.replace("MA-1001-1", "MA-1001-2"), good, SECRET)).toThrow(/does not match/);
    expect(() => verifyPaperNotice(raw, signPaperNotice(raw, "another-secret"), SECRET)).toThrow(/does not match/);
    expect(() => verifyPaperNotice(raw, good, "")).toThrow(/not configured/);
    // the intake token must not work as the notify secret
    expect(() => verifyPaperNotice(raw, signPaperNotice(raw, "intake-token"), SECRET)).toThrow();
  });

  it("a well-signed message of another kind is read (and then ignored) — never answered as a bad signature", async () => {
    const { db: scratch } = await freshDb();
    for (const body of [{ event: "ping" }, { event: "order.cancelled", reference: "MA-1001" }, { event: "unit.shipped" }, []]) {
      const raw2 = JSON.stringify(body);
      const n = verifyPaperNotice(raw2, signPaperNotice(raw2, SECRET), SECRET);
      expect(await handlePaperNotice(scratch, n)).toEqual({ status: 200, outcome: "ignored" });
    }
    expect(() => verifyPaperNotice("not json", signPaperNotice("not json", SECRET), SECRET)).toThrow();
  });

  it("extra fields Paper adds to a notice (its own order and unit numbers) are ignored, not refused", async () => {
    const { db: scratch } = await freshDb();
    const raw2 = JSON.stringify({ ...JSON.parse(raw), paperOrderNumber: "P-20481", paperUnitNumber: "P-20481-1", somethingNew: { a: 1 } });
    const n = verifyPaperNotice(raw2, signPaperNotice(raw2, SECRET), SECRET);
    expect(n).toMatchObject({ event: "unit.shipped", reference: "MA-1001", unitRef: "MA-1001-1" });
    expect(n).not.toHaveProperty("paperOrderNumber");
    // matched on OUR reference and unit reference, exactly: no such cart here
    expect(await handlePaperNotice(scratch, n)).toEqual({ status: 200, outcome: "not ours" });
  });

  it("reads numbers where text was expected (a tracking number sent as a number)", () => {
    const raw2 = JSON.stringify({ event: "unit.shipped", eventId: 77, reference: "MA-1001", unitRef: "MA-1001-1", trackingNumber: 794600000001 });
    expect(verifyPaperNotice(raw2, signPaperNotice(raw2, SECRET), SECRET)).toMatchObject({ eventId: "77", trackingNumber: "794600000001" });
  });
});

describe("a piñata ships", () => {
  it("saves the tracking, emails the buyer once for THAT piñata, and shows it on the buyer's and the staff page", async () => {
    const { cart, token } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped" });

    const [a, b] = await giftsOf(db, cart.id);
    expect(a).toMatchObject({ tracking_carrier: "fedex", tracking_number: "794600000001", tracking_url: "https://www.fedex.com/fedextrack/?trknbr=794600000001", shipped_mail: "sent" });
    expect(new Date(a.shipped_at!).toISOString()).toBe(NOW.toISOString());
    expect(b).toMatchObject({ tracking_number: null, shipped_at: null, shipped_mail: "none" });

    expect(f.mail.sent).toHaveLength(2); // receipt, then this
    const mail = f.mail.sent[1];
    expect(mail.to).toBe("buyer@example.com");
    expect(mail.key).toBe(`ma-shipped-${a.id}-794600000001`);
    expect(mail.mail.subject).toBe("Your piñata for Sam Rivera has shipped");
    expect(mail.mail.text).toContain("The piñata for Sam Rivera in Austin, TX is on its way with FedEx.");
    expect(mail.mail.text).toContain("Tracking number: 794600000001");
    expect(mail.mail.text).toContain("Track it: https://www.fedex.com/fedextrack/?trknbr=794600000001");
    expect(mail.mail.text).toContain("Order reference: MA-1001 (MA-1001-1)");
    // the recipient's street address is not repeated in an email
    expect(mail.mail.text + mail.mail.html).not.toContain("100 Example St");

    const page = (await cartStatus(db, token, { nudge: false }))!;
    expect(page.gifts.map((g) => [g.trackingNumber, g.trackingUrl])).toEqual([
      ["794600000001", "https://www.fedex.com/fedextrack/?trknbr=794600000001"],
      [null, null],
    ]);
    expect((await staffCart(db, cart.id))!.log.map((l) => l.action)).toEqual(expect.arrayContaining(["shipped", "shipped_email_sent"]));
  });

  it("a label bought AHEAD of the ship day (Paper says 'labelled') is not 'shipped': the buyer hears nothing until it is", async () => {
    const { cart, token } = await paidCart();
    f.paper.label("MA-1001", "MA-1001-1", "794600000001");
    expect(await sweep(db)).toMatchObject({ shippedEmails: 0 });
    expect(f.mail.sent).toHaveLength(1);
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: null, shipped_at: null });
    expect((await cartStatus(db, token, { nudge: false }))!.gifts[0].trackingNumber).toBeNull();
    // its ship day comes: Paper counts it shipped and says so
    expect(await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1", "794600000001"))).toEqual({ status: 200, outcome: "shipped" });
    expect(f.mail.sent).toHaveLength(2);
  });

  it("a piñata a person in Paper marked shipped WITHOUT a tracking number: the buyer is still told, with no tracking line", async () => {
    const { cart } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1", null);
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped" });
    const g = (await giftsOf(db, cart.id))[0];
    expect(g).toMatchObject({ tracking_number: null, shipped_mail: "sent" });
    expect(g.shipped_at).not.toBeNull();
    const mail = f.mail.sent[1].mail;
    expect(mail.subject).toBe("Your piñata for Sam Rivera has shipped");
    expect(mail.text).not.toMatch(/Tracking number|Track it/);
    // the same notice again: nothing more
    await handlePaperNotice(db, notice);
    expect(f.mail.sent).toHaveLength(2);
  });

  it("a label voided after Paper called it shipped, before the buyer was emailed: forgotten, not announced", async () => {
    const { cart } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.paper.voidLabel("MA-1001", "MA-1001-1");
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "out of date" });
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: null, shipped_at: null });
    expect(f.mail.sent).toHaveLength(1);
  });

  it("the same notice again (Paper retries), or twice at once, sends no second email", async () => {
    await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    await Promise.all([handlePaperNotice(db, notice), handlePaperNotice(db, notice)]);
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped" });
    expect(await handlePaperNotice(db, { ...notice, eventId: "evt_other" })).toEqual({ status: 200, outcome: "shipped" });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-shipped-"))).toHaveLength(1);
  });

  it("each piñata gets its own email", async () => {
    await paidCart();
    await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1", "794600000001"));
    await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-2", "794600000002"));
    expect(f.mail.sent.slice(1).map((m) => m.mail.subject)).toEqual(["Your piñata for Sam Rivera has shipped", "Your piñata for Grandma has shipped"]);
  });

  it("a label that was voided after the notice was queued: Paper is asked what is true NOW, and the buyer is told nothing", async () => {
    const { cart } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1", "794600000001");
    // the label is voided before the notice arrives (Paper doesn't announce that)
    const u = f.paper.unit("MA-1001", "MA-1001-1");
    Object.assign(u, { status: "scheduled", trackingNumber: null, trackingUrl: null });
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "out of date" });
    expect(f.mail.sent).toHaveLength(1);
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: null, shipped_at: null });
    // re-labelled with a new number: whichever notice arrives, the buyer is told the number Paper has NOW, once
    const second = f.paper.ship("MA-1001", "MA-1001-1", "794600000009");
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped" }); // the stale one
    expect(await handlePaperNotice(db, second)).toEqual({ status: 200, outcome: "shipped" });
    expect(f.mail.sent).toHaveLength(2);
    expect(f.mail.sent[1].mail.text).toContain("794600000009");
    expect(f.mail.sent[1].mail.text).not.toContain("794600000001");
    expect(f.mail.sent[1].mail.subject).toBe("Your piñata for Sam Rivera has shipped");
  });

  it("a label replaced AFTER the buyer was emailed: they get one more email with the new number, saying the old one is dead", async () => {
    const { cart, token } = await paidCart();
    await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1", "794600000001"));
    await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1", "794600000009"));
    const mails = f.mail.sent.slice(1);
    expect(mails.map((m) => m.mail.subject)).toEqual(["Your piñata for Sam Rivera has shipped", "New tracking number for your piñata for Sam Rivera"]);
    expect(mails[1].mail.text).toContain("794600000009");
    expect(mails[1].mail.text).toContain("the earlier one no longer works");
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: "794600000009", shipped_mails: 2 });
    expect((await cartStatus(db, token, { nudge: false }))!.gifts[0].trackingNumber).toBe("794600000009");
    // and the same news again changes nothing
    await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1", "794600000009"));
    expect(f.mail.sent).toHaveLength(3);
  });

  it("Paper announces a unit its own status page doesn't list: nothing is guessed, and Paper is asked to say it again", async () => {
    await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.paper.orders.get("MA-1001")!.units.shift(); // the status answer has lost that unit
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 500, outcome: "couldn't confirm with Paper" });
    expect(f.mail.sent).toHaveLength(1);
  });

  it("a notice that never arrives: the daily sweep asks Paper about every unshipped piñata and catches up", async () => {
    const { cart } = await paidCart();
    f.paper.ship("MA-1001", "MA-1001-2", "794600000002"); // shipped; no notice reaches the builder
    expect(await sweep(db)).toMatchObject({ shippedEmails: 1 });
    expect((await giftsOf(db, cart.id))[1]).toMatchObject({ tracking_number: "794600000002", shipped_mail: "sent" });
    expect(f.mail.sent[1].mail.subject).toBe("Your piñata for Grandma has shipped");
    expect(await sweep(db)).toMatchObject({ shippedEmails: 0 });
    expect(f.mail.sent).toHaveLength(2);
  });

  it("Paper can't be asked: nothing is sent, and Paper is asked to send the notice again", async () => {
    await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.paper.statusDown = true;
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 500, outcome: "couldn't confirm with Paper" });
    expect(f.mail.sent).toHaveLength(1);
    f.paper.statusDown = false;
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped" });
  });

  it("the email fails: the tracking is kept, Paper is asked to retry, and the daily sweep sends it if Paper never does", async () => {
    const { cart } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.mail.fail = "lost";
    // the shipment is saved; the email is the sweep's job now, so Paper needn't keep re-sending
    expect(await handlePaperNotice(db, notice)).toEqual({ status: 200, outcome: "shipped, email pending" });
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: "794600000001", shipped_mail: "failed" });
    expect((await staffCart(db, cart.id))!.attention).toMatch(/shipped email didn't go out/);
    f.mail.fail = null;
    expect(await sweep(db)).toMatchObject({ shippedEmails: 1 });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-shipped-"))).toHaveLength(1);
    expect(await sweep(db)).toMatchObject({ shippedEmails: 0 });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-shipped-"))).toHaveLength(1);
  });

  it("notices about anything that isn't a paid cart of ours are acknowledged and ignored", async () => {
    await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    expect(await handlePaperNotice(db, { ...notice, reference: "MA-9999" })).toEqual({ status: 200, outcome: "not ours" });
    expect(await handlePaperNotice(db, { ...notice, unitRef: "MA-1001-7" })).toEqual({ status: 200, outcome: "not ours" });
    // a unit of ANOTHER order claimed under this reference
    expect(await handlePaperNotice(db, { ...notice, reference: "MA-1002" })).toEqual({ status: 200, outcome: "not ours" });
    expect(await handlePaperNotice(db, { ...notice, event: "unit.cancelled" as never })).toEqual({ status: 200, outcome: "ignored" });
    expect(f.mail.sent).toHaveLength(1);
  });

  it("a tracking link that isn't https is never put in front of the buyer", async () => {
    const { cart, token } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.paper.unit("MA-1001", "MA-1001-1").trackingUrl = "javascript:alert(1)";
    await handlePaperNotice(db, { ...notice, trackingUrl: "javascript:alert(1)" });
    expect((await giftsOf(db, cart.id))[0].tracking_url).toBe("");
    expect((await cartStatus(db, token, { nudge: false }))!.gifts[0].trackingUrl).toBeNull();
    expect(f.mail.sent[1].mail.html).not.toContain("javascript:");
    expect(f.mail.sent[1].mail.text).toContain("Tracking number: 794600000001");
  });

  it("the shipped email failed and the label was voided before the sweep ran: the buyer is never sent the dead number", async () => {
    const { cart } = await paidCart();
    const notice = f.paper.ship("MA-1001", "MA-1001-1");
    f.mail.fail = "lost";
    await handlePaperNotice(db, notice);
    f.mail.fail = null;
    Object.assign(f.paper.unit("MA-1001", "MA-1001-1"), { status: "scheduled", trackingNumber: null, trackingUrl: null });
    expect(await sweep(db)).toMatchObject({ shippedEmails: 0 });
    expect(f.mail.sent).toHaveLength(1); // the receipt only
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ tracking_number: null, shipped_at: null, shipped_mail: "none" });
  });

  it("a piñata cancelled at Paper gets no shipped email; one refunded on purpose AFTER it shipped still gets its tracking", async () => {
    const { gifts } = await paidCart();
    // cancelled before shipping
    await refundGift(db, gifts[1].id, { actor: "Kelsey", reason: "buyer cancelled" });
    // refunded although it had shipped: it is really on its way, so the buyer is told
    f.paper.ship("MA-1001", "MA-1001-1");
    await refundGift(db, gifts[0].id, { actor: "Kelsey", reason: "goodwill", evenIfShipped: true });
    const before = f.mail.sent.length;
    expect(await handlePaperNotice(db, f.paper.ship("MA-1001", "MA-1001-1"))).toEqual({ status: 200, outcome: "shipped" });
    expect(f.mail.sent).toHaveLength(before + 1);
    expect(f.mail.sent.at(-1)!.mail.subject).toBe("Your piñata for Sam Rivera has shipped");
    await sweep(db);
    expect(f.mail.sent.filter((m) => /Grandma has shipped/.test(m.mail.subject))).toHaveLength(0);
  });
});
