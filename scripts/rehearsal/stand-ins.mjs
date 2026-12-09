// Stand-ins for every outside service the builder talks to, for rehearsing
// the REPORT §13 runbook on one machine. NEVER point a real deployment at
// these, and never run them with real keys: they accept any key.
//
//   hub      http://127.0.0.1:4101   (NEXT_PUBLIC_HUB_URL)
//   Paper    http://127.0.0.1:4102   (PAPER_INTAKE_URL)
//   control  http://127.0.0.1:4100   GET /calls, POST /reset, POST /paper/notice
//   HTTPS    :443 for api.stripe.com, api.resend.com, rehearsal.myshopify.com,
//            cdn.shopify.com — only reachable once those names point at
//            127.0.0.1 (scripts/rehearsal/run.sh does that, in a container).
//
// Made-up data only. Everything received is kept in memory (GET /calls).

import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const BUILDER = process.env.REHEARSAL_BUILDER ?? "http://127.0.0.1:3000";
const STRIPE_WHSEC = process.env.STRIPE_WEBHOOK_SECRET ?? "";
const PAPER_SECRET = process.env.PAPER_INTAKE_SECRET ?? "";
const PAPER_NOTIFY = process.env.PAPER_NOTIFY_SECRET ?? "";
const CERT_DIR = process.env.REHEARSAL_CERTS;

const calls = [];
const record = (service, req, body) => calls.push({ service, method: req.method, path: req.url, host: req.headers.host, body, at: new Date().toISOString() });

const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
  });
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
// 1×1 transparent PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/* --- form decoding: a[b][0][c]=v → nested objects ------------------------- */
function formDecode(s) {
  const out = {};
  for (const pair of s.split("&").filter(Boolean)) {
    const [k, v = ""] = pair.split("=");
    const key = decodeURIComponent(k.replace(/\+/g, " "));
    const val = decodeURIComponent(v.replace(/\+/g, " "));
    const path = key.replace(/\]/g, "").split("[");
    let o = out;
    path.forEach((p, i) => {
      if (i === path.length - 1) o[p] = val;
      else o = o[p] ??= /^\d+$/.test(path[i + 1]) ? [] : {};
    });
  }
  return out;
}

/* --- the hub --------------------------------------------------------------- */
const HUB_BASE = "http://127.0.0.1:4101";
const style = (id, name, sku, inStock = true) => ({
  id, name, sku,
  imageUrl: `${HUB_BASE}/img/${id}.png`,
  boxImageUrl: `${HUB_BASE}/img/box-${id}.png`,
  logoZone: { x: 0.2, y: 0.6, w: 0.6, h: 0.3 },
  inStock,
});
const catalog = () => ({
  bodyStyles: [style("googly", "Googly", "CUSTOM-GOOGLY"), style("standard", "Standard", "CUSTOM-STANDARD"), style("chonky", "Chonky", "CUSTOM-CHONKY")],
  addons: [{ id: "double-candy", label: "Double Candy", priceCents: 499, sku: "DOUBLE-FILLING" }],
  fillings: [{ id: "candy", label: "Candy", blurb: "", priceCents: 0, imageUrl: null, addons: "all" }],
  pricing: { graphicLibraryUpchargeCents: 200, graphicCustomUpchargeCents: 500, uspsShipPerUnitCents: 650 },
  hubGraphics: [],
  variant: { name: "default", pricing: "flat", carriers: ["fedex", "usps"], resolvedVia: "host" },
  asOf: "2026-12-09T00:00:00.000Z",
});
const PRICE = { productId: "pinata", qty: 1, unitPriceCents: 3499, shipPerUnitCents: 1000, unitDeliveredCents: 4499, orderTotalCents: 4499, moq: 1, meetsMoq: true, needsQuote: false, notes: [], asOf: "2026-12-09T00:00:00.000Z" };
const DISCOUNTS = {
  SAVE10: {
    code: "SAVE10", kind: "order", type: "percent", value: 10, minSubtotalCents: 0,
    usageLimit: null, timesUsed: 0, oncePerCustomer: false, startsAt: null, endsAt: null, customerEligibility: "all", appliesTo: "all",
  },
};
async function hub(req, res) {
  const u = new URL(req.url, HUB_BASE);
  record("hub", req, null);
  if (u.pathname.startsWith("/img/")) return send(res, 200, PNG, { "Content-Type": "image/png" });
  if (u.pathname === "/api/public/catalog") return send(res, 200, catalog());
  if (u.pathname === "/api/public/price") return send(res, 200, PRICE);
  if (u.pathname === "/api/public/discount") {
    // the builder POSTs {code, email} (the hub's f7c7375); GET ?code= still works
    const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
    const code = String(body.code ?? u.searchParams.get("code") ?? "").toUpperCase();
    return send(res, 200, { discount: DISCOUNTS[code] ?? null });
  }
  if (u.pathname === "/api/public/reviews") return send(res, 200, { reviews: [], total: 0, average: null });
  send(res, 404, { error: "not found" });
}

