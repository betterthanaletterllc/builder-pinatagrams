import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { paperSkuFor, startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { bodyProblem } from "@/lib/multi/paper-catalog";
import { intakeProblem, skuNamesBody, unitProblem } from "@/lib/multi/paper-contract";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { freshGiftTax } from "@/lib/multi/tax";
import type { GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * One catalog (the owner's decision): the hub's bodyStyles[] carries each
 * body's store `sku`. Paper builds its list of bodies from that same field
 * (the sku without "CUSTOM-", compared on letters only), and the builder
 * sends each unit's bodyStyle the same way — so bodyStyle and SKU always
 * name the same body. The hub's `name` is for display only: an id like
 * "grad" or a name like "Pink Uni" plays no part.
 *
 * HUB_STYLES has the shape of the live catalog's style list (id, name, sku,
 * inventory, inStock, pictures). The entries are made up.
 */
const pic = (id: string) => ({
  imageUrl: `https://hub.test/bodies/${id}.png`,
  boxImageUrl: `https://hub.test/catalog/boxes/${id}.png`,
  logoZone: { x: 0.2, y: 0.6, w: 0.6, h: 0.3 },
  pinataZone: null,
  cutoutUrl: null,
});
type HubStyle = ReturnType<typeof pic> & { id: string; name: string; sku?: string; inventory: number; inStock: boolean };
export const HUB_STYLES: HubStyle[] = [
  { id: "googly", name: "Googly", sku: "CUSTOM-GOOGLY", inventory: 40, inStock: true, ...pic("googly") },
  { id: "grad", name: "Graduation Cap", sku: "CUSTOM-GRAD", inventory: 12, inStock: true, ...pic("grad") },
  { id: "mexican-flag", name: "Bandera", sku: "CUSTOM-MEXICAN FLAG", inventory: 8, inStock: true, ...pic("mexican-flag") },
  { id: "pink-uni", name: "Pink Uni", sku: "CUSTOM-PINK UNICORN", inventory: 25, inStock: true, ...pic("pink-uni") },
  // not deployed yet on the hub: no sku (the builder's old spelling is the fallback)
  { id: "white-uni", name: "White Uni", inventory: 5, inStock: true, ...pic("white-uni") },
];
/** Paper's list, built as Paper builds it: each sku without "CUSTOM-". */
const PAPER_BODIES = ["GOOGLY", "GRAD", "MEXICAN FLAG", "PINK UNICORN", "WHITE UNICORN"];

let db: Db;
let pg: PGlite;
let f: Fakes;
beforeAll(async () => {
  ({ db, pg } = await freshDb());
});
beforeEach(async () => {
  await wipe(pg);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  f = await install({ bodyStyles: HUB_STYLES });
  f.paper.bodies = PAPER_BODIES;
  vi.stubEnv("MULTI_ALERT_EMAIL", "owner@example.com");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOST = "builder.pinatagrams.com";
const BASE_UNIT = {
  unitRef: "MA-1001-1", fillings: ["Candy"], addOns: [], message: "",
  art: { frontUrl: "https://cdn.shopify.com/s/files/1/0000/0001/files/x.png", hash: "a".repeat(64) },
  recipient: { name: "Sam Rivera", address1: "100 Example St", city: "Austin", state: "TX", zip: "78701", country: "US" },
  requestedDate: "2026-12-17", carrier: "usps", shippingTitle: "USPS First Class",
  priceCents: 1, shippingCents: 0, taxCents: 0, discountCents: 0,
};

describe("every style in the hub's list becomes a unit Paper takes", () => {
  it("the body is the hub's sku without CUSTOM- (the old spelling where the hub has none); SKU and body always agree", () => {
    for (const s of HUB_STYLES) {
      const { sku, bodyStyle } = paperSkuFor(s.id, s);
      expect(sku, s.id).toBe(s.sku ?? "CUSTOM-WHITE UNICORN");
      expect(bodyStyle, s.id).toBe(sku.replace(/^CUSTOM-/, ""));
      expect(skuNamesBody(sku, bodyStyle), s.id).toBe(true);
      expect(unitProblem({ ...BASE_UNIT, sku, bodyStyle }, "units[0]", undefined, { bodies: PAPER_BODIES }), s.id).toBeNull();
    }
    // "GRAD" alone is its own body here (Paper would read it after the SKU's
    // last hyphen as STANDARD, but the SKU also ENDS in "GRAD": rule 1's second way)
    expect(paperSkuFor("grad", HUB_STYLES[1])).toEqual({ sku: "CUSTOM-GRAD", bodyStyle: "GRAD" });
    // the display name never travels
    expect(paperSkuFor("pink-uni", HUB_STYLES[3]).bodyStyle).toBe("PINK UNICORN");
  });

  it("a body Paper's list lacks, or one the SKU doesn't name, is refused before payment", () => {
    const cat = { bodies: ["GOOGLY"], fedexNeedsRecipientPhone: false, fedexLabelPhone: "settings" as const, cacheSeconds: 300 };
    expect(bodyProblem(cat, "CUSTOM-GRAD", "GRAD")).toBe("unknown");
    expect(bodyProblem(null, "CUSTOM-PINK UNICORN", "Pink Uni")).toBe("sku_mismatch");
    expect(bodyProblem(null, "CUSTOM-PINK UNICORN", "PINK UNICORN")).toBeNull();
  });
});

describe("Paper's dry run over several bodies", () => {
  const cart: GiftInput[] = [
    gift({ id: "a", styleId: "grad", styleName: "Graduation Cap" }),
    gift({ id: "b", styleId: "mexican-flag", styleName: "Bandera", address: ADDRESS_B }),
    gift({ id: "c", styleId: "pink-uni", styleName: "Pink Uni" }),
    gift({ id: "d", styleId: "white-uni", styleName: "White Uni", address: ADDRESS_B }),
  ];
  const start = async () => {
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(cart, w, freshGiftTax);
    if (!quote.ready || quote.totalCents === null) throw new Error(JSON.stringify(quote.gifts.map((g) => g.problems)));
    return startMultiCheckout(db, {
      gifts: cart,
      email: "buyer@example.com",
      clientKey: clientKey(),
      expectedTotalCents: quote.totalCents,
      reqHost: HOST,
      origin: `https://${HOST}`,
      flow: "v2",
      previewVariant: null,
    });
  };

  it("four bodies, named by their SKUs: Paper's dry run takes them, and the payment page opens", async () => {
    const r = await start();
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    expect(f.paper.dryRunCalls).toHaveLength(1);
    const body = f.paper.dryRunCalls[0];
    expect(body.units.map((u) => [u.bodyStyle, u.sku])).toEqual([
      ["GRAD", "CUSTOM-GRAD"],
      ["MEXICAN FLAG", "CUSTOM-MEXICAN FLAG"],
      ["PINK UNICORN", "CUSTOM-PINK UNICORN"],
      ["WHITE UNICORN", "CUSTOM-WHITE UNICORN"],
    ]);
    expect(intakeProblem(body, { today: "2026-12-08", nowMs: NOW.getTime(), fedexNeedsPhone: false, bodies: PAPER_BODIES })).toBeNull();
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("Paper's list lacks one of them: refused before the dry run, nothing charged, staff told which", async () => {
    f.paper.bodies = PAPER_BODIES.filter((n) => n !== "MEXICAN FLAG");
    expect(await start()).toMatchObject({ ok: false, code: "style_unavailable" });
    expect(f.paper.dryRunCalls).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.text).toContain('body "MEXICAN FLAG"');
  });

  it("Paper's list spells a body differently (case, spaces, punctuation): still the same body", async () => {
    f.paper.bodies = ["grad", "Mexican-Flag", "PinkUnicorn", "white_unicorn"];
    expect((await start()).ok).toBe(true);
  });
});
