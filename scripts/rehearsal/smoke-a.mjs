// Smoke test A (REPORT §13.6) against the stand-ins, in a real browser:
// a group order of two piñatas (one to a PO box by FedEx → USPS Priority,
// confirmed in the pop-up), a discount code, paid on the Stripe stand-in;
// then the confirmation page, the receipt, the staff page, Paper's order,
// and a refund of both piñatas from the staff page.
//
//   node scripts/rehearsal/smoke-a.mjs
//
// Needs the stand-ins and the builder (BUILDER, default :3000) running with
// MULTI_ADDRESS_CHECKOUT=on and MULTI_STAFF_KEY set (STAFF_KEY here).
// Every request leaving the browser for anywhere but the builder and the
// stand-ins is blocked. Made-up people only.

import { createRequire } from "node:module";
// Playwright as installed on the machine (not a dependency of the builder)
const { chromium } = createRequire(import.meta.url)("playwright");

const BUILDER = process.env.BUILDER ?? "http://localhost:3000";
const CONTROL = "http://127.0.0.1:4100";
const STAFF_KEY = process.env.MULTI_STAFF_KEY ?? "";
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
const classic = {
  type: "shopify", design: "STANDARD", title: "Classic Piñatagrams",
  thumb: "https://cdn.shopify.com/s/files/1/1116/8788/files/CLASSIC_STANDARD.png?v=1751310452",
  art: "https://cdn.shopify.com/s/files/1/1116/8788/files/STANDARD_front.png?v=1728860086",
};
const gift = (id, name, address1, city, province, zip) => ({
  id, styleId: "googly", styleName: "Googly", boxImageUrl: null, logoZone: null, graphic: classic,
  message: `Happy birthday, ${name}!\nFrom: Alex`, filling: "Candy", addons: [], deliveryDate: day,
  carrier: "fedex", guaranteed: false, address: { name, address1, address2: "", city, province, zip, phone: "" },
});
const CART = {
  v: 1,
  gifts: [gift("g-a", "Sam Rivera", "100 Example St", "Austin", "TX", "78701"), gift("g-b", "Grandma", "PO Box 123", "Tulsa", "OK", "74103")],
  email: "buyer@example.com", phone: "", codes: [], marketingOptIn: false, clientKey: null, keyFor: null, lastToken: null, lastIds: [],
};

