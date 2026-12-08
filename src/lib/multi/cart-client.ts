import type { Carrier } from "../delivery";
import type { CartLine, DeliveryAddress, GraphicChoice } from "../flow";
import { EMPTY_ADDRESS } from "../flow";
import type { LogoZone } from "../hub";
import type { GiftInput } from "./types";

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
};

export type MultiCart = {
  v: 1;
  gifts: MultiGift[];
  email: string;
  /** The buyer's own phone number, asked once on the cart page: it goes on
   *  the label of every FedEx piñata that has no number of its own. */
  phone: string;
  /** Discount codes typed on the cart page (at most two are used). */
  codes: string[];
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
  clientKey: null,
  keyFor: null,
  lastToken: null,
  lastIds: [],
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The longest phone number a delivery label takes. */
export const PHONE_MAX = 32;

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

export function loadMultiCart(): MultiCart {
  if (typeof window === "undefined") return EMPTY_MULTI;
  try {
    return parseMultiCart(window.localStorage.getItem(KEY));
  } catch {
    return EMPTY_MULTI;
  }
}

/** true = saved. false = the browser refused (full or blocked): the caller
 *  says so instead of pretending. */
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
    window.dispatchEvent(new Event(MULTI_EVENT));
    return true;
  } catch {
    return false;
  }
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

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";

/** A message written for one person, moved to another: when its first line
 *  is just the old recipient's name ("Sam," / "Sam Rivera,"), it becomes the
 *  new person's first name — or goes, when there is no new name yet. Any
 *  other message is left exactly as it is. */
export function retargetMessage(message: string, fromName: string, toName: string): string {
  const from = fromName.trim().toLowerCase();
  if (!from) return message;
  const lines = message.split("\n");
  const head = lines[0].trim().replace(/,$/, "").trim().toLowerCase();
  if (!head || (head !== from && head !== firstName(from))) return message;
  const to = firstName(toName);
  return to ? [`${to},`, ...lines.slice(1)].join("\n") : lines.slice(1).join("\n");
}

/** The same piñata for someone else: design, filling, add-ons, date, speed
 *  and message carry over (a greeting with the old name is changed or
 *  removed); the recipient starts empty unless one is given. */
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
 *  or null. A label takes at least 10 digits and at most 32 characters:
 *  digits, spaces and + - ( ) . with an optional extension ("x12", "ext 12").
 *  An empty box gets the same sentence — the page decides whether a number
 *  is needed at all. */
export function phoneProblem(phone: string): string | null {
  const t = phone.trim();
  const digits = t.replace(/\D/g, "").length;
  if (
    digits >= 10 &&
    t.length <= PHONE_MAX &&
    /^[\d +().-]+(?:(?:x|ext)[\d +().-]*)?$/i.test(t)
  ) {
    return null;
  }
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

/** Changes whenever anything that would be charged or sent changes. */
export function cartSignature(gifts: MultiGift[], email: string, codes: string[] = [], phone = ""): string {
  return JSON.stringify([email.trim().toLowerCase(), wireGifts(gifts), codes, phone.trim()]);
}

export function newClientKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
