import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { signPaperNotice, verifyPaperNotice, type PaperNotice } from "@/lib/multi/paper";
import { intakeProblem } from "@/lib/multi/paper-contract";
import { handlePaperNotice } from "@/lib/multi/paper-notice";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { recordPayment, settleCart } from "@/lib/multi/settle";
import { staffCart } from "@/lib/multi/staff-view";
import { cartStatus } from "@/lib/multi/status";
import { cartById, giftsOf } from "@/lib/multi/store";
import { sweep } from "@/lib/multi/sweep";
import type { CartRow, GiftInput } from "@/lib/multi/types";
import { ADDRESS_A, ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * The owner's rule (2026-12-08): FedEx can't deliver to a PO box or a
 * military address. Such a piñata is not refused: it goes by USPS Priority
 * Mail at the price the buyer chose, and the buyer is told why — beside that
 * recipient before paying, or by email when Paper makes the switch after.
 * (Made-up addresses only.)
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
const PO_BOX = { ...ADDRESS_A, address1: "PO Box 12" };
// The address form's state list has no AA/AE/AP (shared with the one-person
// checkout), so a military address reaches the cart as an APO/FPO city.
const MILITARY = { ...ADDRESS_A, address1: "Unit 2050", city: "APO", zip: "09021" };
const PO_NOTICE =
  "FedEx can't deliver to PO boxes, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.";

async function quoteOne(g: GiftInput) {
  const w = await loadWorld(HOST, null);
  if ("error" in w) throw new Error(w.error);
  return (await quoteCart([g], w, null)).quote.gifts[0];
}

const startCart = (first: GiftInput, priorityConfirmed?: string[]) =>
  startMultiCheckout(db, {
    gifts: [first, gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    clientKey: clientKey(),
    expectedTotalCents: 4871 + 4499,
    reqHost: HOST,
    origin: `https://${HOST}`,
    flow: "v2",
    previewVariant: null,
    ...(priorityConfirmed ? { priorityConfirmed } : {}),
  });

async function paidCart(first: GiftInput = gift({ id: "a" })) {
  const r = await startMultiCheckout(db, {
    gifts: [first, gift({ id: "b", address: ADDRESS_B })],
    email: "buyer@example.com",
    // the buyer said "OK, ship by USPS Priority" (the cart page's pop-up)
    priorityConfirmed: ["a"],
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
  return { cart, token: r.token };
}

const carrierChanged = (over: Partial<PaperNotice> = {}): PaperNotice => ({
  event: "unit.carrier_changed",
  eventId: "evt-carrier-MA-1001-1",
  reference: "MA-1001",
  unitRef: "MA-1001-1",
  carrier: "usps",
  trackingNumber: "",
  trackingUrl: "",
  shippedAt: "",
  service: "USPS Priority Mail",
  reason: "",
  reasonText: "",
  ...over,
});

describe("before payment: a FedEx piñata to a PO box or military address", () => {
  it("is not refused: it goes by USPS Priority at the same price, with the owner's notice beside it", async () => {
    const street = await quoteOne(gift({ id: "a" }));
    const po = await quoteOne(gift({ id: "a", address: PO_BOX }));
    expect(po.problems).toEqual([]);
    expect(po.carrier).toBe("usps");
    expect(po.notice).toBe(PO_NOTICE);
    expect(po.rows).toEqual([
      { label: "Googly piñata", cents: street.rows[0].cents },
      { label: "USPS Priority Mail", cents: street.rows[1].cents }, // FedEx's price, unchanged
    ]);
    expect(po.shippingCents).toBe(street.shippingCents);
    expect(street.notice).toBe("");
  });

  it("a military address says so", async () => {
    const q = await quoteOne(gift({ id: "a", address: MILITARY }));
    expect(q.problems).toEqual([]);
    expect(q.notice).toBe(
      "FedEx can't deliver to military addresses, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.",
    );
  });

  it("a USPS piñata to a PO box is plain USPS — no notice", async () => {
    f = await install({ variant: "version-b" });
    const w = await loadWorld("builder2.pinatagrams.com", null);
    if ("error" in w) throw new Error(w.error);
    const q = (await quoteCart([gift({ id: "a", carrier: "usps", deliveryDate: "2026-12-15", address: PO_BOX })], w, null)).quote.gifts[0];
    expect(q.problems).toEqual([]);
    expect(q.notice).toBe("");
  });

  // (A Chonky — which only FedEx carries — would still be stopped, but the
  // builder doesn't sell Chonky at all: lib/hub styleOffered.)

  it("the paid guaranteed date is not charged on a piñata going by Priority (Priority has no guaranteed date)", async () => {
    f = await install({ variant: "all-in" });
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart([gift({ id: "a", guaranteed: true, address: PO_BOX })], w, null);
    expect(quote.gifts[0].rows.map((r) => r.label)).toEqual(["Googly piñata", "USPS Priority Mail"]);
    expect(quote.gifts[0].shippingCents).toBe(1000);
  });
});

describe("the buyer must confirm the switch before paying", () => {
  it("a Priority piñata the buyer hasn't confirmed is refused before payment, naming that recipient", async () => {
    const r = await startCart(gift({ id: "a", address: PO_BOX }));
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      code: "priority_unconfirmed",
      giftId: "a",
      error: "Sam Rivera's piñata will ship by USPS Priority Mail — confirm that, then pay.",
    });
    expect(f.stripe.sessions.size).toBe(0);
    // confirming another piñata doesn't count
    expect(await startCart(gift({ id: "a", address: PO_BOX }), ["b"])).toMatchObject({ code: "priority_unconfirmed" });
    expect((await startCart(gift({ id: "a", address: PO_BOX }), ["a"])).ok).toBe(true);
  });

  it("an ordinary FedEx cart needs no confirmation", async () => {
    expect((await startCart(gift({ id: "a" }))).ok).toBe(true);
  });
});

describe("after payment: what Paper, the buyer and staff see", () => {
  it("Paper gets carrier usps with a USPS Priority title; the receipt, confirmation page and staff page all say Priority and why", async () => {
    const { cart, token } = await paidCart(gift({ id: "a", address: PO_BOX }));
    const body = f.paper.intakeCalls[0].body;
    expect(body.units[0]).toMatchObject({
      carrier: "usps",
      shippingTitle: "USPS Priority Mail — not a guaranteed delivery date",
    });
    expect(body.units[1]).toMatchObject({ carrier: "fedex" });
    // within Paper's contract (a PO box by USPS is fine)
    expect(intakeProblem(body, { key: f.paper.intakeCalls[0].key, today: "2026-12-08", nowMs: NOW.getTime(), fedexNeedsPhone: false })).toBeNull();

    const receipt = f.mail.sent[0].mail;
    expect(receipt.text).toContain("(USPS Priority Mail)");
    expect(receipt.text).toContain(PO_NOTICE);
    expect(receipt.html).toContain("USPS Priority Mail");

    const page = (await cartStatus(db, token, { nudge: false }))!;
    expect(page.gifts[0]).toMatchObject({ carrier: "USPS Priority Mail", notice: PO_NOTICE });
    expect(page.gifts[1]).toMatchObject({ carrier: "FedEx", notice: "" });
    expect((await staffCart(db, cart.id))!.gifts[0].summary.carrierLabel).toBe("USPS Priority Mail");
  });

  it("Paper's carrier_changed notice for a piñata the cart ALREADY switched sends no second explanation", async () => {
    await paidCart(gift({ id: "a", address: PO_BOX }));
    const before = f.mail.sent.length;
    expect(await handlePaperNotice(db, carrierChanged())).toEqual({ status: 200, outcome: "carrier changed" });
    expect(f.mail.sent.length).toBe(before);
  });
});

describe("Paper's own switch, as it takes the order (carrierChanged in its answer)", () => {
  it("recorded at once, and the buyer told Paper's reason — once", async () => {
    f.paper.switchOnIntake = {
      "MA-1001-1": { reason: "military", reasonText: "FedEx does not deliver to military addresses; sent by USPS Priority instead." },
    };
    const { cart } = await paidCart();
    const [a, b] = await giftsOf(db, cart.id);
    expect(a).toMatchObject({ carrier: "usps", carrier_mail: "sent" });
    expect(a.summary.notice).toBe(
      "FedEx can't deliver to military addresses, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.",
    );
    expect(b).toMatchObject({ carrier: "fedex", carrier_changed_at: null });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
    // the notice Paper also sends for it changes nothing more
    expect(await handlePaperNotice(db, carrierChanged({ reason: "military" }))).toMatchObject({ status: 200 });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
  });

  it("an address corrected in Paper: back to FedEx (reason address_corrected) — the record says FedEx again, no email", async () => {
    f.paper.switchOnIntake = { "MA-1001-1": { reason: "po_box", reasonText: "" } };
    const { cart, token } = await paidCart();
    const mails = f.mail.sent.length;
    expect(await handlePaperNotice(db, carrierChanged({ eventId: "back-1", carrier: "fedex", reason: "address_corrected" }))).toEqual({
      status: 200,
      outcome: "carrier changed back",
    });
    const [a] = await giftsOf(db, cart.id);
    expect(a).toMatchObject({ carrier: "fedex", carrier_changed_at: null });
    expect(a.summary.notice).toBeUndefined();
    expect(a.summary.rows.map((r) => r.label)).toContain("FedEx delivery");
    expect((await cartStatus(db, token, { nudge: false }))!.gifts[0]).toMatchObject({ carrier: "FedEx", notice: "" });
    expect(f.mail.sent.length).toBe(mails);
  });
});

describe("the builder's PO-box and military check is Paper's", () => {
  it("military is checked first, as Paper does, so both give the same reason", async () => {
    const { fedexCannotDeliver } = await import("@/lib/multi/paper-contract");
    const both = { address1: "PSC 1234 Box 56", address2: "PO Box 9", city: "APO", state: "AE", zip: "09021" };
    expect(fedexCannotDeliver(both)).toBe("military");
    for (const a of [
      { address1: "PO Box 12", city: "Austin", state: "TX", zip: "78701" },
      { address1: "100 Example St", address2: "P.O. Box 12", city: "Austin", state: "TX", zip: "78701" },
      { address1: "POB 12", city: "Austin", state: "TX", zip: "78701" },
    ]) expect(fedexCannotDeliver(a)).toBe("po_box");
    for (const a of [
      { address1: "Unit 1", city: "FPO", state: "TX", zip: "78701" },
      { address1: "Unit 1", city: "DPO", state: "TX", zip: "78701" },
      { address1: "Unit 1", city: "Austin", state: "AA", zip: "78701" },
      { address1: "Unit 1", city: "Austin", state: "AP", zip: "78701" },
      { address1: "Unit 1", city: "Austin", state: "TX", zip: "34001" },
      { address1: "Unit 1", city: "Austin", state: "TX", zip: "96301" },
    ]) expect(fedexCannotDeliver(a)).toBe("military");
    expect(fedexCannotDeliver({ address1: "100 Example St", city: "Austin", state: "TX", zip: "78701" })).toBeNull();
  });
});

describe("Paper switches a FedEx piñata after payment (unit.carrier_changed)", () => {
  it("saves the switch and emails the buyer the explanation for THAT recipient, once", async () => {
    const { cart, token } = await paidCart();
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    expect(await handlePaperNotice(db, carrierChanged())).toEqual({ status: 200, outcome: "carrier changed" });

    const [a, b] = await giftsOf(db, cart.id);
    expect(a).toMatchObject({ carrier: "usps", carrier_mail: "sent" });
    expect(a.summary).toMatchObject({ carrierLabel: "USPS Priority Mail" });
    expect(b).toMatchObject({ carrier: "fedex", carrier_changed_at: null });

    const mails = f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"));
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("buyer@example.com");
    expect(mails[0].key).toMatch(new RegExp(`^ma-carrier-${cart.id}-[0-9a-f]{24}$`));
    expect(mails[0].mail.subject).toBe("Your piñata for Sam Rivera will ship by USPS Priority Mail");
    // Paper caught something the cart didn't (a street address it knows is a box)
    expect(mails[0].mail.text).toContain(
      "FedEx can't deliver to this address, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.",
    );
    expect(mails[0].mail.text).toContain("Order reference: MA-1001 (MA-1001-1)");
    expect(mails[0].mail.text + mails[0].mail.html).not.toContain("100 Example St");

    // the same notice again (Paper retries), and a second notice: nothing new
    expect(await handlePaperNotice(db, carrierChanged())).toEqual({ status: 200, outcome: "duplicate" });
    expect(await handlePaperNotice(db, carrierChanged({ eventId: "evt-other" }))).toEqual({ status: 200, outcome: "carrier changed" });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);

    const page = (await cartStatus(db, token, { nudge: false }))!;
    expect(page.gifts[0]).toMatchObject({ carrier: "USPS Priority Mail" });
    expect(page.gifts[0].notice).toMatch(/USPS Priority Mail/);
    expect((await staffCart(db, cart.id))!.log.map((l) => l.action)).toEqual(
      expect.arrayContaining(["carrier_changed", "carrier_email_sent"]),
    );
  });

  it("the email fails: Paper is asked to send the notice again, and the retry sends it", async () => {
    const { cart } = await paidCart();
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    f.mail.fail = "refuse";
    expect(await handlePaperNotice(db, carrierChanged())).toEqual({ status: 500, outcome: "email pending" });
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ carrier: "usps", carrier_mail: "failed" });
    f.mail.fail = null;
    expect(await handlePaperNotice(db, carrierChanged())).toEqual({ status: 200, outcome: "carrier changed" });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
  });

  it("a notice that never arrives: the daily sweep sees Paper's status say USPS and catches up", async () => {
    const { cart } = await paidCart();
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    await sweep(db);
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ carrier: "usps", carrier_mail: "sent" });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
    await sweep(db);
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
  });

  it("a switch to anything other than USPS: no email to the buyer; staff are told", async () => {
    const { cart } = await paidCart();
    expect(await handlePaperNotice(db, carrierChanged({ carrier: "ups" }))).toEqual({ status: 200, outcome: "unexpected carrier" });
    expect((await giftsOf(db, cart.id))[0]).toMatchObject({ carrier: "fedex" });
    expect(f.mail.sent.filter((m) => m.to === "buyer@example.com" && m.key.startsWith("ma-carrier-"))).toHaveLength(0);
    expect((await staffCart(db, cart.id))!.log.map((l) => l.action)).toContain("carrier_change_unexpected");
  });

  it("a paid guaranteed date on a piñata Paper moved: staff are told to refund that fee, and the rows say Priority", async () => {
    vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
    const { cart } = await paidCart();
    const [a] = await giftsOf(db, cart.id);
    const rows = [...a.summary.rows, { label: "Guaranteed delivery date", cents: 700 }];
    await db.query(`update builder_multi_gifts set summary = summary || $2::jsonb where id = $1`, [a.id, JSON.stringify({ rows })]);
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    await handlePaperNotice(db, carrierChanged());
    const after = (await giftsOf(db, cart.id))[0];
    expect(after.summary.rows.map((r) => r.label)).toEqual(["Googly piñata", "USPS Priority Mail", "Guaranteed delivery date"]);
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.subject).toBe("Group order MA-1001: refund a guaranteed-date fee");
    expect(alerts[0].mail.text).toContain("$7.00");
  });

  it("two piñatas to the same person, both moved: ONE email for that recipient", async () => {
    const r = await startMultiCheckout(db, {
      gifts: [gift({ id: "a" }), gift({ id: "b" })],
      email: "buyer@example.com",
      clientKey: clientKey(),
      expectedTotalCents: 4871 * 2,
      reqHost: HOST,
      origin: `https://${HOST}`,
      flow: "v2",
      previewVariant: null,
    });
    if (!r.ok) throw new Error(r.error);
    const cart = (await db.query<CartRow>("select * from builder_multi_carts where token = $1", [r.token])).rows[0];
    f.stripe.pay(cart.stripe_session_id!);
    await recordPayment(db, await f.stripe.retrieveSession(cart.stripe_session_id!), "test");
    await settleCart(db, cart.id);
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    f.paper.unit("MA-1001", "MA-1001-2").carrier = "usps";
    expect(await handlePaperNotice(db, carrierChanged())).toMatchObject({ status: 200 });
    expect(await handlePaperNotice(db, carrierChanged({ eventId: "e2", unitRef: "MA-1001-2" }))).toMatchObject({ status: 200 });
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(1);
    expect((await giftsOf(db, cart.id)).map((g) => [g.carrier, g.carrier_mail])).toEqual([["usps", "sent"], ["usps", "sent"]]);
  });

  it("no email about a piñata being refunded, or cancelled in Paper", async () => {
    const { cart } = await paidCart();
    const [a, b] = await giftsOf(db, cart.id);
    await db.query(`update builder_multi_gifts set refund_status = 'started' where id = $1`, [a.id]);
    await db.query(`update builder_multi_gifts set paper_status = 'cancelled' where id = $1`, [b.id]);
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    f.paper.unit("MA-1001", "MA-1001-2").carrier = "usps";
    await handlePaperNotice(db, carrierChanged());
    await handlePaperNotice(db, carrierChanged({ eventId: "e2", unitRef: "MA-1001-2" }));
    expect(f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))).toHaveLength(0);
  });

  it("Paper's agreed notice body, exactly as sent and signed: read, and the buyer told Paper's reason", async () => {
    const { cart } = await paidCart();
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    const SECRET = "notify-secret-for-tests";
    const raw = JSON.stringify({
      event: "unit.carrier_changed",
      eventId: "6f1c2a8e-3b7d-4e59-9a21-0c4d5e6f7a8b",
      reference: "MA-1001",
      unitRef: "MA-1001-1",
      paperOrderNumber: "MA-1001",
      paperUnitNumber: 1,
      fromCarrier: "fedex",
      toCarrier: "usps",
      service: "USPS Priority Mail",
      reason: "po_box",
      reasonText: "FedEx can't deliver to a PO box.",
      changedAt: "2026-12-08T20:30:00Z",
    });
    const n = verifyPaperNotice(raw, signPaperNotice(raw, SECRET), SECRET);
    expect(n).toMatchObject({ event: "unit.carrier_changed", carrier: "usps", reason: "po_box", unitRef: "MA-1001-1" });
    expect(await handlePaperNotice(db, n)).toEqual({ status: 200, outcome: "carrier changed" });
    const mails = f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"));
    expect(mails).toHaveLength(1);
    // a known reason: the builder's own words (Paper's sentence is not shown)
    expect(mails[0].mail.text).toContain(PO_NOTICE);
    expect(mails[0].mail.text).not.toContain("FedEx can't deliver to a PO box.");
    expect((await giftsOf(db, cart.id))[0].summary.notice).toBe(PO_NOTICE);
  });

  it("a staff switch to USPS First Class Mail: that wording in the email subject, the summary row and the label — never Priority", async () => {
    const { cart } = await paidCart();
    await handlePaperNotice(db, carrierChanged({ reason: "staff", service: "USPS First Class Mail", reasonText: "" }));
    const [a] = await giftsOf(db, cart.id);
    expect(a.summary.carrierLabel).toBe("USPS First Class Mail");
    expect(a.summary.rows.map((r) => r.label)).toContain("USPS First Class Mail");
    expect(a.summary.rows.map((r) => r.label)).not.toContain("USPS Priority Mail");
    expect(a.summary.notice).toBe("This piñata will ship by USPS First Class Mail instead of FedEx. USPS First Class Mail isn't a guaranteed delivery date.");
    const mail = f.mail.sent.at(-1)!.mail;
    expect(mail.subject).toBe("Your piñata for Sam Rivera will ship by USPS First Class Mail");
    expect(mail.text).not.toMatch(/Priority/);
  });

  it("no service named: plain \"USPS\", never a Priority Paper didn't say", async () => {
    const { cart } = await paidCart();
    await handlePaperNotice(db, carrierChanged({ reason: "staff", service: undefined }));
    const [a] = await giftsOf(db, cart.id);
    expect(a.summary.carrierLabel).toBe("USPS");
    expect(f.mail.sent.at(-1)!.mail.subject).toBe("Your piñata for Sam Rivera will ship by USPS");
  });

  it("an unknown reason code: Paper's own sentence is shown; `carrier` works as the name for toCarrier; a unit of null is ignored", async () => {
    const { cart } = await paidCart();
    f.paper.unit("MA-1001", "MA-1001-1").carrier = "usps";
    await handlePaperNotice(db, carrierChanged({ reason: "remote_area", reasonText: "FedEx doesn't serve this ZIP code" }));
    const mail = f.mail.sent.filter((m) => m.key.startsWith("ma-carrier-"))[0];
    expect(mail.mail.text).toContain(
      "FedEx doesn't serve this ZIP code. So this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.",
    );
    expect((await giftsOf(db, cart.id))[0].carrier).toBe("usps");
    const SECRET = "notify-secret-for-tests";
    const raw = JSON.stringify({ event: "unit.carrier_changed", eventId: "x", reference: "MA-1001", unitRef: null, toCarrier: "usps", reason: "po_box" });
    expect(await handlePaperNotice(db, verifyPaperNotice(raw, signPaperNotice(raw, SECRET), SECRET))).toEqual({ status: 200, outcome: "ignored" });
  });

  it("a notice about a cart that isn't ours is acknowledged and ignored", async () => {
    await paidCart();
    expect(await handlePaperNotice(db, carrierChanged({ reference: "MA-9999" }))).toEqual({ status: 200, outcome: "not ours" });
  });
});
