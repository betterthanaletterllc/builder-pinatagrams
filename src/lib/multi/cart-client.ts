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
export const MULTI_EVENT = "pinatagrams-multi";

export const EMPTY_MULTI: MultiCart = {
  v: 1,
  gifts: [],
  email: "",
  codes: [],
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
    if (cart.gifts.length === 0 && !cart.lastToken) window.localStorage.removeItem(KEY);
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

/** The same piñata for someone else: design, filling, add-ons, date, speed
 *  and message carry over; the recipient starts empty. */
export function duplicateGift(g: MultiGift, address: DeliveryAddress = EMPTY_ADDRESS): MultiGift {
  return { ...g, id: newGiftId(), address: { ...EMPTY_ADDRESS, ...address } };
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
export function cartSignature(gifts: MultiGift[], email: string, codes: string[] = []): string {
  return JSON.stringify([email.trim().toLowerCase(), wireGifts(gifts), codes]);
}

export function newClientKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
