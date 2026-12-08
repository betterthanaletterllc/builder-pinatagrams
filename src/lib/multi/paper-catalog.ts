import { alertStaff } from "./alert";
import { paperSkuFor } from "./checkout";
import { paper, type PaperCatalog } from "./paper";
import { skuNamesBody } from "./paper-contract";
import type { CartQuote, GiftInput } from "./types";

/**
 * Paper's catalog, kept as long as Paper says (at most five minutes) — per
 * server instance. null = Paper couldn't be asked just now; every caller
 * then takes the safe reading (ask for the phone; leave the body check to
 * the dry run and to Paper itself).
 */
let kept: { at: number; cat: PaperCatalog } | null = null;

export async function paperCatalog(now = Date.now()): Promise<PaperCatalog | null> {
  if (kept && now - kept.at < kept.cat.cacheSeconds * 1000) return kept.cat;
  try {
    const cat = await paper().catalog();
    kept = { at: now, cat };
    return cat;
  } catch (e) {
    console.error(`multi: couldn't read Paper's catalog: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

export function forgetPaperCatalog(): void {
  kept = null;
}

/** Bodies are compared on letters and digits only ("pink unicorn" =
 *  "PINK-UNICORN" = "Pink_Unicorn"), as Paper compares them. */
export const bodyKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Does Paper know this body? */
export const paperKnowsBody = (cat: PaperCatalog, bodyStyle: string) =>
  cat.bodies.some((b) => bodyKey(b) === bodyKey(bodyStyle));

/**
 * The owner's rule (2026-12-08): nobody is ever asked for a phone. FedEx
 * labels carry the company number Paper holds (Settings → Buying labels).
 * FedEx is offered only when Paper's catalog says that number is set:
 *   "no_number"  — the catalog says a FedEx piñata needs the recipient's phone;
 *   "no_catalog" — the catalog can't be read, so nobody can say.
 * Either way FedEx is refused before payment (USPS offered) and staff are told.
 */
export function fedexOff(cat: PaperCatalog | null): null | "no_number" | "no_catalog" {
  if (!cat) return "no_catalog";
  return cat.fedexNeedsRecipientPhone ? "no_number" : null;
}

/** What the buyer is told when FedEx can't be used. */
export const fedexUnavailableText = (uspsOffered: boolean) =>
  uspsOffered
    ? "FedEx delivery isn't available just now — choose USPS for this piñata, or try again later."
    : "FedEx delivery isn't available just now — please try again later.";

/** Paper has no company number for FedEx labels: FedEx still goes (Paper
 *  labels it as it does a Shopify order), but the owner wants that number on
 *  every label — tell staff (once a day). */
export async function fedexLabelPhoneAlert(cat: PaperCatalog | null): Promise<void> {
  if (cat?.fedexLabelPhone !== "shipstation") return;
  const day = new Date().toISOString().slice(0, 10);
  await alertStaff(`ma-paper-fedex-labelphone-${day}`, "Group orders: Paper's FedEx label phone isn't set", [
    "Paper's catalog says FedEx labels without a recipient phone carry no company number.",
    "Group orders still go by FedEx. To put the company's number on those labels, set it in Paper: Settings → Buying labels → \"Phone on a FedEx label when the recipient has none\".",
  ]);
}

/** FedEx is off for group orders, and why (once a day per reason). */
export async function fedexOffAlert(why: "no_number" | "no_catalog"): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  if (why === "no_number") {
    await alertStaff(`ma-paper-fedex-phone-${day}`, "Group orders: FedEx is off — Paper's FedEx label number isn't set", [
      "Paper's catalog says a FedEx piñata needs the recipient's phone number, which means Paper has no number of its own to put on FedEx labels.",
      "Group orders refuse FedEx until it is set (buyers are offered USPS). Set it in Paper: Settings → Buying labels → \"Phone on a FedEx label when the recipient has none\".",
    ]);
  } else {
    await alertStaff(`ma-paper-catalog-down-${day}`, "Group orders: FedEx is off — Paper's catalog can't be read", [
      "The builder couldn't read Paper's catalog (GET /api/intake/catalog), so it can't tell whether Paper has its number for FedEx labels.",
      "Group orders refuse FedEx until the catalog answers again (buyers are offered USPS). Check that Paper is up and its intake is switched on.",
    ]);
  }
}

/**
 * Would Paper take this piñata's body? Two of Paper's rules ("SKU and body
 * style"; "Which bodies Paper takes"):
 *   "sku_mismatch" — the hub's name for the style and its SKU name different
 *                    bodies (no bodyStyle can satisfy both: Paper's list is
 *                    the names, and the SKU must name the same body);
 *   "unknown"      — Paper's list (the catalog, when read) lacks the name.
 */
export function bodyProblem(cat: PaperCatalog | null, sku: string, bodyStyle: string): null | "sku_mismatch" | "unknown" {
  if (!skuNamesBody(sku, bodyStyle)) return "sku_mismatch";
  if (cat && !paperKnowsBody(cat, bodyStyle)) return "unknown";
  return null;
}

/** Staff, once a day per body: the hub and Paper disagree about it. */
export async function bodyProblemAlert(
  why: "sku_mismatch" | "unknown",
  sku: string,
  bodyStyle: string,
  paperBodies: string[] | null,
): Promise<void> {
  if (why === "unknown") return bodyMismatchAlert(bodyStyle, paperBodies ?? []);
  const day = new Date().toISOString().slice(0, 10);
  await alertStaff(`ma-paper-skuname-${bodyKey(bodyStyle)}-${day}`.slice(0, 120), "Group orders: a body's name and SKU disagree", [
    `The hub calls a body "${bodyStyle}", but its SKU is ${sku}. Paper names bodies by the hub's name and requires the SKU to name the same body, so it would refuse this piñata.`,
    "Nothing was charged; the buyer was asked to remove it. Make the hub's name and SKU name the same body (letters and digits are compared; spaces, hyphens and case are not).",
  ]);
}

