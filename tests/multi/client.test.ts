import { describe, expect, it } from "vitest";
import { parseAddressList } from "@/lib/multi/address-list";
import {
  cartSignature,
  duplicateGift,
  giftsFromLine,
  parseMultiCart,
  wireGifts,
  type MultiGift,
} from "@/lib/multi/cart-client";
import { isPrivatePath } from "@/lib/multi/paths";
import { ADDRESS_A, CUSTOM_GRAPHIC, line } from "../helpers/fixtures";

describe("a pasted list of addresses", () => {
  it("reads plain lines: Name, Street, City, ST ZIP — with or without an apartment, state name or ZIP+4", () => {
    const { rows, tooMany } = parseAddressList(
      [
        "Sam Rivera, 100 Example St, Austin, TX 78701",
        "",
        "Pat Lee, 22 Sample Ave, Apt 4, Tulsa, OK, 74103",
        "Jo Park, 9 Test Rd, Suite 300, Bldg B, Columbus, Ohio 43004-1234",
        "  Grandma ,5 Demo Ln,Fresno,ca 93650  ",
      ].join("\n"),
    );
    expect(tooMany).toBe(false);
    expect(rows.map((r) => [r.line, r.problem])).toEqual([[1, ""], [3, ""], [4, ""], [5, ""]]);
    expect(rows[0].address).toMatchObject({ name: "Sam Rivera", address1: "100 Example St", address2: "", city: "Austin", province: "TX", zip: "78701" });
    expect(rows[1].address).toMatchObject({ address2: "Apt 4", city: "Tulsa", province: "OK", zip: "74103" });
    expect(rows[2].address).toMatchObject({ address2: "Suite 300, Bldg B", city: "Columbus", province: "OH", zip: "43004-1234" });
    expect(rows[3].address).toMatchObject({ name: "Grandma", city: "Fresno", province: "CA", zip: "93650" });
  });

  it("reads a spreadsheet export by its column names, in any order, quoted commas included", () => {
    const csv = [
      "﻿Zip,State,City,Street Address,Apt,Name,Notes",
      '78701,Texas,Austin,"100 Example St, Rear",,"Rivera, Sam",ignore me',
      "74103,OK,Tulsa,22 Sample Ave,Apt 4,Pat Lee,",
    ].join("\r\n");
    const { rows } = parseAddressList(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0].address).toMatchObject({ name: "Rivera, Sam", address1: "100 Example St, Rear", city: "Austin", province: "TX", zip: "78701" });
    expect(rows[1].address).toMatchObject({ name: "Pat Lee", address2: "Apt 4", province: "OK" });
  });

  it("reads tab-separated rows pasted from a spreadsheet", () => {
    const { rows } = parseAddressList("name\taddress\tcity\tstate\tzip\nSam Rivera\t100 Example St\tAustin\tTX\t78701");
    expect(rows[0].address).toMatchObject({ name: "Sam Rivera", city: "Austin", zip: "78701" });
  });

  it("says which lines it couldn't read, keeps what a person can fix, and reads every line (the page decides what fits)", () => {
    const { rows } = parseAddressList("Sam Rivera 100 Example St Austin TX\nPat Lee, 22 Sample Ave, Tulsa, Oklahoma City\nJo, 1 A St, Reno, ZZ 89501");
    expect(rows[0].problem).toMatch(/Couldn't read this line/);
    expect(rows[1].problem).toMatch(/Couldn't read this line/);
    // an unknown state is kept as typed, for the form to flag
    expect(rows[2]).toMatchObject({ problem: "", address: { province: "ZZ" } });
    const many = Array.from({ length: 25 }, (_, i) => `P${i}, ${i} Main St, Austin, TX 78701`).join("\n");
    const big = parseAddressList(many);
    expect(big.rows).toHaveLength(25);
    expect(big).toMatchObject({ tooMany: false, unread: 0 });
    const huge = parseAddressList(Array.from({ length: 205 }, (_, i) => `P${i}, ${i} Main St, Austin, TX 78701`).join("\n"));
    expect(huge).toMatchObject({ tooMany: true, unread: 5 });
    expect(huge.rows).toHaveLength(200);
    expect(parseAddressList("  \n ").rows).toEqual([]);
  });
});

describe("the browser's several-recipient cart", () => {
  const gifts = giftsFromLine(line({ qty: 3, addons: ["double-candy"], carrier: "usps", guaranteed: true }) as never);

  it("a one-recipient line of three becomes three gifts with their own ids", () => {
    expect(gifts).toHaveLength(3);
    expect(new Set(gifts.map((g) => g.id)).size).toBe(3);
    expect(gifts[0]).toMatchObject({ carrier: "usps", guaranteed: true, addons: ["double-candy"], address: ADDRESS_A, deliveryDate: "2026-12-15" });
  });

  it("duplicating keeps the piñata and empties the recipient", () => {
    const d = duplicateGift(gifts[0]);
    expect(d.id).not.toBe(gifts[0].id);
    expect(d).toMatchObject({ styleId: "googly", message: gifts[0].message, deliveryDate: gifts[0].deliveryDate });
    expect(d.address.name).toBe("");
    expect(duplicateGift(gifts[0], { ...ADDRESS_A, name: "Pat Lee" }).address.name).toBe("Pat Lee");
  });

  it("sends the selection without the design document or preview, and nothing that looks like a price", () => {
    const custom: MultiGift = { ...gifts[0], graphic: { ...CUSTOM_GRAPHIC, design: { big: "x".repeat(1000) } as never, preview: "data:image/png;base64,AAAA" } };
    const [w] = wireGifts([custom]);
    expect(w.graphic).toMatchObject({ type: "custom", design: null, preview: "", artSha256: CUSTOM_GRAPHIC.artSha256 });
    expect(JSON.stringify(w)).not.toMatch(/cents|price|total/i);
    expect(Object.keys(w).sort()).toEqual(["addons", "address", "carrier", "deliveryDate", "filling", "graphic", "guaranteed", "id", "message", "styleId", "styleName"]);
  });

  it("the signature changes with anything charged or sent, and not with capitals in the email", () => {
    const sig = cartSignature(gifts, "Buyer@Example.com");
    expect(cartSignature(gifts, " buyer@example.com")).toBe(sig);
    expect(cartSignature(gifts.slice(0, 2), "buyer@example.com")).not.toBe(sig);
    expect(cartSignature([{ ...gifts[0], message: "x" }, gifts[1], gifts[2]], "buyer@example.com")).not.toBe(sig);
  });

  it("stored carts are read defensively", () => {
    expect(parseMultiCart(null).gifts).toEqual([]);
    expect(parseMultiCart("not json").gifts).toEqual([]);
    expect(parseMultiCart(JSON.stringify({ v: 2, gifts: gifts })).gifts).toEqual([]);
    const stored = JSON.stringify({ v: 1, gifts: [gifts[0], gifts[0], { id: "x" }, null, { ...gifts[1], deliveryDate: "soon", carrier: "ups" }], email: 5, clientKey: "k", keyFor: "s", lastToken: "t", lastIds: ["a", 7, "b"] });
    const c = parseMultiCart(stored);
    expect(c.gifts.map((g) => g.id)).toEqual([gifts[0].id, gifts[1].id]);
    expect(c.gifts[1]).toMatchObject({ deliveryDate: "", carrier: "fedex" });
    expect(c).toMatchObject({ email: "", clientKey: "k", keyFor: "s", lastToken: "t", lastIds: ["a", "b"] });
  });
});

describe("pages kept out of analytics", () => {
  it("staff pages and the private confirmation link", () => {
    for (const p of ["/staff", "/staff/multi", "/staff/multi/mc_1", "/send/thanks"]) expect(isPrivatePath(p)).toBe(true);
    for (const p of ["/", "/design", "/send", "/staffing", "/send/thanksgiving", "/reviews"]) expect(isPrivatePath(p)).toBe(false);
  });
});
