import type { Carrier } from "../delivery";
import type { CartLine, DeliveryAddress, GraphicChoice } from "../flow";
import { EMPTY_ADDRESS, newLineId } from "../flow";
import type { LogoZone } from "../hub";
import { priorityNotice } from "./carrier-label";
import { fedexCannotDeliver } from "./paper-contract";
import { PHONE_MAX, phoneOk } from "./phone";
import type { GiftInput } from "./types";

export { PHONE_MAX };

/**
 * The several-recipient cart as the browser keeps it (localStorage, its own
 * key — the one-recipient cart in lib/flow is not touched or read here).
 * Each gift is one piñata for one person. Nothing here is a price: the
 * server prices the cart every time it is shown.
 */

export type MultiGift = {
  id: string;
  styleId: string;
  styleName: string;
  boxImageUrl: string | null;
  logoZone: LogoZone | null;
  graphic: GraphicChoice;
  message: string;
  filling: string;
  addons: string[];
  deliveryDate: string; // "" = not picked yet
  carrier: Carrier;
  guaranteed: boolean;
  address: DeliveryAddress;
  /** The address (addressKey) for which the buyer pressed "OK, ship by USPS
   *  Priority" — the switch is confirmed for that address only. */
  priorityOk?: string;
};

export type MultiCart = {
  v: 1;
  gifts: MultiGift[];
  email: string;
  /** No longer asked or sent (the owner's rule, 2026-12-08: FedEx labels
   *  carry the company number Paper holds). Kept so older saved carts load. */
  phone: string;
  /** Discount codes typed on the cart page (at most two are used). */
  codes: string[];
  /** "Send me Piñatagrams news and offers" — unticked unless the buyer ticks it. */
  marketingOptIn: boolean;
  /** The key sent with "Pay", and what the cart looked like when it was
   *  made: the same cart re-sends the same key (one payment page); a
   *  changed cart gets a new one. */
  clientKey: string | null;
  keyFor: string | null;
  /** The confirmation token of the last payment page opened, and which
   *  gifts were on it — once that page is paid, exactly those leave the
   *  cart (so they can't be bought twice, and nothing else is lost). */
  lastToken: string | null;
  lastIds: string[];
};

const KEY = "pinatagrams-builder-multi-v1";
/** The storage key, so a page can hear another tab's changes. */
export const MULTI_KEY = KEY;
export const MULTI_EVENT = "pinatagrams-multi";

export const EMPTY_MULTI: MultiCart = {
  v: 1,
  gifts: [],
  email: "",
  phone: "",
  codes: [],
  marketingOptIn: false,
  clientKey: null,
  keyFor: null,
  lastToken: null,
  lastIds: [],
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

function cleanGift(raw: unknown): MultiGift | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const g = o.graphic as { type?: unknown } | null;
  if (!str(o.id) || !str(o.styleId) || !g || typeof g !== "object") return null;
  if (g.type !== "shopify" && g.type !== "hub" && g.type !== "custom") return null;
  const a = (o.address && typeof o.address === "object" ? o.address : {}) as Record<string, unknown>;
  const z = o.logoZone as LogoZone | null;
  return {
    id: str(o.id),
    styleId: str(o.styleId),
    styleName: str(o.styleName) || str(o.styleId),
    boxImageUrl: str(o.boxImageUrl) || null,
    logoZone:
      z && [z.x, z.y, z.w, z.h].every((n) => typeof n === "number" && Number.isFinite(n)) ? z : null,
    graphic: o.graphic as GraphicChoice,
    message: str(o.message),
    filling: str(o.filling),
    addons: Array.isArray(o.addons) ? o.addons.filter((x): x is string => typeof x === "string") : [],
    deliveryDate: /^\d{4}-\d{2}-\d{2}$/.test(str(o.deliveryDate)) ? str(o.deliveryDate) : "",
    carrier: o.carrier === "usps" ? "usps" : "fedex",
    guaranteed: o.guaranteed === true,
    ...(str(o.priorityOk) ? { priorityOk: str(o.priorityOk) } : {}),
    address: {
      name: str(a.name),
      address1: str(a.address1),
      address2: str(a.address2),
      city: str(a.city),
      province: str(a.province),
      zip: str(a.zip),
      phone: str(a.phone),
    },
  };
}

