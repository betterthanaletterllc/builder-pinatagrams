import type { PaperIntakeBody } from "./paper";
import type { PaperUnit } from "./types";

/**
 * Paper Next's rules for a paid cart, as code — every rule of
 * docs/overnight/intake-orders.md ("POST /api/intake/orders"), in the order
 * that document lists them.
 *
 * Why the builder carries a copy of the other side's rules: Paper refuses a
 * whole cart on the first thing it won't take, and by then the buyer has
 * paid. So the SAME check runs here before any money moves (lib/multi/
 * checkout), and a cart Paper would refuse is never charged. The test suite
 * runs every request the builder builds through it too, and the stand-in
 * Paper used in tests is this function — one statement of the contract.
 *
 * What it cannot know by itself: whether a body style is one Paper knows
 * and whether a FedEx piñata needs a phone (both come from Paper's catalog,
 * passed in as `opts`), whether a reference is already taken there (Paper's
 * dry run answers that), whether the bytes of a design file match their
 * fingerprint, and whether the shipping title is in Paper's own table (the
 * document gives how titles start; that much is checked).
 */

/** What Paper's catalog says, when it could be read. */
export type ContractOpts = {
  /** false: Paper puts a number of its own on a FedEx label with none. Default true. */
  fedexNeedsPhone?: boolean;
  /** The bodies Paper knows; leave out to skip that rule. */
  bodies?: string[];
};

export type ContractProblem = { field: string; error: string; status: 400 | 422 };

export const BUILDER_ART_HOST = "yrfds6n4iwscziqm.public.blob.vercel-storage.com";
/** "1 byte to 12 MB". Taken as 12,000,000 bytes — the smaller reading — so
 *  nothing the builder lets through can be over Paper's limit. */
export const PAPER_ART_MAX_BYTES = 12_000_000;
/** "This store's own files on Shopify's CDN" — any other store's are refused. */
export const STORE_CDN_PATH = "/s/files/1/1116/8788/";

const TOP = ["channel", "reference", "placedAt", "buyer", "payment", "discount", "units"];
const BUYER = ["name", "email", "phone", "marketingOptIn"];
const PAYMENT = ["provider", "paymentIntentId", "paidCents", "currency"];
const DISCOUNT = ["code", "cents"];
const UNIT = [
  "unitRef", "sku", "bodyStyle", "fillings", "addOns", "art", "message", "recipient", "requestedDate", "carrier",
  "shippingTitle", "priceCents", "shippingCents", "taxCents", "discountCents",
];
const ART = ["frontUrl", "hash", "insideUrl", "insideHash"];
const RECIPIENT = ["name", "company", "address1", "address2", "city", "state", "zip", "country", "phone"];

const STATES = new Set(
  ("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR " +
    "PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP AA AE AP").split(" "),
);
const MILITARY_STATES = new Set(["AA", "AE", "AP"]);
const MILITARY_CITY = /^(APO|FPO|DPO)$/i;
/** ZIPs the post office gives to military mail: 090–098 (AE), 340 (AA), 962–966 (AP). */
const MILITARY_ZIP = /^(09[0-8]|340|96[2-6])/;
const PO_BOX = /\b(p\s*\.?\s*o\s*\.?\s*(box|b\b)|post\s*office\s*box|^\s*box\s+\d)/i;
/** How a title Paper's shipping options table knows starts. */
const TITLE_STARTS = /^(USPS|FedEx|Guaranteed|Priority|Within 3 Business Days|Standard Shipping)/i;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, min: number, max: number) => typeof v === "string" && v.trim().length >= min && v.trim().length <= max;
const cents = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
const digits = (s: string) => s.replace(/\D/g, "").length;
/** "digits, + ( ) . - and spaces, optionally followed by an extension x12,
 *  ext 12 or ext. 12 (1–6 digits)". */
const PHONE_CHARS = /^([0-9+().\- ]+?)\s*(?:(?:x|ext\.?)\s*\d{1,6})?$/i;
const phoneShape = (v: unknown, minDigits: number) => {
  if (typeof v !== "string" || v.length > 32) return false;
  const m = PHONE_CHARS.exec(v.trim());
  return !!m && digits(m[1]) >= minDigits;
};
/** "No text field may hold a C0 control character … except that message
 *  may hold line breaks and tabs." Returns the path of the first offender. */
