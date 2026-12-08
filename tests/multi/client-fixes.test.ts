import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddressList } from "@/lib/multi/address-list";
import {
  discountCodeProblem,
  duplicateGift,
  EMPTY_MULTI,
  giftsFromLine,
  MULTI_KEY,
  retargetMessage,
  saveMultiCart,
} from "@/lib/multi/cart-client";
import { ADDRESS_A, line } from "../helpers/fixtures";

describe("a message copied to someone else", () => {
  const [sam] = giftsFromLine(line({ message: "Sam,\nHappy birthday!\nFrom: Alex" }) as never);
  const pat = { ...ADDRESS_A, name: "Pat Lee" };

  it("a greeting with the first recipient's name becomes the new person's first name", () => {
    expect(duplicateGift(sam, pat).message).toBe("Pat,\nHappy birthday!\nFrom: Alex");
  });

  it("with no new name yet, the greeting line goes", () => {
    expect(duplicateGift(sam).message).toBe("Happy birthday!\nFrom: Alex");
  });

  it("matches the full name, without a comma, any capitals and spaces", () => {
    expect(retargetMessage("  sam rivera  \nHi", "Sam Rivera", "Pat Lee")).toBe("Pat,\nHi");
    expect(retargetMessage("SAM\nHi", "Sam Rivera", "Jo")).toBe("Jo,\nHi");
    expect(retargetMessage("Sam,\r\nHi", "Sam Rivera", "Jo")).toBe("Jo,\nHi");
  });

  it("never touches a message that doesn't start with that name", () => {
    for (const m of ["Happy birthday!\nFrom: Alex", "Dear Sam,\nHi", "Samantha,\nHi", "Pat,\nHi", "", "\nSam,"]) {
      expect(retargetMessage(m, "Sam Rivera", "Jo")).toBe(m);
    }
    // no original name: nothing to match
    expect(retargetMessage("Sam,\nHi", "", "Jo")).toBe("Sam,\nHi");
    expect(retargetMessage(",\nHi", "", "Jo")).toBe(",\nHi");
  });
});

describe("the discount box", () => {
  it("refuses what the server would drop", () => {
    expect(discountCodeProblem("save10")).toBeNull();
    expect(discountCodeProblem(" Holiday #2-off_x ")).toBeNull();
    for (const bad of ["x", "SAVE!", "café", "a".repeat(65), "10%OFF"]) expect(discountCodeProblem(bad)).toMatch(/doesn't look like a discount code/);
  });
});

describe("saving an empty cart", () => {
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

  it("keeps the email and codes when the last piñata is removed", () => {
    expect(saveMultiCart({ ...EMPTY_MULTI, email: "buyer@example.com", codes: ["SAVE10"] })).toBe(true);
    expect(JSON.parse(store.get(MULTI_KEY)!)).toMatchObject({ email: "buyer@example.com", codes: ["SAVE10"] });
    expect(saveMultiCart(EMPTY_MULTI)).toBe(true);
    expect(store.has(MULTI_KEY)).toBe(false);
  });
});

describe("more pasted-list shapes", () => {
  it("a header named State/Province, and First Name / Last Name columns", () => {
    const { rows } = parseAddressList(
      ["First Name,Last Name,Address,City,State/Province,Zip", "Sam,Rivera,100 Example St,Austin,Texas,78701"].join("\n"),
    );
    expect(rows[0]).toMatchObject({ problem: "", address: { name: "Sam Rivera", province: "TX", zip: "78701" } });
  });

  it("a trailing country, and City ST ZIP without a comma", () => {
    const { rows } = parseAddressList(
      [
        "Sam Rivera, 100 Example St, Austin, TX 78701, USA",
        "Pat Lee, 22 Sample Ave, Tulsa OK 74103",
        "Jo Park, 9 Test Rd, Apt 4, Reno NV 89501, United States",
        "Al, 1 A St, Austin, TX, 78701, US",
      ].join("\n"),
    );
    expect(rows.map((r) => r.problem)).toEqual(["", "", "", ""]);
    expect(rows[0].address).toMatchObject({ city: "Austin", province: "TX", zip: "78701" });
    expect(rows[1].address).toMatchObject({ address1: "22 Sample Ave", address2: "", city: "Tulsa", province: "OK", zip: "74103" });
    expect(rows[2].address).toMatchObject({ address2: "Apt 4", city: "Reno", province: "NV", zip: "89501" });
    expect(rows[3].address).toMatchObject({ city: "Austin", province: "TX", zip: "78701" });
  });

  it("unreadable rows don't use up places: 25 rows, 5 unreadable → 20 readable", () => {
    const text = Array.from({ length: 25 }, (_, i) => (i % 5 === 0 ? `Nobody ${i}` : `P${i}, ${i} Main St, Austin, TX 78701`)).join("\n");
    const { rows } = parseAddressList(text);
    expect(rows.filter((r) => !r.problem)).toHaveLength(20);
    expect(rows.filter((r) => r.problem)).toHaveLength(5);
  });
});