/* --- Paper ------------------------------------------------------------------ */
const paperOrders = new Map(); // reference → { body, units: [{ unitRef, status, ... }] }
let paperNo = 5000;
async function paper(req, res) {
  const raw = await readBody(req);
  const u = new URL(req.url, "http://paper");
  record("paper", req, raw ? JSON.parse(raw) : null);
  if (req.headers.authorization !== `Bearer ${PAPER_SECRET}`) return send(res, 401, { error: "bad token" });
  if (req.method === "GET" && u.pathname === "/api/intake/catalog") {
    return send(res, 200, { bodies: ["GOOGLY", "STANDARD", "CHONKY"], fedexNeedsRecipientPhone: false, fedexPhoneWithoutRecipientPhone: "settings", fedexPoBoxBecomesPriority: true, cacheSeconds: 300 });
  }
  if (req.method === "POST" && u.pathname === "/api/intake/orders") {
    const body = JSON.parse(raw);
    if (u.searchParams.get("dryRun") === "1") {
      if (paperOrders.has(body.reference)) return send(res, 409, { error: "reference already used", field: "reference" });
      return send(res, 200, { ok: true });
    }
    const seen = paperOrders.get(body.reference);
    if (seen) return send(res, 200, seen.answer);
    const orderId = String(++paperNo);
    const units = body.units.map((x, i) => ({ unitRef: x.unitRef, status: "scheduled", shipDay: x.requestedDate, carrier: x.carrier, paperUnitId: `${orderId}-${i + 1}` }));
    const answer = { orderId, units: units.map((x) => ({ unitRef: x.unitRef, paperUnitId: x.paperUnitId, shipDay: x.shipDay })) };
    paperOrders.set(body.reference, { body, units, answer });
    return send(res, 201, answer);
  }
  const m = /^\/api\/intake\/orders\/([^/]+)(?:\/units\/([^/]+)\/cancel)?$/.exec(u.pathname);
  if (m) {
    const o = paperOrders.get(decodeURIComponent(m[1]));
    if (!o) return send(res, 404, { error: "no such order" });
    if (m[2]) {
      const unit = o.units.find((x) => x.unitRef === decodeURIComponent(m[2]));
      if (!unit) return send(res, 404, { error: "no such unit" });
      if (unit.status === "shipped") return send(res, 409, { error: "already shipped" });
      unit.status = "cancelled";
      return send(res, 200, { ok: true });
    }
    return send(res, 200, { units: o.units });
  }
  send(res, 404, { error: "not found" });
}