await control("/reset", { method: "POST" });
const browser = await chromium.launch({
  args: ["--host-resolver-rules=MAP api.stripe.com 127.0.0.1, MAP cdn.shopify.com 127.0.0.1"],
});
const context = await browser.newContext({ ignoreHTTPSErrors: true });
const blocked = new Set();
await context.route("**/*", (route) => {
  const host = new URL(route.request().url()).hostname;
  if (ALLOWED.has(host) || route.request().url().startsWith("data:")) return route.continue();
  blocked.add(host);
  return route.abort();
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

try {
  // 1. the design page offers the group order
  await page.goto(`${BUILDER}/design`, { waitUntil: "domcontentloaded" });
  check("the design page opens", (await page.title()).length > 0, await page.title());

  // 2. /send with two piñatas (the cart as the design page hands it over)
  await page.evaluate((c) => localStorage.setItem("pinatagrams-builder-multi-v1", JSON.stringify(c)), CART);
  await page.goto(`${BUILDER}/send`, { waitUntil: "networkidle" });
  check("/send shows both piñatas", (await page.locator('[aria-label^="Piñata "]').count()) === 2);

  // the PO box by FedEx: the Priority pop-up asks for the buyer's OK (it
  // opens by itself as the cart loads, and again at Pay if not answered)
  const dialog = page.getByRole("dialog");
  const askOk = async () => {
    const text = await dialog.innerText();
    check("the Priority pop-up opens and names the person", /Grandma/.test(text) && /USPS Priority/.test(text), text.split("\n")[0]);
    await page.getByRole("button", { name: "OK, ship by USPS Priority" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  if (await dialog.isVisible().catch(() => false)) await askOk();

  // 3. a code for everyone shows its saving
  await page.fill("#send-code", "SAVE10");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForTimeout(1500);
  const body = await page.locator("main").innerText();
  check("the discount code shows its saving", /SAVE10/.test(body) && /−|-\$/.test(body));

  // 3a. pay
  const pay = page.getByRole("button", { name: /^Pay/ });
  await pay.waitFor();
  await pay.click();
  await page.waitForTimeout(500);
  if (await dialog.isVisible().catch(() => false)) {
    await askOk();
    await pay.click();
  }
  await page.waitForURL(/api\.stripe\.com\/__pay\//, { timeout: 30_000 });
  check("Pay opens Stripe's page (stand-in)", true, page.url());
  await page.click("#pay");
  await page.waitForURL(/\/send\/thanks/, { timeout: 30_000 });

  // 4. the confirmation page, the receipt, the staff page
  await page.waitForFunction(() => /Thank you/.test(document.body.innerText), null, { timeout: 30_000 });
  const thanks = await page.locator("main").innerText();
  check("the confirmation page thanks the buyer", /Thank you/.test(thanks));
  check("it shows both piñatas", /Sam Rivera/.test(thanks) && /Grandma/.test(thanks));
  const mails = await control("/mails");
  const receipt = mails.find((m) => /^Your Piñatagrams order MT-/.test(m.subject));
  check("the receipt email went to the buyer", !!receipt && receipt.to?.[0] === "buyer@example.com", receipt?.subject);
  check("the receipt has the Priority line", !!receipt && /Priority/.test(receipt.text));
  const ref = /MT-\d+/.exec(receipt?.subject ?? "")?.[0];

  // 5. Paper has the order: two piñatas, one FedEx, one USPS Priority
  const orders = await control("/paper/orders");
  const order = orders.find((o) => o.body.reference === ref);
  check("Paper has the MT- order", !!order, ref);
  const carriers = (order?.body.units ?? []).map((u) => `${u.carrier}${/Priority/.test(u.shippingTitle) ? " Priority" : ""}`).sort();
  check("one FedEx, one USPS Priority", JSON.stringify(carriers) === JSON.stringify(["fedex", "usps Priority"]), carriers.join(", "));

  // staff page: sign in, the order is sent to Paper
  await page.goto(`${BUILDER}/staff/multi`, { waitUntil: "networkidle" });
  if (await page.locator("#staff-key").count()) {
    await page.fill("#staff-key", STAFF_KEY);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.locator("#staff-key").waitFor({ state: "detached", timeout: 15_000 });
    await page.goto(`${BUILDER}/staff/multi`, { waitUntil: "networkidle" });
  }
  const staff = await page.locator("main").innerText();
  check("the staff page lists the order", staff.includes(ref ?? "-"));
  check("the staff page lists no missing settings", !/Missing setting/.test(staff));
  const href = await page.getByRole("link", { name: ref }).first().getAttribute("href");
  await page.goto(`${BUILDER}${href}`, { waitUntil: "networkidle" });
  const detail = await page.locator("main").innerText();
  check("the order page shows both sent to Paper", (detail.match(/Paper has it/g) ?? []).length === 2);

  // 6. refund both piñatas from the staff page
  const cartId = page.url().split("/").pop();
  const db = await page.evaluate(() => document.body.innerHTML.match(/mg_[A-Za-z0-9_-]{16}/g));
  const ids = [...new Set(db ?? [])];
  for (const giftId of ids) {
    const r = await page.evaluate(
      async ({ giftId }) => {
        const res = await fetch("/api/staff/multi/refund", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ giftId, actor: "Rehearsal", reason: "Smoke test A" }),
        });
        return { status: res.status, body: await res.json() };
      },
      { giftId },
    );
    check(`refund of ${giftId.slice(0, 8)}…`, r.status === 200, JSON.stringify(r.body).slice(0, 120));
  }
  check("both piñatas had refund buttons", ids.length === 2, `${ids.length} found on ${cartId}`);
  const refunds = (await control("/mails")).filter((m) => /^Refund for your Piñatagrams order/.test(m.subject));
  check("two refund emails", refunds.length === 2);
  const after = (await control("/paper/orders")).find((o) => o.body.reference === ref);
  check("Paper shows both piñatas cancelled", (after?.units ?? []).every((u) => u.status === "cancelled"), (after?.units ?? []).map((u) => u.status).join(", "));
  const stripeCalls = (await control("/calls")).filter((c) => c.service === "stripe" && c.path === "/v1/refunds" && c.method === "POST");
  check("Stripe (stand-in) got two refunds", stripeCalls.length === 2);
} catch (e) {
  check("the run finished", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
  await page.screenshot({ path: process.env.SHOT ?? "smoke-a-failure.png" }).catch(() => {});
} finally {
  check("no errors in the page", errors.length === 0, errors.slice(0, 3).join(" | "));
  console.log(`blocked outside hosts: ${[...blocked].join(", ") || "none"}`);
  await browser.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} check(s) failed` : "Smoke test A: every check passed");
process.exitCode = failed ? 1 : 0;