function controlChar(v: unknown, path: string): string | null {
  if (typeof v === "string") {
    const allowed = /\.message$/.test(path) ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/ : /[\u0000-\u001F]/;
    return allowed.test(v) ? path : null;
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = controlChar(v[i], `${path}[${i}]`);
      if (p) return p;
    }
  } else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      const p = controlChar(x, path ? `${path}.${k}` : k);
      if (p) return p;
    }
  }
  return null;
}
const lettersDigits = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
/**
 * Does the SKU name the body `bodyStyle` names? ("SKU and body style"): read
 * the way a Shopify line is read — after the last hyphen, before any "+"
 * (REG and GRAD mean STANDARD) — or the SKU ENDS in it, from its start or
 * right after a hyphen. Compared on letters and digits only.
 */
export function skuNamesBody(sku: string, bodyStyle: string): boolean {
  const want = lettersDigits(bodyStyle);
  if (!want) return false;
  const base = sku.trim().split("+")[0];
  const last = lettersDigits(base.slice(base.lastIndexOf("-") + 1));
  if ((last === "REG" || last === "GRAD" ? "STANDARD" : last) === want) return true;
  for (let i = 0; i < base.length; i++) {
    if ((i === 0 || base[i - 1] === "-") && lettersDigits(base.slice(i)) === want) return true;
  }
  return false;
}

/** Would a FedEx label be refused for this address? (PO box or military.) */
export function fedexCannotDeliver(r: { address1: string; address2?: string; city: string; state: string; zip: string }):
  | "po_box"
  | "military"
  | null {
  // Military first, then a PO box — the order Paper checks them in, so the
  // reason the builder gives is the one Paper would give.
  if (MILITARY_STATES.has(r.state) || MILITARY_CITY.test(r.city.trim()) || MILITARY_ZIP.test(r.zip)) return "military";
  if (PO_BOX.test(r.address1) || PO_BOX.test(r.address2 ?? "")) return "po_box";
  return null;
}

/** Is this address one Paper will copy a design file from? */
export function artUrlProblem(url: unknown): string | null {
  if (typeof url !== "string") return "missing";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not an address";
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return "must be https, with no port or sign-in";
  if (u.hostname === BUILDER_ART_HOST) {
    return /^\/(builder-art|library)\/.+\.(png|jpe?g|webp)$/i.test(u.pathname)
      ? null
      : "must be under /builder-art/ or /library/ and end .png, .jpg, .jpeg or .webp";
  }
  if (u.hostname === "cdn.shopify.com") {
    // (the tests' stand-in store has its own folder: MULTI_ART_CDN_PREFIX)
    const own = /^https:\/\/cdn\.shopify\.com(\/s\/files\/[\w/]+\/)$/.exec((process.env.MULTI_ART_CDN_PREFIX ?? "").trim())?.[1];
    const folder = own ?? STORE_CDN_PATH;
    return u.pathname.startsWith(folder) ? null : `must be under ${folder} (this store's own files)`;
  }
  return "must be in the builder's art store or the store's own files";
}

function unknownKey(o: Record<string, unknown>, allowed: string[], at: string): ContractProblem | null {
  const k = Object.keys(o).find((x) => !allowed.includes(x));
  return k ? { status: 400, field: at, error: "unknown field" } : null;
}