/** Never throws; anything malformed is dropped. */
export function parseMultiCart(raw: string | null): MultiCart {
  if (!raw) return EMPTY_MULTI;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || o.v !== 1 || !Array.isArray(o.gifts)) return EMPTY_MULTI;
    const seen = new Set<string>();
    const gifts = o.gifts.flatMap((g): MultiGift[] => {
      const c = cleanGift(g);
      if (!c || seen.has(c.id)) return [];
      seen.add(c.id);
      return [c];
    });
    return {
      v: 1,
      gifts,
      email: str(o.email),
      phone: str(o.phone).trim().slice(0, PHONE_MAX),
      marketingOptIn: o.marketingOptIn === true,
      codes: Array.isArray(o.codes)
        ? o.codes.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, 2)
        : [],
      clientKey: str(o.clientKey) || null,
      keyFor: str(o.keyFor) || null,
      lastToken: str(o.lastToken) || null,
      lastIds: Array.isArray(o.lastIds) ? o.lastIds.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return EMPTY_MULTI;
  }
}

/* A spare copy of the last payment page's token, for this tab only: when
 * the cart couldn't be saved just after a payment page was opened, this is
 * what still tells the next page which piñatas were on it. */
const LAST_KEY = "pinatagrams-builder-multi-last";

function rememberLast(token: string, ids: string[]): void {
  try {
    window.sessionStorage.setItem(LAST_KEY, JSON.stringify({ token, ids }));
  } catch {
    // nothing more we can do
  }
}

function forgetLast(): void {
  try {
    window.sessionStorage.removeItem(LAST_KEY);
  } catch {
    // nothing to forget
  }
}

function recallLast(): { token: string; ids: string[] } | null {
  try {
    const o = JSON.parse(window.sessionStorage.getItem(LAST_KEY) ?? "null") as { token?: unknown; ids?: unknown } | null;
    if (!o || !str(o.token) || !Array.isArray(o.ids)) return null;
    return { token: str(o.token), ids: o.ids.filter((x): x is string => typeof x === "string") };
  } catch {
    return null;
  }
}

export function loadMultiCart(): MultiCart {
  if (typeof window === "undefined") return EMPTY_MULTI;
  let cart = EMPTY_MULTI;
  try {
    cart = parseMultiCart(window.localStorage.getItem(KEY));
  } catch {
    cart = EMPTY_MULTI;
  }
  if (cart.lastToken) return cart;
  const last = recallLast();
  return last ? { ...cart, lastToken: last.token, lastIds: last.ids } : cart;
}

/** true = saved. false = the browser refused (full or blocked): the caller
 *  says so instead of pretending. When it refuses a cart that names a
 *  payment page, that page is still remembered for this tab. */
export function saveMultiCart(cart: MultiCart): boolean {
  if (typeof window === "undefined") return false;
  try {
    // Nothing worth keeping (the email, phone and codes stay with an empty cart).
    if (
      cart.gifts.length === 0 &&
      !cart.lastToken &&
      !cart.email.trim() &&
      !cart.phone.trim() &&
      cart.codes.length === 0
    ) {
      window.localStorage.removeItem(KEY);
    }
    else window.localStorage.setItem(KEY, JSON.stringify(cart));
  } catch {
    if (cart.lastToken) rememberLast(cart.lastToken, cart.lastIds);
    else forgetLast();
    return false;
  }
  // Saved: the cart itself now says which payment page (if any) is current.
  forgetLast();
  try {
    window.dispatchEvent(new Event(MULTI_EVENT));
  } catch {
    // the save itself worked
  }
  return true;
}

