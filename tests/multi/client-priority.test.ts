import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addressKey,
  confirmPriority,
  needsPriorityOk,
  parseMultiCart,
  priorityConfirmed,
  priorityNote,
  type MultiGift,
} from "@/lib/multi/cart-client";
import { ADDRESS_A, LIBRARY_GRAPHIC } from "../helpers/fixtures";

/**
 * The owner's rule (2026-12-08): a FedEx piñata to a PO box or a military
 * address ships by USPS Priority, and the buyer must SAY OK to it in a
 * pop-up — when the address is entered, and again whenever it changes.
 * (Made-up names and addresses only.)
 */

const g = (over: Partial<MultiGift> = {}): MultiGift => ({
  id: "a",
  styleId: "googly",
  styleName: "Googly",
  boxImageUrl: null,
  logoZone: null,
  graphic: LIBRARY_GRAPHIC as MultiGift["graphic"],
  message: "Hi",
  filling: "Candy",
  addons: [],
  deliveryDate: "2026-12-15",
  carrier: "fedex",
  guaranteed: false,
  address: { ...ADDRESS_A, address1: "PO Box 12" },
  ...over,
});
const PO = "FedEx can't deliver to PO boxes, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.";

describe("which piñatas switch to USPS Priority", () => {
  it("FedEx to a PO box or military address does; a street address, USPS, or a Chonky doesn't", () => {
    expect(priorityNote(g())).toBe(PO);
    expect(priorityNote(g({ address: { ...ADDRESS_A, city: "APO", zip: "09021" } }))).toMatch(/^FedEx can't deliver to military addresses/);
    expect(priorityNote(g({ address: ADDRESS_A }))).toBeNull();
    expect(priorityNote(g({ carrier: "usps" }))).toBeNull();
    expect(priorityNote(g({ styleName: "Chonky" }))).toBeNull();
  });
});

describe("the pop-up asks until the buyer says OK — for THIS address", () => {
  it("asks at first; OK stops it; any change to the address (or the name) asks again", () => {
    const first = g();
    expect(needsPriorityOk(first)).toBe(true);
    const ok = confirmPriority(first);
    expect(needsPriorityOk(ok)).toBe(false);
    expect(needsPriorityOk({ ...ok, address: { ...ok.address, address1: "PO Box 99" } })).toBe(true);
    expect(needsPriorityOk({ ...ok, address: { ...ok.address, name: "Jo Park" } })).toBe(true);
    // case and spaces alone are not a change
    expect(needsPriorityOk({ ...ok, address: { ...ok.address, address1: " po box 12 " } })).toBe(false);
    // moved to a street address: nothing to ask
    expect(needsPriorityOk({ ...ok, address: ADDRESS_A })).toBe(false);
    expect(needsPriorityOk(g({ address: ADDRESS_A }))).toBe(false);
  });

  it("only confirmed switches are sent at Pay (and only ones that still switch)", () => {
    const a = confirmPriority(g({ id: "a" }));
    const b = g({ id: "b" }); // not confirmed
    const c = { ...confirmPriority(g({ id: "c" })), address: ADDRESS_A }; // no longer a PO box
    expect(priorityConfirmed([a, b, c])).toEqual(["a"]);
  });

  it("an OK is kept with the saved cart, and a tampered one is just a different address", () => {
    const ok = confirmPriority(g());
    const back = parseMultiCart(JSON.stringify({ v: 1, gifts: [ok], email: "", phone: "", codes: [] }));
    expect(back.gifts[0].priorityOk).toBe(addressKey(ok.address));
    expect(needsPriorityOk(back.gifts[0])).toBe(false);
    const odd = parseMultiCart(JSON.stringify({ v: 1, gifts: [{ ...ok, priorityOk: "x" }], email: "", phone: "", codes: [] }));
    expect(needsPriorityOk(odd.gifts[0])).toBe(true);
  });
});

describe("the pop-up itself (src/app/send/priority-dialog.tsx)", () => {
  const src = readFileSync("src/app/send/priority-dialog.tsx", "utf8");
  it("is a modal only its two buttons close: Esc is ignored and a tap outside does nothing", () => {
    expect(src).toMatch(/showModal\(\)/);
    expect(src).toMatch(/onCancel=\{\(e\) => e\.preventDefault\(\)\}/);
    expect(src).not.toMatch(/onClick=\{[^}]*currentTarget/); // no backdrop close
    expect(src).toContain("OK, ship by USPS Priority");
    expect(src).toContain("Change the address");
  });

  it("the cart page opens it whenever a switch is unconfirmed, and Pay waits for it", () => {
    const page = readFileSync("src/app/send/send-cart.tsx", "utf8");
    expect(page).toMatch(/const askPriority = !editing && !pasteOpen && !busy \? cart\.gifts\.find\(needsPriorityOk\)/);
    expect(page).toMatch(/if \(cartRef\.current\.gifts\.some\(needsPriorityOk\)\) return;/);
    expect(page).toMatch(/priorityConfirmed: priorityConfirmed\(current\.gifts\)/);
    // and nobody is asked for a phone any more
    expect(page).not.toMatch(/id="send-phone"/);
  });
});
