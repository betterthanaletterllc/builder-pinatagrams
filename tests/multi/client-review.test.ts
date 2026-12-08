import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddressList } from "@/lib/multi/address-list";
import {
  duplicateGift,
  EMPTY_MULTI,
  giftsFromLine,
  greetingName,
  loadMultiCart,
  MULTI_KEY,
  retargetMessage,
  saveMultiCart,
} from "@/lib/multi/cart-client";
import { ADDRESS_A, line } from "../helpers/fixtures";

// Every name, address, number and email here is made up.

describe("a card's greeting, moved to someone else", () => {
  it("reads the name from the card's own first line, not the address", () => {
    // the address says Sam Rivera, the card says Grandma
    expect(retargetMessage("Dear Grandma,\nLove you", "Sam Rivera", "Jo Park")).toBe("Dear Jo,\nLove you");
    expect(retargetMessage("Hi Sam,\nHappy birthday!", "", "Jo Park")).toBe("Hi Jo,\nHappy birthday!");
    expect(retargetMessage("Sam,\nHi", "", "Jo")).toBe("Jo,\nHi");
    expect(retargetMessage("Samantha,\nHi", "Sam Rivera", "Jo")).toBe("Jo,\nHi");
  });

  it("changes only the name: the greeting word (as typed) and the , or ! stay", () => {
    expect(retargetMessage("Hi Sam,\nx", "Sam Rivera", "Jo Park")).toBe("Hi Jo,\nx");
    expect(retargetMessage("hey Sam Rivera!\nx", "Sam Rivera", "Jo Park")).toBe("hey Jo!\nx");
    expect(retargetMessage("HELLO Sam,\nx", "Sam Rivera", "Jo Park")).toBe("HELLO Jo,\nx");
    expect(retargetMessage("Sam!\nx", "Sam Rivera", "Jo Park")).toBe("Jo!\nx");
    expect(retargetMessage("Dear Aunt Sam,\nx", "", "Jo Park")).toBe("Dear Jo,\nx");
    expect(retargetMessage("Sam Rivera,\nx", "", "Jo Park")).toBe("Jo,\nx");
  });

  it("the new name is the new person's first word, without commas or a title", () => {
    expect(greetingName("Jo Park")).toBe("Jo");
    expect(greetingName("  Dr. Jo Park ")).toBe("Jo");
    expect(greetingName("Mrs Jo Park")).toBe("Jo");
    expect(greetingName("mx. Jo")).toBe("Jo");
    expect(greetingName("Jo, Park")).toBe("Jo");
    expect(greetingName("Dr.")).toBe("");
    expect(greetingName("")).toBe("");
    expect(retargetMessage("Hi Sam,\nx", "Sam Rivera", "Dr. Jo Park")).toBe("Hi Jo,\nx");
  });

  it("with no new name yet, keeps the message exactly — a one-line message is never emptied", () => {
    for (const m of ["Hi Sam,\nx", "Sam,", "Sam Rivera", "Dear Grandma,\n\nx"]) {
      expect(retargetMessage(m, "Sam Rivera", "")).toBe(m);
      expect(retargetMessage(m, "Sam Rivera", "   ")).toBe(m);
      expect(retargetMessage(m, "Sam Rivera", "Mr.")).toBe(m);
    }
    expect(retargetMessage("Sam,", "Sam Rivera", "Jo")).toBe("Jo,");
    expect(retargetMessage("Hi Sam!", "", "Jo")).toBe("Hi Jo!");
  });

  it("keeps a blank line after the greeting, and every other line, as it was", () => {
    expect(retargetMessage("Hi Sam,\n\nHappy birthday!\n\nFrom: Alex", "", "Jo")).toBe(
      "Hi Jo,\n\nHappy birthday!\n\nFrom: Alex",
    );
  });

  it("leaves first lines that aren't a greeting alone", () => {
    for (const m of [
      "Happy birthday!\nFrom: Alex",
      "Happy birthday Sam!\nx",
      "Thank you!\nx",
      "Congratulations!\nx",
      "Merry Christmas,\nx",
      "Hi!\nx",
      "Hi there,\nx",
      "Dear all,\nx",
      "Hello,\nx",
      "Sam and Pat and Jo,\nx", // more than 3 words
      "Hi Sam\nx", // no , or !
      "Sam, happy birthday!\nx",
      "2026!\nx",
      "",
      "\nSam,",
    ]) {
      expect(retargetMessage(m, "Pat Lee", "Jo"), m).toBe(m);
    }
  });

  it("duplicating: with a name the greeting is changed, without one it waits", () => {
    const [g] = giftsFromLine(line({ message: "Dear Grandma,\nHappy birthday!" }) as never);
    expect(duplicateGift(g).message).toBe("Dear Grandma,\nHappy birthday!");
    expect(duplicateGift(g, { ...ADDRESS_A, name: "Ms. Pat Lee" }).message).toBe("Dear Pat,\nHappy birthday!");
    // the default fixture message starts "Happy birthday!" — never touched
    const [plain] = giftsFromLine(line() as never);
    expect(duplicateGift(plain, { ...ADDRESS_A, name: "Pat Lee" }).message).toBe(plain.message);
  });
});

