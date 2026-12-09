// Smoke test B (REPORT §13.6) against the stand-ins: with the switch off,
// a one-person Shopify checkout on this branch sends Shopify exactly what
// main sends. Posts the same carts to main (MAIN, default :3001) and to the
// branch (BRANCH, default :3000) and compares every draftOrderCreate input,
// the answer to the browser, and the Set-Cookie headers.
//
//   node scripts/rehearsal/smoke-b.mjs
//
// Needs scripts/rehearsal/stand-ins.mjs running. Made-up people only.

const MAIN = process.env.MAIN ?? "http://127.0.0.1:3001";
const BRANCH = process.env.BRANCH ?? "http://127.0.0.1:3000";
const CONTROL = "http://127.0.0.1:4100";

const addr = { name: "Sam Rivera", address1: "100 Example St", address2: "", city: "Austin", province: "TX", zip: "78701", phone: "" };
const classic = {
  type: "shopify", design: "STANDARD", title: "Classic Piñatagrams",
  thumb: "https://cdn.shopify.com/s/files/1/1116/8788/files/CLASSIC_STANDARD.png?v=1751310452",
  art: "https://cdn.shopify.com/s/files/1/1116/8788/files/STANDARD_front.png?v=1728860086",
};
// a weekday at least a week out
const day = (() => {
  const d = new Date(Date.now() + 8 * 86_400_000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const line = (over = {}) => ({
  id: "l1", styleId: "googly", styleName: "Googly", boxImageUrl: null, logoZone: null,
  graphic: classic, message: "Happy birthday!\nFrom: Alex", filling: "Candy", addons: [],
  deliveryDate: day, carrier: "fedex", address: addr, qty: 1, ...over,
});
const CARTS = {
  "one piñata, FedEx": { lines: [line()] },
  "one piñata, USPS": { lines: [line({ carrier: "usps" })] },
  "one piñata with a code and an email": { lines: [line()], discountCodes: ["SAVE10"], email: "buyer@example.com" },
  "one piñata with an add-on": { lines: [line({ addons: ["double-candy"] })] },
  "two piñatas, one address": { lines: [line(), line({ id: "l2", styleId: "standard", styleName: "Standard" })] },
  "two of the same piñata": { lines: [line({ qty: 2 })] },
  "a PO box by FedEx": { lines: [line({ address: { ...addr, address1: "PO Box 123" } })] },
};

const scrub = (v) => JSON.parse(JSON.stringify(v).replace(/"[a-f0-9]{32}"/g, '"<nonce>"').replace(/DraftOrder\/\d+/g, "DraftOrder/<n>").replace(/invoices\/\d+/g, "invoices/<n>"));

async function run(base, body) {
  await fetch(`${CONTROL}/reset`, { method: "POST" });
  const res = await fetch(`${base}/api/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  const calls = await (await fetch(`${CONTROL}/calls`)).json();
  const drafts = calls.filter((c) => c.service === "shopify" && String(c.body?.query ?? "").includes("draftOrderCreate")).map((c) => c.body.variables);
  return scrub({ status: res.status, json, drafts, cookies: res.headers.getSetCookie() });
}

let bad = 0;
for (const [name, body] of Object.entries(CARTS)) {
  const a = await run(MAIN, body);
  const b = await run(BRANCH, body);
  const same = JSON.stringify(a) === JSON.stringify(b);
  if (!same) bad++;
  console.log(`${same ? "same" : "DIFFERENT"}  ${name}  (HTTP ${a.status}/${b.status}, ${a.drafts.length} draft${a.drafts.length === 1 ? "" : "s"})`);
  if (!same) {
    // the first place they part
    const sa = JSON.stringify(a);
    const sb = JSON.stringify(b);
    let i = 0;
    while (i < sa.length && sa[i] === sb[i]) i++;
    console.log("  main:  …" + sa.slice(Math.max(0, i - 120), i + 200));
    console.log("  branch:…" + sb.slice(Math.max(0, i - 120), i + 200));
  }
}
console.log(bad ? `${bad} cart(s) differ` : "every cart: Shopify received exactly the same draft from main and from the branch");
process.exitCode = bad ? 1 : 0;
