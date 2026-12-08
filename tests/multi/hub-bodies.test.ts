import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { paperSkuFor, startMultiCheckout } from "@/lib/multi/checkout";
import type { Db } from "@/lib/multi/db";
import { intakeProblem, skuNamesBody, unitProblem } from "@/lib/multi/paper-contract";
import { loadWorld, quoteCart } from "@/lib/multi/quote";
import { freshGiftTax } from "@/lib/multi/tax";
import type { GiftInput } from "@/lib/multi/types";
import { ADDRESS_B, NOW } from "../helpers/fixtures";
import { clientKey, freshDb, gift, install, wipe, type Fakes } from "../helpers/multi";

/**
 * One catalog (the owner's decision): the hub's bodyStyles[] carries each
 * body's `name` and its store `sku`, and Paper's list of bodies is those
 * same names, compared on letters only. So a unit's bodyStyle is the hub's
 * NAME for that style id — never worked out from the id or the SKU (an id
 * like "grad" need not match its name).
 *
 * HUB_STYLES has the shape of the live catalog's style list (id, name, sku,
 * inventory, inStock, pictures). The entries are made up: ids that don't
 * spell their names, and names that agree with their SKUs, as Paper requires
 * (its rule 1: the SKU must name the body bodyStyle names).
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
  { id: "grad", name: "Graduation Cap", sku: "CUSTOM-GRADUATION CAP", inventory: 12, inStock: true, ...pic("grad") },
  { id: "mexican-flag", name: "Mexican Flag", sku: "CUSTOM-MEXICAN FLAG", inventory: 8, inStock: true, ...pic("mexican-flag") },
  { id: "pink-uni", name: "Pink Unicorn", sku: "CUSTOM-PINK UNICORN", inventory: 25, inStock: true, ...pic("pink-uni") },
  // not deployed yet on the hub: no sku (the builder's old spelling is the fallback)
  { id: "white-uni", name: "White Unicorn", inventory: 5, inStock: true, ...pic("white-uni") },
];
const NAMES = HUB_STYLES.map((s) => s.name);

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
  f.paper.bodies = NAMES;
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
  it("the body is the hub's name; the SKU is the hub's sku (or the old spelling where it has none); both pass Paper's rules", () => {
    for (const s of HUB_STYLES) {
      const { sku, bodyStyle } = paperSkuFor(s.id, s);
      expect(bodyStyle, s.id).toBe(s.name);
      expect(sku, s.id).toBe(s.sku ?? "CUSTOM-WHITE UNICORN");
      expect(skuNamesBody(sku, bodyStyle), s.id).toBe(true);
      expect(unitProblem({ ...BASE_UNIT, sku, bodyStyle }, "units[0]", undefined, { bodies: NAMES }), s.id).toBeNull();
    }
    // an id that doesn't spell its name is still named by its name
    expect(paperSkuFor("grad", HUB_STYLES[1]).bodyStyle).toBe("Graduation Cap");
    // a name Paper's list doesn't hold is refused on the SKU, as Paper refuses it
    expect(unitProblem({ ...BASE_UNIT, ...paperSkuFor("grad", HUB_STYLES[1]) }, "units[0]", undefined, { bodies: ["Googly"] })?.field).toBe("units[0].sku");
  });
});

describe("Paper's dry run over several bodies", () => {
  const cart: GiftInput[] = [
    gift({ id: "a", styleId: "grad", styleName: "Graduation Cap" }),
    gift({ id: "b", styleId: "mexican-flag", styleName: "Mexican Flag", address: ADDRESS_B }),
    gift({ id: "c", styleId: "pink-uni", styleName: "Pink Unicorn" }),
    gift({ id: "d", styleId: "white-uni", styleName: "White Unicorn", address: ADDRESS_B }),
  ];
  const total = async () => {
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(cart, w, freshGiftTax);
    if (!quote.ready || quote.totalCents === null) throw new Error(JSON.stringify(quote.gifts.map((g) => g.problems)));
    return quote.totalCents;
  };
  const start = async () =>
    startMultiCheckout(db, {
      gifts: cart,
      email: "buyer@example.com",
      clientKey: clientKey(),
      expectedTotalCents: await total(),
      reqHost: HOST,
      origin: `https://${HOST}`,
      flow: "v2",
      previewVariant: null,
    });

  it("four bodies, named by the hub: Paper's dry run takes them, and the payment page opens", async () => {
    const r = await start();
    if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
    expect(f.paper.dryRunCalls).toHaveLength(1);
    const body = f.paper.dryRunCalls[0];
    expect(body.units.map((u) => [u.bodyStyle, u.sku])).toEqual([
      ["Graduation Cap", "CUSTOM-GRADUATION CAP"],
      ["Mexican Flag", "CUSTOM-MEXICAN FLAG"],
      ["Pink Unicorn", "CUSTOM-PINK UNICORN"],
      ["White Unicorn", "CUSTOM-WHITE UNICORN"],
    ]);
    expect(intakeProblem(body, { today: "2026-12-08", nowMs: NOW.getTime(), fedexNeedsPhone: false, bodies: NAMES })).toBeNull();
    expect(f.stripe.sessions.size).toBe(1);
  });

  it("Paper's list lacks one of them: refused before the dry run, nothing charged, staff told which", async () => {
    f.paper.bodies = NAMES.filter((n) => n !== "Mexican Flag");
    expect(await start()).toMatchObject({ ok: false, code: "style_unavailable" });
    expect(f.paper.dryRunCalls).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].mail.text).toContain('body "Mexican Flag"');
  });

  it("a hub name that names another body than its SKU (\"Pink Uni\" for CUSTOM-PINK UNICORN): Paper would refuse it, so it is refused before payment and staff are told", async () => {
    f.hub.bodyStyles = HUB_STYLES.map((s) => (s.id === "pink-uni" ? { ...s, name: "Pink Uni" } : s));
    f.paper.bodies = [...NAMES, "Pink Uni"];
    const gifts = [gift({ id: "a" }), gift({ id: "b", styleId: "pink-uni", styleName: "Pink Uni", address: ADDRESS_B })];
    const w = await loadWorld(HOST, null);
    if ("error" in w) throw new Error(w.error);
    const { quote } = await quoteCart(gifts, w, freshGiftTax);
    const r = await startMultiCheckout(db, {
      gifts,
      email: "buyer@example.com",
      clientKey: clientKey(),
      expectedTotalCents: quote.totalCents!,
      reqHost: HOST,
      origin: `https://${HOST}`,
      flow: "v2",
      previewVariant: null,
    });
    expect(r).toMatchObject({ ok: false, code: "style_unavailable" });
    expect(f.paper.dryRunCalls).toHaveLength(0);
    expect(f.stripe.sessions.size).toBe(0);
    const alerts = f.mail.sent.filter((m) => m.to === "owner@example.com");
    expect(alerts.map((a) => a.mail.subject)).toEqual(["Group orders: a body's name and SKU disagree"]);
    expect(alerts[0].mail.text).toContain('calls a body "Pink Uni", but its SKU is CUSTOM-PINK UNICORN');
  });

  it("Paper's list spells a name differently (case, spaces, punctuation): still the same body", async () => {
    f.paper.bodies = ["GRADUATION-CAP", "mexican_flag", "PinkUnicorn", "white unicorn"];
    expect((await start()).ok).toBe(true);
  });
});