/** One piñata, against the "Each entry of units" table. `at` = "units[3]". */
export function unitProblem(u: unknown, at: string, today?: string, opts: ContractOpts = {}): ContractProblem | null {
  const bad = (field: string, error = "missing or not allowed", status: 400 | 422 = 422): ContractProblem => ({
    status,
    field: `${at}.${field}`,
    error,
  });
  if (!isObj(u)) return { status: 400, field: at, error: "not an object" };
  const extra =
    unknownKey(u, UNIT, at) ??
    (isObj(u.art) ? unknownKey(u.art, ART, `${at}.art`) : null) ??
    (isObj(u.recipient) ? unknownKey(u.recipient, RECIPIENT, `${at}.recipient`) : null);
  if (extra) return extra;
  const ctl = controlChar(u, at);
  if (ctl) return { status: 422, field: ctl, error: "holds a control character" };

  if (typeof u.unitRef !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(u.unitRef)) return bad("unitRef");
  // letters, digits, + _ . - and single spaces between words (the store's
  // own "CUSTOM-PINK UNICORN")
  if (
    typeof u.sku !== "string" ||
    u.sku.trim().length > 64 ||
    !/^[A-Za-z0-9][A-Za-z0-9+_.-]*(?: [A-Za-z0-9+_.-]+)*$/.test(u.sku.trim())
  ) {
    return bad("sku");
  }
  if (!text(u.bodyStyle, 1, 40)) return bad("bodyStyle");
  // "SKU and body style", rule 1: the SKU must name the body bodyStyle names.
  // The builder sends the SKU's own body (lib/multi/checkout paperSkuFor), so
  // this holds by construction; it is still checked, and refused here first.
  if (!skuNamesBody(u.sku, String(u.bodyStyle))) return bad("bodyStyle", "does not name the same body as the SKU");
  if (opts.bodies && !opts.bodies.some((b) => lettersDigits(b) === lettersDigits(String(u.bodyStyle)))) {
    return bad("sku", "a body Paper does not know");
  }
  for (const k of ["fillings", "addOns"] as const) {
    const list = u[k];
    if (!Array.isArray(list)) return bad(k, "must be a list", 400);
    if (list.length > 20 || !list.every((x) => text(x, 1, 80))) return bad(k);
  }
  if (!isObj(u.art)) return bad("art", "missing", 400);
  const front = artUrlProblem(u.art.frontUrl);
  if (front) return bad("art.frontUrl", front);
  if (typeof u.art.hash !== "string" || !/^[a-f0-9]{64}$/i.test(u.art.hash)) return bad("art.hash");
  if (u.art.insideUrl !== undefined) {
    const inside = artUrlProblem(u.art.insideUrl);
    if (inside) return bad("art.insideUrl", inside);
  }
  if (u.art.insideHash !== undefined) {
    if (u.art.insideUrl === undefined) return bad("art.insideHash", "only with insideUrl");
    if (typeof u.art.insideHash !== "string" || !/^[a-f0-9]{64}$/i.test(u.art.insideHash)) return bad("art.insideHash");
  }
  if (u.message !== undefined && u.message !== null && (typeof u.message !== "string" || u.message.length > 5000)) {
    return bad("message");
  }

  const r = u.recipient;
  if (!isObj(r)) return bad("recipient", "missing", 400);
  if (!text(r.name, 1, 80)) return bad("recipient.name");
  if (r.company !== undefined && !text(r.company, 0, 80)) return bad("recipient.company");
  if (!text(r.address1, 1, 100)) return bad("recipient.address1");
  if (r.address2 !== undefined && !text(r.address2, 0, 100)) return bad("recipient.address2");
  if (!text(r.city, 1, 60)) return bad("recipient.city");
  if (typeof r.state !== "string" || !STATES.has(r.state)) return bad("recipient.state");
  if (typeof r.zip !== "string" || !/^\d{5}(-\d{4})?$/.test(r.zip)) return bad("recipient.zip");
  if (r.country !== "US") return bad("recipient.country");
  if (r.phone !== undefined && !phoneShape(r.phone, 10)) return bad("recipient.phone");

  if (typeof u.requestedDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(u.requestedDate)) return bad("requestedDate");
  const day = new Date(`${u.requestedDate}T12:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== u.requestedDate) {
    return bad("requestedDate", "not a real day");
  }
  if (today) {
    if (u.requestedDate < today) return bad("requestedDate", "in the past");
    if ((day.getTime() - Date.parse(`${today}T12:00:00Z`)) / 86_400_000 > 400) return bad("requestedDate", "too far ahead");
  }
  if (u.carrier !== "usps" && u.carrier !== "fedex") return bad("carrier");
  if (!text(u.shippingTitle, 1, 120) || !TITLE_STARTS.test(String(u.shippingTitle).trim())) return bad("shippingTitle");
  for (const k of ["priceCents", "shippingCents", "taxCents", "discountCents"] as const) {
    if (!cents(u[k], 10_000_000)) return bad(k);
  }

  // "Also refused, because Paper could not put a label on it"
  if (u.carrier === "fedex") {
    const no = fedexCannotDeliver(r as { address1: string; address2?: string; city: string; state: string; zip: string });
    if (no === "po_box") return bad("recipient.address1", "FedEx cannot deliver to a PO box");
    if (no === "military") return bad("recipient.state", "FedEx cannot deliver to a military address");
    if (opts.fedexNeedsPhone !== false && r.phone === undefined) {
      return bad("recipient.phone", "FedEx needs a phone number, and Paper has no number of its own for the label");
    }
  }
  if (u.carrier === "usps" && /CHONKY/i.test(String(u.sku))) return bad("carrier", "a Chonky cannot go by USPS");
  return null;
}

/**
 * The whole request. `today` is today's date in Central time (YYYY-MM-DD),
 * for the date rules; leave it out to skip them. `nowMs` likewise for
 * placedAt. Returns the FIRST problem, as Paper does, or null.
 */
export function intakeProblem(
  body: unknown,
  opts: { key?: string; today?: string; nowMs?: number } & ContractOpts = {},
): ContractProblem | null {
  const bad = (field: string, error = "missing or not allowed", status: 400 | 422 = 422): ContractProblem => ({
    status,
    field,
    error,
  });
  if (opts.key !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(opts.key)) {
    return bad("Idempotency-Key", "missing or malformed", 400);
  }
  if (!isObj(body)) return bad("(body)", "not JSON", 400);
  const extra =
    unknownKey(body, TOP, "(body)") ??
    (isObj(body.buyer) ? unknownKey(body.buyer, BUYER, "buyer") : null) ??
    (isObj(body.payment) ? unknownKey(body.payment, PAYMENT, "payment") : null) ??
    (isObj(body.discount) ? unknownKey(body.discount, DISCOUNT, "discount") : null);
  if (extra) return extra;

  for (const k of ["channel", "reference", "placedAt", "buyer", "payment", "discount"] as const) {
    const ctl = controlChar(body[k], k);
    if (ctl) return bad(ctl, "holds a control character");
  }
  if (body.channel !== "builder-multi") return bad("channel");
  const ref = body.reference;
  if (typeof ref !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{1,22}[A-Za-z0-9])$/.test(ref)) return bad("reference");
  if (/^[BS]-/i.test(ref)) return bad("reference", "starts like one of Paper's own number series");
  if (/^\d{4,}$/.test(ref)) return bad("reference", "shaped like a Shopify order number");
  if (typeof body.placedAt !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(body.placedAt) || !Number.isFinite(Date.parse(body.placedAt))) {
    return bad("placedAt");
  }
  if (opts.nowMs !== undefined && Date.parse(body.placedAt) > opts.nowMs + 10 * 60_000) return bad("placedAt", "in the future");
  if (!isObj(body.buyer)) return bad("buyer", "missing", 400);
  if (!text(body.buyer.name, 1, 120)) return bad("buyer.name");
  if (typeof body.buyer.email !== "string" || body.buyer.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.buyer.email)) {
    return bad("buyer.email");
  }
  if (body.buyer.phone !== undefined && !phoneShape(body.buyer.phone, 0)) return bad("buyer.phone");
  // optional (round 2): true, false or null
  const optIn = (body.buyer as Record<string, unknown>).marketingOptIn;
  if (optIn !== undefined && optIn !== null && typeof optIn !== "boolean") return bad("buyer.marketingOptIn", "must be true, false or null", 400);
  if (!isObj(body.payment)) return bad("payment", "missing", 400);
  if (body.payment.provider !== "stripe") return bad("payment.provider");
  if (typeof body.payment.paymentIntentId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(body.payment.paymentIntentId)) {
    return bad("payment.paymentIntentId");
  }
  if (!cents(body.payment.paidCents, 100_000_000)) return bad("payment.paidCents");
  if (body.payment.currency !== "usd") return bad("payment.currency");
  if (!("discount" in body)) return bad("discount", "missing (send null when there is none)", 400);
  if (body.discount !== null) {
    if (!isObj(body.discount)) return bad("discount", "must be an object or null", 400);
    if (!text(body.discount.code, 1, 80)) return bad("discount.code");
    if (!cents(body.discount.cents, Number.MAX_SAFE_INTEGER)) return bad("discount.cents");
  }
  if (!Array.isArray(body.units) || body.units.length < 1 || body.units.length > 200) return bad("units");
  const seen = new Set<string>();
  for (let i = 0; i < body.units.length; i++) {
    const p = unitProblem(body.units[i], `units[${i}]`, opts.today, opts);
    if (p) return p;
    const unitRef = (body.units[i] as PaperUnit).unitRef;
    if (seen.has(unitRef)) return bad(`units[${i}].unitRef`, "used twice in this cart");
    seen.add(unitRef);
  }
  return null;
}

/** For callers that hold a typed body. */
export const checkIntakeBody = (body: PaperIntakeBody, opts?: Parameters<typeof intakeProblem>[1]) =>
  intakeProblem(body, opts);