/** Paper → builder: a signed notice (shipped, refund or charge request). */
async function paperNotice(n) {
  if (n.event === "unit.shipped") {
    for (const o of paperOrders.values()) {
      const unit = o.units.find((x) => x.unitRef === n.unitRef);
      if (unit) Object.assign(unit, { status: "shipped", trackingNumber: n.trackingNumber, trackingUrl: n.trackingUrl, carrier: n.carrier });
    }
  }
  const raw = JSON.stringify(n);
  const sig = `sha256=${createHmac("sha256", PAPER_NOTIFY).update(raw).digest("hex")}`;
  const r = await fetch(`${BUILDER}/api/webhooks/paper`, { method: "POST", headers: { "Content-Type": "application/json", "X-Paper-Signature": sig }, body: raw });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/* --- Stripe ------------------------------------------------------------------ */
const sessions = new Map();
const intents = new Map();
const refunds = [];
const idem = new Map();
let sn = 0;
const id = (p) => `${p}_rh${++sn}${randomBytes(3).toString("hex")}`;
const RATES = { TX: 0.0825, OK: 0.045 };
/** POST /stripe/decline?on=1 on the control port: off-session charges are declined. */
let declineNext = false;

async function stripeWebhook(type, object) {
  const payload = JSON.stringify({ id: id("evt"), type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", STRIPE_WHSEC).update(`${t}.${payload}`).digest("hex");
  const r = await fetch(`${BUILDER}/api/webhooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${sig}` }, body: payload });
  calls.push({ service: "stripe-webhook-sent", method: type, path: object.id, body: { status: r.status }, at: new Date().toISOString() });
  return r.status;
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

async function stripe(req, res) {
  const raw = await readBody(req);
  const u = new URL(req.url, "https://api.stripe.com");
  const p = req.method === "POST" ? formDecode(raw) : Object.fromEntries(u.searchParams);
  record("stripe", req, p);
  const key = req.headers["idempotency-key"];
  if (key && idem.has(`${u.pathname}:${key}`)) return send(res, 200, idem.get(`${u.pathname}:${key}`));
  const ok = (obj) => {
    if (key) idem.set(`${u.pathname}:${key}`, obj);
    return send(res, 200, obj);
  };
  // the hosted payment page (stands in for checkout.stripe.com)
  const pay = /^\/__pay\/([\w]+)$/.exec(u.pathname);
  if (pay) {
    const s = sessions.get(pay[1]);
    if (!s) return send(res, 404, "no such page", { "Content-Type": "text/plain" });
    if (req.method === "GET") {
      const items = (s.params.line_items ?? []).map((li) => `<li>${esc(li.price_data.product_data.name)}: $${(Number(li.price_data.unit_amount) / 100).toFixed(2)}</li>`).join("");
      const ct = s.params.custom_text ?? {};
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><html><head><title>Stripe stand-in</title></head><body>
<a id="back" href="${esc(s.params.cancel_url)}">← Back</a>
<h1>Pay $${(s.amount_total / 100).toFixed(2)}</h1><ul>${items}</ul>
${s.params.customer_email ? `<p id="email">${esc(s.params.customer_email)}</p>` : `<label>Email <input id="email-input" name="email"></label>`}
${ct.submit ? `<p id="submit-text">${esc(ct.submit.message)}</p>` : ""}
<form method="post"><input type="hidden" name="email" id="email-hidden"><button id="pay" type="submit">Pay</button></form>
${ct.after_submit ? `<p id="after-submit-text">${esc(ct.after_submit.message)}</p>` : ""}
<script>document.querySelector("form").addEventListener("submit",()=>{const i=document.getElementById("email-input");if(i)document.getElementById("email-hidden").value=i.value;});</script>
</body></html>`);
    }
    if (s.status !== "open") return send(res, 409, "page closed", { "Content-Type": "text/plain" });
    const form = formDecode(raw);
    const pi = id("pi");
    const saved = s.params.payment_intent_data?.setup_future_usage === "off_session";
    intents.set(pi, { id: pi, status: "succeeded", amount: s.amount_total, customer: saved ? id("cus") : null, payment_method: id("pm"), setup_future_usage: saved ? "off_session" : null });
    Object.assign(s, {
      status: "complete", payment_status: "paid", payment_intent: pi, url: null,
      customer_details: { email: s.params.customer_email ?? form.email ?? null, name: "Rehearsal Buyer" },
    });
    await stripeWebhook("checkout.session.completed", s);
    res.writeHead(303, { Location: s.params.success_url });
    return res.end();
  }
  if (u.pathname === "/v1/tax/calculations") {
    const rate = RATES[p.customer_details?.address?.state] ?? 0;
    const lines = (p.line_items ?? []).map((l) => ({ amount: Number(l.amount), amount_tax: Math.round(Number(l.amount) * rate), reference: l.reference, tax_breakdown: [{ amount: Math.round(Number(l.amount) * rate), taxability_reason: rate ? "standard_rated" : "not_collecting", jurisdiction: rate ? { display_name: p.customer_details.address.state, level: "state", state: p.customer_details.address.state } : null, tax_rate_details: rate ? { display_name: "Sales Tax", percentage_decimal: String(rate * 100) } : null }] }));
    const ship = Number(p.shipping_cost?.amount ?? 0);
    const shipTax = Math.round(ship * rate);
    const tax = lines.reduce((s, l) => s + l.amount_tax, 0) + shipTax;
    return ok({ id: id("taxcalc"), amount_total: lines.reduce((s, l) => s + l.amount, 0) + ship + tax, tax_amount_exclusive: tax, tax_amount_inclusive: 0, tax_breakdown: [{ amount: tax, taxability_reason: rate ? "standard_rated" : "not_collecting" }], line_items: { data: lines }, shipping_cost: { amount: ship, amount_tax: shipTax, tax_breakdown: [{ amount: shipTax, taxability_reason: rate ? "standard_rated" : "not_collecting" }] } });
  }
  if (u.pathname === "/v1/checkout/sessions" && req.method === "POST") {
    const sid = id("cs_test");
    const total = (p.line_items ?? []).reduce((s, l) => s + Number(l.price_data.unit_amount) * Number(l.quantity ?? 1), 0);
    const s = { id: sid, object: "checkout.session", url: `https://api.stripe.com/__pay/${sid}`, status: "open", payment_status: "unpaid", payment_intent: null, amount_total: total, currency: "usd", client_reference_id: p.client_reference_id ?? null, livemode: false, expires_at: Number(p.expires_at), customer_details: null, metadata: p.metadata ?? {}, params: p };
    sessions.set(sid, s);
    return ok(s);
  }
  const sm = /^\/v1\/checkout\/sessions\/([\w]+)(\/expire)?$/.exec(u.pathname);
  if (sm) {
    const s = sessions.get(sm[1]);
    if (!s) return send(res, 404, { error: { message: "No such session", code: "resource_missing", type: "invalid_request_error" } });
    if (sm[2]) {
      if (s.status !== "open") return send(res, 400, { error: { message: "Only open sessions can be expired", type: "invalid_request_error" } });
      Object.assign(s, { status: "expired", url: null });
    }
    return send(res, 200, s);
  }
  if (u.pathname === "/v1/tax/transactions/create_from_calculation") return ok({ id: id("tax_txn"), reference: p.reference });
  if (u.pathname === "/v1/tax/transactions/create_reversal") return ok({ id: id("tax_rev"), reference: p.reference });
  if (u.pathname === "/v1/refunds" && req.method === "POST") {
    const r = { id: id("re"), status: "succeeded", amount: Number(p.amount), metadata: p.metadata ?? {}, payment_intent: p.payment_intent };
    refunds.push(r);
    return ok(r);
  }
  if (u.pathname === "/v1/refunds") return send(res, 200, { data: refunds.filter((r) => r.payment_intent === p.payment_intent) });
  if (u.pathname === "/v1/payment_intents" && req.method === "POST") {
    if (declineNext) {
      const e = { error: { message: "Your card was declined.", code: "card_declined", decline_code: "insufficient_funds", type: "card_error", payment_intent: { id: id("pi") } } };
      if (key) idem.set(`${u.pathname}:${key}`, e);
      return send(res, 402, e);
    }
    const pi = { id: id("pi"), status: "succeeded", amount: Number(p.amount), customer: p.customer, payment_method: p.payment_method, setup_future_usage: null };
    intents.set(pi.id, pi);
    return ok(pi);
  }
  const pim = /^\/v1\/payment_intents\/([\w]+)$/.exec(u.pathname);
  if (pim) return intents.has(pim[1]) ? send(res, 200, intents.get(pim[1])) : send(res, 404, { error: { message: "No such payment_intent", code: "resource_missing", type: "invalid_request_error" } });
  send(res, 404, { error: { message: `stand-in has no ${req.method} ${u.pathname}`, type: "invalid_request_error" } });
}

/* --- Resend, Shopify, the CDN ------------------------------------------------ */
const mails = [];
async function resend(req, res) {
  const raw = await readBody(req);
  const body = JSON.parse(raw || "{}");
  record("resend", req, { to: body.to, subject: body.subject, key: req.headers["idempotency-key"] });
  mails.push({ ...body, key: req.headers["idempotency-key"] });
  send(res, 200, { id: id("email") });
}
let draftNo = 9000;
async function shopify(req, res) {
  const raw = await readBody(req);
  const u = new URL(req.url, "https://shop");
  if (u.pathname === "/admin/oauth/access_token") {
    record("shopify", req, null);
    return send(res, 200, { access_token: "shpat_rehearsal", scope: "write_draft_orders,read_products,read_orders", expires_in: 86399 });
  }
  const body = JSON.parse(raw || "{}");
  record("shopify", req, body);
  const q = String(body.query ?? "");
  if (q.includes("product(id: $id)")) {
    return send(res, 200, { data: { product: { variants: { nodes: [
      { id: "gid://shopify/ProductVariant/1001", sku: "CUSTOM-GOOGLY" },
      { id: "gid://shopify/ProductVariant/1002", sku: "CUSTOM-STANDARD" },
      { id: "gid://shopify/ProductVariant/1003", sku: "CUSTOM-CHONKY" },
    ] } } } });
  }
  if (q.includes("productVariants(first: 5")) return send(res, 200, { data: { productVariants: { nodes: String(body.variables?.q).includes("DOUBLE-FILLING") ? [{ id: "gid://shopify/ProductVariant/2001", sku: "DOUBLE-FILLING" }] : [] } } });
  if (q.includes("draftOrderCreate")) {
    const n = ++draftNo;
    return send(res, 200, { data: { draftOrderCreate: { draftOrder: { id: `gid://shopify/DraftOrder/${n}`, invoiceUrl: `https://rehearsal.myshopify.com/invoices/${n}` }, userErrors: [] } } });
  }
  if (q.includes("draftOrder(id: $id)")) return send(res, 200, { data: { draftOrder: { status: "OPEN", order: null } } });
  if (q.includes("webhookSubscriptions")) return send(res, 200, { data: { webhookSubscriptions: { nodes: [] }, webhookSubscriptionCreate: { webhookSubscription: { id: "gid://shopify/WebhookSubscription/1" }, userErrors: [] } } });
  send(res, 200, { data: {} });
}

function tls(req, res) {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (host === "api.stripe.com") return stripe(req, res);
  if (host === "api.resend.com") return resend(req, res);
  if (host === "rehearsal.myshopify.com") return shopify(req, res);
  if (host === "cdn.shopify.com") {
    record("cdn", req, null);
    return send(res, 200, PNG, { "Content-Type": "image/png" });
  }
  send(res, 421, { error: `stand-in doesn't serve ${host}` });
}

/* --- control ------------------------------------------------------------------ */
async function control(req, res) {
  const u = new URL(req.url, "http://control");
  if (u.pathname === "/calls") return send(res, 200, calls);
  if (u.pathname === "/mails") return send(res, 200, mails);
  if (u.pathname === "/paper/orders") return send(res, 200, [...paperOrders.values()].map((o) => ({ body: o.body, units: o.units })));
  if (u.pathname === "/reset" && req.method === "POST") {
    calls.length = 0;
    mails.length = 0;
    return send(res, 200, { ok: true });
  }
  if (u.pathname === "/stripe/decline" && req.method === "POST") {
    declineNext = u.searchParams.get("on") === "1";
    return send(res, 200, { declineNext });
  }
  if (u.pathname === "/paper/notice" && req.method === "POST") return send(res, 200, await paperNotice(JSON.parse(await readBody(req))));
  send(res, 404, { error: "not found" });
}

const listen = (server, port, host = "127.0.0.1") => new Promise((r) => server.listen(port, host, r));
await listen(http.createServer(control), 4100);
await listen(http.createServer(hub), 4101);
await listen(http.createServer(paper), 4102);
if (CERT_DIR) {
  await listen(https.createServer({ key: readFileSync(`${CERT_DIR}/server.key`), cert: readFileSync(`${CERT_DIR}/server.crt`) }, tls), 443);
}
console.log(`stand-ins up: control :4100, hub :4101, Paper :4102${CERT_DIR ? ", HTTPS :443" : ""}`);