/** The hub sells a body Paper doesn't know: tell staff (once a day per body). */
export async function bodyMismatchAlert(bodyStyle: string, paperBodies: string[]): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await alertStaff(`ma-paper-body-${bodyKey(bodyStyle)}-${day}`.slice(0, 120), "Group orders: the hub sells a body Paper doesn't know", [
    `A buyer chose a piñata with the body "${bodyStyle}". The hub's catalog offers it, but Paper's catalog doesn't list it.`,
    `Paper knows: ${paperBodies.join(", ").slice(0, 500)}.`,
    "Nothing was charged; the buyer was asked to remove it. Add the body in Paper (Settings), or take it off the hub, so the two agree.",
  ]);
}

/**
 * For the cart page: a plain problem on each piñata Paper couldn't take as
 * it stands — FedEx while FedEx is off (fedexOff), or a body Paper doesn't
 * know. The quote is then not payable, and staff are told. Changes `quote`
 * in place.
 */
export async function paperCartProblems(
  quote: CartQuote,
  gifts: GiftInput[],
  ctx: { uspsOffered: boolean; styleById: Map<string, { sku?: unknown }> },
): Promise<void> {
  const cat = await paperCatalog();
  const noFedex = fedexOff(cat);
  const uspsOffered = ctx.uspsOffered;
  let alerted = false;
  let bodyAlerted = false;
  for (const g of quote.gifts) {
    // Only piñatas that priced: their body is one the hub offers today, so
    // nothing a visitor makes up reaches a staff alert (and a saved cart
    // with a retired style is that piñata's own problem, not a mismatch).
    if (g.problems.length > 0) continue;
    const input = gifts.find((x) => x?.id === g.id);
    if (!input || typeof input.styleId !== "string") continue;
    const add = (code: string, message: string) => {
      g.problems.push({ code, message });
      g.taxCents = null;
      g.totalCents = null;
      quote.ready = false;
      quote.taxCents = null;
      quote.totalCents = null;
    };
    const { sku, bodyStyle } = paperSkuFor(input.styleId, ctx.styleById.get(input.styleId));
    const why = bodyProblem(cat, sku, bodyStyle);
    if (why) {
      add("style_unavailable", "This piñata can't be ordered just now — remove it or choose another body style.");
      // one alert per request at most (each body's is once a day anyway)
      if (!bodyAlerted) await bodyProblemAlert(why, sku, bodyStyle, cat?.bodies ?? null);
      bodyAlerted = true;
    }
    // (a piñata already switched to Priority travels USPS: g.carrier)
    if (noFedex && g.carrier === "fedex") {
      add("carrier_unavailable", fedexUnavailableText(uspsOffered));
      if (!alerted) await fedexOffAlert(noFedex);
      alerted = true;
    }
  }
}
