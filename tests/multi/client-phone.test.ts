import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cartSignature,
  EMPTY_MULTI,
  giftsFromLine,
  loadMultiCart,
  MULTI_KEY,
  parseMultiCart,
  PHONE_MAX,
  phoneProblem,
  saveMultiCart,
} from "@/lib/multi/cart-client";
import { PHONE_MAX as SHARED_PHONE_MAX, phoneOk } from "@/lib/multi/phone";
import { line } from "../helpers/fixtures";

// Every number here is made up (555 numbers).

describe("the buyer's phone box", () => {
  it("takes a number with area code, however it is written", () => {
    for (const ok of [
      "512-555-0100",
      "(512) 555-0100",
      "+1 512 555 0100",
      "5125550100 x12",
      "512.555.0100 ext 12",
      "512-555-0100 Ext. 12",
      "512-555-0100 EXT 12",
      "  512-555-0100  ",
    ]) {
      expect(phoneProblem(ok), ok).toBeNull();
    }
  });

  it("refuses an empty box, a number without area code (even with an extension), letters and anything too long for a label", () => {
    const long = `512-555-0100 x${"5".repeat(26)}`;
    expect(long).toHaveLength(40);
    for (const bad of [
      "",
      "   ",
      "555-0100",
      // 7 digits plus an extension: the extension is not an area code
      "555-0100 x 123",
      "555-0100 ext 123",
      "call me",
      "512-555-0100 home",
      "512-555-01OO",
      "512/555/0100",
      long,
    ]) {
      expect(phoneProblem(bad), bad).toMatch(/phone number with area code/);
    }
    // 32 characters is the most a label takes
    const most = `+1 (512) 555-0100${" ".repeat(PHONE_MAX - 28)}ext. 123456`;
    expect(most).toHaveLength(32);
    expect(phoneProblem(most)).toBeNull();
    expect(phoneProblem(` ${most}x`)).not.toBeNull();
    // an extension is 1–6 digits (Paper's rule)
    expect(phoneProblem("512-555-0100 x123456")).toBeNull();
    expect(phoneProblem("512-555-0100 x1234567")).not.toBeNull();
  });
});

describe("the cart page and checkout read phones the same way", () => {
  it("uses the shared rule and its length", () => {
    expect(PHONE_MAX).toBe(SHARED_PHONE_MAX);
    for (const v of ["512-555-0100", "512-555-0100 EXT 12", "555-0100 x 123", "", "call me", `5125550100 x${"5".repeat(30)}`]) {
      expect(phoneProblem(v) === null, v).toBe(phoneOk(v));
    }
  });
});

describe("the phone in the browser's cart", () => {
  const gifts = giftsFromLine(line({ qty: 2 }) as never);
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      dispatchEvent: () => true,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is saved with the cart and read back", () => {
    expect(EMPTY_MULTI.phone).toBe("");
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts, email: "buyer@example.com", phone: "(512) 555-0100" })).toBe(true);
    const back = loadMultiCart();
    expect(back).toMatchObject({ email: "buyer@example.com", phone: "(512) 555-0100" });
    expect(back.gifts.map((g) => g.id)).toEqual(gifts.map((g) => g.id));
  });

  it("stays when the last piñata is removed, like the email", () => {
    expect(saveMultiCart({ ...EMPTY_MULTI, phone: "512-555-0100" })).toBe(true);
    expect(loadMultiCart().phone).toBe("512-555-0100");
    expect(saveMultiCart(EMPTY_MULTI)).toBe(true);
    expect(store.has(MULTI_KEY)).toBe(false);
  });

  it("is read defensively: a cart saved before there was a phone, something that isn't text, spaces, too long", () => {
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts })).phone).toBe("");
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts, phone: 5125550100 })).phone).toBe("");
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts, phone: "  512-555-0100 " })).phone).toBe("512-555-0100");
    expect(parseMultiCart(JSON.stringify({ v: 1, gifts, phone: "5".repeat(40) })).phone).toHaveLength(PHONE_MAX);
  });

  it("a changed phone changes the signature (so Pay gets a new key); spaces around it don't", () => {
    const sig = cartSignature(gifts, "buyer@example.com", [], "512-555-0100");
    expect(cartSignature(gifts, "buyer@example.com", [], " 512-555-0100 ")).toBe(sig);
    expect(cartSignature(gifts, "buyer@example.com", [], "512-555-0199")).not.toBe(sig);
    expect(cartSignature(gifts, "buyer@example.com", [])).not.toBe(sig);
    expect(cartSignature(gifts, "buyer@example.com")).toBe(cartSignature(gifts, "buyer@example.com", [], ""));
  });
});