describe("a name with a comma in a pasted line", () => {
  it("'Last, First' and 'Jr.' are flagged, not guessed", () => {
    const { rows } = parseAddressList(
      [
        "Rivera, Sam, 1 Main St, Austin, TX 78701",
        "Sam Rivera, Jr., 1 Main St, Austin, TX 78701",
        "Sam Rivera, 1 Main St, Austin, TX 78701",
      ].join("\n"),
    );
    expect(rows[0].problem).toBe("Couldn't tell the name from the street — check this line");
    expect(rows[1].problem).toBe("Couldn't tell the name from the street — check this line");
    expect(rows[2]).toMatchObject({
      problem: "",
      address: { name: "Sam Rivera", address1: "1 Main St", city: "Austin", province: "TX", zip: "78701" },
    });
  });

  it("a spreadsheet with a name column still takes 'Last, First'", () => {
    const { rows } = parseAddressList(
      ["name,address,city,state,zip", '"Rivera, Sam",1 Main St,Austin,TX,78701'].join("\n"),
    );
    expect(rows[0]).toMatchObject({ problem: "", address: { name: "Rivera, Sam", address1: "1 Main St" } });
  });
});

describe("the last payment page, when the cart can't be saved", () => {
  const local = new Map<string, string>();
  const session = new Map<string, string>();
  let localFull = false;
  beforeEach(() => {
    local.clear();
    session.clear();
    localFull = false;
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => local.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (localFull) throw new Error("QuotaExceededError");
          local.set(k, v);
        },
        removeItem: (k: string) => void local.delete(k),
      },
      sessionStorage: {
        getItem: (k: string) => session.get(k) ?? null,
        setItem: (k: string, v: string) => void session.set(k, v),
        removeItem: (k: string) => void session.delete(k),
      },
      dispatchEvent: () => true,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const gifts = giftsFromLine(line({ qty: 2 }) as never);
  const ids = gifts.map((g) => g.id);

  it("is kept for this tab and read back with the stored cart", () => {
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts, email: "buyer@example.com" })).toBe(true);
    localFull = true;
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts, email: "buyer@example.com", lastToken: "tok_1", lastIds: ids })).toBe(false);
    const back = loadMultiCart();
    expect(back).toMatchObject({ email: "buyer@example.com", lastToken: "tok_1", lastIds: ids });
  });

  it("the stored cart's own token wins, and a good save forgets the spare copy", () => {
    localFull = true;
    saveMultiCart({ ...EMPTY_MULTI, gifts, lastToken: "tok_1", lastIds: ids });
    localFull = false;
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts, lastToken: "tok_2", lastIds: [ids[0]] })).toBe(true);
    expect(session.size).toBe(0);
    expect(loadMultiCart()).toMatchObject({ lastToken: "tok_2", lastIds: [ids[0]] });
    // once paid, the thank-you page clears it: nothing comes back
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts: [gifts[1]] })).toBe(true);
    expect(loadMultiCart().lastToken).toBeNull();
    expect(JSON.parse(local.get(MULTI_KEY)!).lastToken).toBeNull();
  });

  it("a failed save that clears the token clears the spare copy too", () => {
    localFull = true;
    saveMultiCart({ ...EMPTY_MULTI, gifts, lastToken: "tok_1", lastIds: ids });
    expect(saveMultiCart({ ...EMPTY_MULTI, gifts })).toBe(false);
    expect(loadMultiCart().lastToken).toBeNull();
  });

  it("a spare copy that isn't readable is ignored", () => {
    session.set("pinatagrams-builder-multi-last", "not json");
    expect(loadMultiCart().lastToken).toBeNull();
    session.set("pinatagrams-builder-multi-last", JSON.stringify({ token: 5, ids: [] }));
    expect(loadMultiCart().lastToken).toBeNull();
  });
});