export function newGiftId(): string {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** A one-recipient cart line → gifts (a line of 3 becomes 3 gifts). */
export function giftsFromLine(l: CartLine): MultiGift[] {
  return Array.from({ length: Math.max(1, Math.min(25, l.qty)) }, () => ({
    id: newGiftId(),
    styleId: l.styleId,
    styleName: l.styleName,
    boxImageUrl: l.boxImageUrl,
    logoZone: l.logoZone,
    graphic: l.graphic,
    message: l.message,
    filling: l.filling,
    addons: l.addons ?? [],
    deliveryDate: l.deliveryDate,
    carrier: l.carrier === "usps" ? "usps" : "fedex",
    guaranteed: l.guaranteed === true,
    address: { ...EMPTY_ADDRESS, ...l.address },
  }));
}

/** A gift → a one-recipient cart line of 1 (the other way round from
 *  giftsFromLine): an order for one person goes through the regular checkout. */
export function lineFromGift(g: MultiGift): CartLine {
  return {
    id: newLineId(),
    styleId: g.styleId,
    styleName: g.styleName,
    boxImageUrl: g.boxImageUrl,
    logoZone: g.logoZone,
    graphic: g.graphic,
    message: g.message,
    filling: g.filling,
    addons: [...g.addons],
    deliveryDate: g.deliveryDate,
    carrier: g.carrier,
    guaranteed: g.guaranteed,
    address: { ...EMPTY_ADDRESS, ...g.address },
    qty: 1,
  };
}

const TITLE = /^(mr|mrs|ms|mx|dr)\.?$/i;
const GREETING_WORD = /^(hi|hey|dear|hello)$/i;
/** A word that can be part of a name: letters, then letters ' . - */
const NAME_WORD = /^\p{L}[\p{L}'’.-]*$/u;
/** Short first lines that end in "," or "!" but aren't a name ("Happy
 *  birthday!", "Thank you!", "Hi there,"): never treated as a greeting. */
const NOT_A_NAME = new Set(
  (
    "hi hey dear hello there everyone all you happy merry birthday christmas anniversary congrats congratulations " +
    "thank thanks welcome surprise cheers hooray hurray yay woohoo wow enjoy love miss xoxo hugs best good get well " +
    "sorry oh go to for from of and the a my our it we i is"
  ).split(" "),
);

/** The first name to greet someone by: the first word of their name, without
 *  commas, skipping a title ("Dr. Jo Park" → "Jo"). "" when there's none. */
export function greetingName(name: string): string {
  const words = name.replace(/,/g, " ").trim().split(/\s+/).filter(Boolean);
  return words[words[0] && TITLE.test(words[0]) ? 1 : 0] ?? "";
}

const plain = (x: string) => x.trim().replace(/\s+/g, " ").toLowerCase();

/** Is this line a greeting? Then which greeting word ("Hi", "Dear" or none)
 *  and which mark ("," / "!" / none) come with the name. */
function readGreeting(line: string, fromName: string): { word: string; mark: string } | null {
  const t = line.trim().replace(/\s+/g, " ");
  if (!t) return null;
  // Just the old recipient's first or full name, with or without a comma.
  const from = plain(fromName);
  const bare = plain(t.replace(/,$/, ""));
  if (from && (bare === from || bare === plain(from.split(" ")[0]))) {
    return { word: "", mark: t.endsWith(",") ? "," : "" };
  }
  // "Sam," "Hi Sam," "Dear Grandma," "Sam!": 1 to 3 words ending in , or !
  const mark = t.slice(-1);
  if (mark !== "," && mark !== "!") return null;
  const words = t.slice(0, -1).trim().split(" ").filter(Boolean);
  if (words.length < 1 || words.length > 3) return null;
  const word = words.length > 1 && GREETING_WORD.test(words[0]) ? words[0] : "";
  const name = word ? words.slice(1) : words;
  const ok = name.every((w) => NAME_WORD.test(w) && !NOT_A_NAME.has(w.toLowerCase().replace(/[.'’]/g, "")));
  return ok ? { word, mark } : null;
}

/** A message written for one person, moved to another. When the card's
 *  first line is a greeting ("Sam," / "Hi Sam," / "Dear Grandma," / "Sam!",
 *  or just the old recipient's name), only the name in it changes to the new
 *  person's first name: "Hi Sam," → "Hi Jo,". With no new name yet, the
 *  message stays exactly as it is (it is changed once a name is given).
 *  Every other line, blank ones included, is kept as it was. */
export function retargetMessage(message: string, fromName: string, toName: string): string {
  const lines = message.split("\n");
  const g = readGreeting(lines[0], fromName);
  const to = greetingName(toName);
  if (!g || !to) return message;
  return [`${g.word ? `${g.word} ` : ""}${to}${g.mark}`, ...lines.slice(1)].join("\n");
}

/** The same piñata for someone else: design, filling, add-ons, date, speed
 *  and message carry over (a greeting gets the new person's name, once
 *  there is one); the recipient starts empty unless one is given. */
export function duplicateGift(g: MultiGift, address: DeliveryAddress = EMPTY_ADDRESS): MultiGift {
  const to = { ...EMPTY_ADDRESS, ...address };
  return { ...g, id: newGiftId(), message: retargetMessage(g.message, g.address.name, to.name), address: to };
}

/** The discount box: why a typed code can't be used, or null. The server
 *  only reads codes of 2–64 letters, numbers, spaces and - _ #. */
export function discountCodeProblem(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  if (/^[A-Z0-9 _#-]{2,64}$/.test(code)) return null;
  return "That doesn't look like a discount code. Codes are 2 to 64 letters and numbers (spaces, -, _ and # are fine too).";
}

/** The buyer's phone box: why a typed number can't go on a delivery label,
 *  or null. A label takes at least 10 digits before any extension and at
 *  most 32 characters: digits, spaces and + - ( ) . with an optional
 *  extension ("x12", "ext 12", "Ext. 12").
 *  An empty box gets the same sentence — the page decides whether a number
 *  is needed at all. */
export function phoneProblem(phone: string): string | null {
  // the same rule checkout uses (lib/multi/phone)
  if (phoneOk(phone)) return null;
  return "Enter a phone number with area code — FedEx needs one for every delivery.";
}

/** What goes to the server: the selection, without the editor's design
 *  document or preview image (the server prints from the uploaded file). */
export function wireGifts(gifts: MultiGift[]): GiftInput[] {
  return gifts.map((g) => ({
    id: g.id,
    styleId: g.styleId,
    styleName: g.styleName,
    graphic:
      g.graphic.type === "custom"
        ? ({ ...g.graphic, design: null, preview: "" } as unknown as GraphicChoice)
        : g.graphic,
    message: g.message,
    filling: g.filling,
    addons: g.addons,
    deliveryDate: g.deliveryDate,
    carrier: g.carrier,
    guaranteed: g.guaranteed,
    address: g.address,
  }));
}

/* --- FedEx to a PO box or military address: USPS Priority ------------------- */

/**
 * The owner's rule (2026-12-08): a FedEx piñata whose address FedEx can't
 * reach (a PO box, a military address) goes by USPS Priority Mail instead —
 * except a Chonky, which only FedEx carries (the server says so). Returns
 * what the buyer is told, or null.
 */
export function priorityNote(g: Pick<MultiGift, "address" | "carrier" | "styleName">): string | null {
  if (g.carrier !== "fedex" || /chonky/i.test(g.styleName)) return null;
  const why = fedexCannotDeliver({ ...g.address, state: g.address.province });
  return why ? priorityNotice(why) : null;
}

/** One address, as one comparable string (what a confirmation is tied to). */
export function addressKey(a: DeliveryAddress): string {
  return JSON.stringify([a.name, a.address1, a.address2, a.city, a.province, a.zip].map((x) => x.trim().toLowerCase()));
}

/** Goes by Priority, and the buyer hasn't said OK for THIS address yet
 *  (a confirmation for an earlier address doesn't count). */
export function needsPriorityOk(g: MultiGift): boolean {
  return priorityNote(g) !== null && g.priorityOk !== addressKey(g.address);
}

/** The buyer pressed "OK, ship by USPS Priority" for this gift's address. */
export function confirmPriority(g: MultiGift): MultiGift {
  return { ...g, priorityOk: addressKey(g.address) };
}

/** The gifts whose switch to Priority the buyer confirmed, as sent at Pay. */
export function priorityConfirmed(gifts: MultiGift[]): string[] {
  return gifts.filter((g) => priorityNote(g) !== null && !needsPriorityOk(g)).map((g) => g.id);
}

/** Changes whenever anything that would be charged or sent changes. */
export function cartSignature(gifts: MultiGift[], email: string, codes: string[] = [], optIn = false): string {
  return JSON.stringify([email.trim().toLowerCase(), wireGifts(gifts), codes, optIn]);
}

export function newClientKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
