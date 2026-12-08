import { describe, expect, it } from "vitest";
import { giftsFromLine, lineFromGift, type MultiGift } from "@/lib/multi/cart-client";
import { ADDRESS_B, CUSTOM_GRAPHIC, USPS_DATE } from "../helpers/fixtures";

// Every field set to something other than its default, so a field that
// gets dropped or swapped shows up.
const GIFT: MultiGift = {
  id: "gabc123",
  styleId: "unicorn",
  styleName: "Pink Unicorn",
  boxImageUrl: "https://cdn.shopify.com/s/files/1/0000/0001/files/unicorn-box.png",
  logoZone: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
  graphic: CUSTOM_GRAPHIC,
  message: "Hi Grandma,\nHappy birthday!\nFrom: Alex",
  filling: "Chocolate",
  addons: ["double-candy"],
  deliveryDate: USPS_DATE,
  carrier: "usps",
  guaranteed: true,
  address: { ...ADDRESS_B, phone: "(555) 010-0199" },
};

describe("a gift moved to the one-person order", () => {
  it("becomes one cart line with a fresh line id", () => {
    const l = lineFromGift(GIFT);
    expect(l.qty).toBe(1);
    expect(l.id).toMatch(/^l[a-z0-9]+$/);
    expect(l.id).not.toBe(GIFT.id);
    expect(lineFromGift(GIFT).id).not.toBe(l.id);
  });

  it("round-trips through giftsFromLine: every field but the id comes back the same", () => {
    const back = giftsFromLine(lineFromGift(GIFT));
    expect(back).toHaveLength(1);
    const { id: _a, ...was } = GIFT;
    const { id: _b, ...now } = back[0];
    expect(now).toEqual(was);
  });

  it("doesn't share the gift's address or add-ons (changing the line leaves the gift alone)", () => {
    const l = lineFromGift(GIFT);
    l.address.name = "Someone else";
    l.addons!.push("extra");
    expect(GIFT.address.name).toBe("Grandma");
    expect(GIFT.addons).toEqual(["double-candy"]);
  });
});
