// Phase 3 rehearsal (REPORT §15): single piñatas on Stripe, the saved card
// and charges from Paper, against the stand-ins, in a real browser.
//
//   node scripts/rehearsal/smoke-single.mjs
//
// Needs the stand-ins, and the builder (BUILDER, default :3000) running with
// SINGLE_STRIPE_SHARE=100, SAVE_CARD_FOR_CHANGES=on, PAPER_CHARGES=on and
// every group-order setting (MULTI_ADDRESS_CHECKOUT may be off), plus
// MULTI_STAFF_KEY and SHOPIFY_CLIENT_SECRET as the server has them (to sign
// in, and to sign a stand-in Shopify "orders/paid"). Made-up people only.

import { createHmac } from "node:crypto";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");
const BUILDER = process.env.BUILDER ?? "http://localhost:3000";
const CONTROL = "http://127.0.0.1:4100";
const ALLOWED = new Set(["127.0.0.1", "localhost", "api.stripe.com", "cdn.shopify.com"]);

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const control = async (path, init) => (await fetch(`${CONTROL}${path}`, init)).json();
const day = (() => {
  const d = new Date(Date.now() + 8 * 86_400_000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const line = (over = {}) => ({
  id: "l1", styleId: "googly", styleName: "Googly", boxImageUrl: null, logoZone: null,
  graphic: {
    type: "shopify", design: "STANDARD", title: "Classic Piñatagrams",
    thumb: "https://cdn.shopify.com/s/files/1/1116/8788/files/CLASSIC_STANDARD.png?v=1751310452",
    art: "https://cdn.shopify.com/s/files/1/1116/8788/files/STANDARD_front.png?v=1728860086",
  },
  message: "Happy birthday!\nFrom: Alex", filling: "Candy", addons: [], deliveryDate: day, carrier: "fedex",
  address: { name: "Sam Rivera", address1: "100 Example St", address2: "", city: "Austin", province: "TX", zip: "78701", phone: "" },
  qty: 1, ...over,
});

await control("/reset", { method: "POST" });
const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP api.stripe.com 127.0.0.1, MAP cdn.shopify.com 127.0.0.1"] });
const context = await browser.newContext({ ignoreHTTPSErrors: true });
await context.route("**/*", (route) => (ALLOWED.has(new URL(route.request().url()).hostname) ? route.continue() : route.abort()));
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
// the checkout as the page makes it (same origin, the visitor's cookies)
const checkout = (body) =>
  page.evaluate(async (body) => {
    const r = await fetch("/api/checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  }, body);
const cookies = async () => Object.fromEntries((await context.cookies(BUILDER)).map((c) => [c.name, c.value]));

try {
  await page.goto(`${BUILDER}/design`, { waitUntil: "domcontentloaded" });

  // 1. a single piñata goes to Stripe; the visitor gets a sticky draw
  const first = await checkout({ lines: [line()] });
  const order = first.json.orders?.[0];
  check("a single piñata goes to Stripe's page", first.json.payPath === "stripe" && /^stripe:/.test(order?.draftOrderId ?? ""), order?.invoiceUrl);
  const c1 = await cookies();
  check("the visitor's draw is kept in a cookie", /^\d{1,4}\.[A-Za-z0-9_-]{8,24}$/.test(c1.pg_pay_draw ?? ""), `pg_pay_draw=${c1.pg_pay_draw}`);

  // Stripe's page: the gift-card line, the consent line, asks the email
  await page.goto(order.invoiceUrl);
  const submit = await page.locator("#submit-text").innerText().catch(() => "");
  const consent = await page.locator("#after-submit-text").innerText().catch(() => "");
  check("Stripe's page says how to pay with a gift card", /gift card/.test(submit), submit.slice(0, 60));
  check("Stripe's page shows the consent line", consent === "We may charge this card for changes you ask us to make to this order.", consent);
  check("Stripe's page asks for the email itself", (await page.locator("#email-input").count()) === 1);
  await page.fill("#email-input", "single-buyer@example.com");
  await page.click("#pay");
  await page.waitForURL(/\/send\/thanks/, { timeout: 30_000 });
  await page.waitForFunction(() => /Thank you/.test(document.body.innerText), null, { timeout: 30_000 });
  check("the confirmation page thanks the buyer", true);
  const mails = await control("/mails");
  const receipt = mails.find((m) => /^Order confirmed: MT-\d+ \(1 piñata\)$/.test(m.subject));
  check("the receipt went to the email typed on Stripe's page", receipt?.to?.[0] === "single-buyer@example.com", receipt?.subject);
  const ref = /MT-\d+/.exec(receipt?.subject ?? "")?.[0];
  const paperOrder = (await control("/paper/orders")).find((o) => o.body.reference === ref);
  check("Paper has it as an order of one", paperOrder?.body.units.length === 1 && paperOrder?.body.buyer.email === "single-buyer@example.com", ref);
  const status = await page.evaluate(async (id) => (await (await fetch("/api/order-status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draftOrderId: id }) })).json()).status, order.draftOrderId);
  check("the page's pending-order check says paid", status === "paid");

  // 2. a change charged from Paper: saved card, then a declined one
  const unitRef = `${ref}-1`;
  // the request exactly as paper-next docs/channel-charges.md (a82d795) shows it
  const ask = (eventId, amountCents, kind, description) =>
    control("/paper/notice", {
      method: "POST",
      body: JSON.stringify({
        event: "unit.charge_requested", eventId, reference: ref, unitRef, paperOrderNumber: ref, paperUnitNumber: 1,
        amountCents, kind, description, reason: "staff notes, not for the buyer", requestedBy: "staff@example.com",
        requestedAt: new Date().toISOString(),
      }),
    });
  const charge = await ask("rehearsal-charge-1", 1200, "shipping_upgrade", "Upgrade to FedEx 2Day for the piñata to Austin, TX");
  check("Paper's charge request: charged to the saved card, tax added", charge.status === 200 && charge.body?.result === "charged" && charge.body?.taxCents > 0, JSON.stringify(charge.body));
  const again = await ask("rehearsal-charge-1", 1200, "shipping_upgrade", "Upgrade to FedEx 2Day for the piñata to Austin, TX");
  check("asked again: already_charged, same charge and amounts", again.body?.result === "already_charged" && again.body?.chargeId === charge.body?.chargeId && again.body?.taxCents === charge.body?.taxCents);
  const chargeReceipt = (await control("/mails")).find((m) => /^Receipt for a change/.test(m.subject));
  check("the buyer got a receipt for the change", chargeReceipt?.to?.[0] === "single-buyer@example.com");
  await control("/stripe/decline?on=1", { method: "POST" });
  const declined = await ask("rehearsal-charge-2", 800, "other", "A new message on the card");
  await control("/stripe/decline?on=0", { method: "POST" });
  check("a declined card: needs_customer_action with expiresAt, and no link sent to Paper", declined.body?.result === "needs_customer_action" && !!declined.body?.expiresAt && !("paymentUrl" in (declined.body ?? {})), JSON.stringify(declined.body));
  const linkMail = (await control("/mails")).find((m) => /^Payment needed/.test(m.subject));
  const link = /https:\/\/api\.stripe\.com\/__pay\/\w+/.exec(linkMail?.text ?? "")?.[0];
  check("the buyer was emailed the payment page", !!link, link);
  await page.goto(link);
  await page.click("#pay");
  await page.waitForLoadState("domcontentloaded");
  const after = await ask("rehearsal-charge-2", 800, "other", "A new message on the card");
  check("paid through the link: Paper's next ask hears already_charged", after.body?.result === "already_charged", JSON.stringify(after.body));

  // 3. back from Stripe's page → the next checkout is Shopify's
  await page.goto(`${BUILDER}/design`, { waitUntil: "domcontentloaded" });
  const second = await checkout({ lines: [line({ id: "l2" })] });
  await page.goto(second.json.orders[0].invoiceUrl);
  await page.click("#back");
  await page.waitForURL(/\/design/, { timeout: 30_000 });
  check("Stripe's back arrow lands on the cart", true, page.url());
  check("…and notes the buyer came back", (await cookies()).pg_pay_back === "1");
  const third = await checkout({ lines: [line({ id: "l3" })] });
  check("the next checkout opens Shopify's page", /myshopify\.com\/invoices\//.test(third.json.orders?.[0]?.invoiceUrl ?? ""));
  const draft = (await control("/calls")).filter((c) => c.service === "shopify" && String(c.body?.query).includes("draftOrderCreate")).at(-1);
  const attrs = Object.fromEntries((draft?.body.variables.input.customAttributes ?? []).map((a) => [a.key, a.value]));
  check("the Shopify draft says which path and why", attrs._payPath === "shopify" && attrs._payAssigned === "stripe" && /^pc_/.test(attrs._payCheckout ?? ""), JSON.stringify({ _payPath: attrs._payPath, _payAssigned: attrs._payAssigned }));

  // Shopify says that order was paid (a signed orders/paid, as Shopify sends it)
  const paid = JSON.stringify({ id: 777001, tags: "builder", current_total_price: "48.71", processed_at: new Date().toISOString(), note_attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })), line_items: [] });
  const hmac = createHmac("sha256", process.env.SHOPIFY_CLIENT_SECRET ?? "").update(paid).digest("base64");
  const w = await fetch(`${BUILDER}/api/webhooks/orders-paid`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Hmac-Sha256": hmac, "X-Shopify-Topic": "orders/paid" }, body: paid });
  check("Shopify's orders/paid is taken", w.status === 200);

  // 4. the staff page: comparison and kill switch
  await page.goto(`${BUILDER}/staff/multi`, { waitUntil: "networkidle" });
  if (await page.locator("#staff-key").count()) {
    await page.fill("#staff-key", process.env.MULTI_STAFF_KEY ?? "");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.locator("#staff-key").waitFor({ state: "detached", timeout: 15_000 });
    await page.goto(`${BUILDER}/staff/multi`, { waitUntil: "networkidle" });
  }
  await page.waitForTimeout(1500); // the orders/paid record is written after Shopify's answer
  await page.reload({ waitUntil: "networkidle" });
  const staff = await page.locator("main").innerText();
  check("the staff page says the share is on", /On: 100% of visitors/.test(staff));
  const rowText = {};
  for (const label of ["Drawn for Stripe", "Drawn for Shopify"]) {
    rowText[label] = (await page.locator("tr", { hasText: label }).first().innerText()).replace(/\s+/g, " ").trim();
  }
  const row = (label) => rowText[label] ?? "";
  check("comparison: drawn for Stripe (1 visitor who paid; 3 checkouts, 2 paid)", /Drawn for Stripe 1 100\.0% paid 3 2 66\.7%/.test(row("Drawn for Stripe")), row("Drawn for Stripe"));
  check("comparison: why one went to Shopify", /came back from Stripe/.test(staff));
  await page.getByPlaceholder("Your name").fill("Rehearsal");
  await page.getByRole("button", { name: "Send every single piñata to Shopify now" }).click();
  await page.getByText("Done: every single piñata goes to Shopify").waitFor({ timeout: 10_000 });
  const killed = await checkout({ lines: [line({ id: "l4" })] });
  const killedDraft = (await control("/calls")).filter((c) => c.service === "shopify" && String(c.body?.query).includes("draftOrderCreate")).at(-1);
  check("kill switch: Shopify's page, no pay attributes (today's checkout)", /myshopify/.test(killed.json.orders?.[0]?.invoiceUrl ?? "") && !killedDraft.body.variables.input.customAttributes.some((a) => a.key.startsWith("_pay")));
  await page.reload({ waitUntil: "networkidle" });
  await page.getByPlaceholder("Your name").fill("Rehearsal");
  await page.getByRole("button", { name: "Let the share setting work again" }).click();
  await page.getByText("Done: the share setting works again").waitFor({ timeout: 10_000 });
  await page.context().clearCookies({ name: "pg_pay_back" });
  const back = await checkout({ lines: [line({ id: "l5" })] });
  check("switch back on: Stripe again", back.json.payPath === "stripe");
} catch (e) {
  check("the run finished", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
  await page.screenshot({ path: process.env.SHOT ?? "smoke-single-failure.png" }).catch(() => {});
} finally {
  check("no errors in the page", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} check(s) failed` : "Phase 3 rehearsal: every check passed");
process.exitCode = failed ? 1 : 0;
