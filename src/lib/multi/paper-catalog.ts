import { alertStaff } from "./alert";
import { paperSkuFor } from "./checkout";
import { paper, type PaperCatalog } from "./paper";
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

/** Must a FedEx piñata carry a phone? Unknown (catalog unreadable) = yes. */
export const fedexNeedsPhone = (cat: PaperCatalog | null) => cat?.fedexNeedsRecipientPhone !== false;

/** The hub sells a body Paper doesn't know: tell staff (once a day per body). */
export async function bodyMismatchAlert(styleName: string, bodyStyle: string, paperBodies: string[]): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await alertStaff(`ma-paper-body-${bodyKey(bodyStyle)}-${day}`.slice(0, 120), "Group orders: the hub sells a body Paper doesn't know", [
    `A buyer chose a ${styleName} piñata (body "${bodyStyle}"). The hub's catalog offers it, but Paper's catalog doesn't list it.`,
    `Paper knows: ${paperBodies.join(", ").slice(0, 500)}.`,
    "Nothing was charged; the buyer was asked to remove it. Add the body in Paper (Settings), or take it off the hub, so the two agree.",
  ]);
}

/**
 * For the cart page: whether to ask the buyer for a phone, and — when Paper's
 * catalog could be read — a plain problem on each piñata whose body Paper
 * doesn't know (the quote is then not payable, and staff are told).
 * Changes `quote` in place.
 */
export async function paperBodyProblems(quote: CartQuote, gifts: GiftInput[]): Promise<{ fedexNeedsPhone: boolean }> {
  const cat = await paperCatalog();
  if (cat) {
    for (const g of quote.gifts) {
      const input = gifts.find((x) => x?.id === g.id);
      if (!input || typeof input.styleId !== "string") continue;
      const { bodyStyle } = paperSkuFor(input.styleId);
      if (paperKnowsBody(cat, bodyStyle)) continue;
      g.problems.push({ code: "style_unavailable", message: "This piñata can't be ordered just now — remove it or choose another body style." });
      g.taxCents = null;
      g.totalCents = null;
      quote.ready = false;
      quote.taxCents = null;
      quote.totalCents = null;
      await bodyMismatchAlert(String(input.styleName ?? input.styleId), bodyStyle, cat.bodies);
    }
  }
  return { fedexNeedsPhone: fedexNeedsPhone(cat) };
}
