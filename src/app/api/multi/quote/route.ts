import { NextResponse } from "next/server";
import { multiEnabled } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { cleanCodes, describeCodes } from "@/lib/multi/discount";
import { requestInfo } from "@/lib/multi/http";
import { paperBodyProblems } from "@/lib/multi/paper-catalog";
import { giftsProblem, loadWorld, quoteCart, TaxUnavailable } from "@/lib/multi/quote";
import { quotedGiftTax } from "@/lib/multi/tax";
import type { GiftInput } from "@/lib/multi/types";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Price a several-recipient cart for the cart page: every piñata checked
 * and priced from the hub exactly as checkout prices it, discount codes
 * taken off, plus sales tax per delivery address once every piñata is
 * complete. The browser sends a
 * selection, never a price. Creates nothing anywhere.
 *
 * Off (404) unless MULTI_ADDRESS_CHECKOUT is on and fully set up.
 */
export async function POST(req: Request) {
  if (!multiEnabled()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  // Each priced cart can cost Stripe Tax calls — keep loops out.
  if (!rateLimit(`multi-quote:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests — give it a minute." }, { status: 429 });
  }
  let body: { gifts?: unknown; previewVariant?: unknown; discountCodes?: unknown; email?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "We couldn't read your cart — refresh the page and try again." }, { status: 400 });
  }
  const bad = giftsProblem(body?.gifts);
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  const info = requestInfo(req, body?.previewVariant);
  const world = await loadWorld(info.reqHost, info.previewVariant);
  if ("error" in world) return NextResponse.json({ error: world.error }, { status: world.status });
  const sent = cleanCodes(body?.discountCodes);
  try {
    const db = await getDb();
    // What each code is worth, asked from the hub now (and checked against
    // the builder's own record of uses).
    // No email here on purpose: what a code does on this page must not
    // depend on (and so reveal) whose email it is. Per-customer limits are
    // checked at Pay.
    const described = await describeCodes(sent, { db });
    const codes = { sent, described };
    try {
      const visitor = clientIp(req);
      const { quote } = await quoteCart(
        body.gifts as GiftInput[],
        world,
        (r) => quotedGiftTax(db, r, Date.now(), { visitor }),
        codes,
      );
      const paper = await paperBodyProblems(quote, body.gifts as GiftInput[]);
      return NextResponse.json({ quote, fedexNeedsPhone: paper.fedexNeedsPhone });
    } catch (e) {
      if (!(e instanceof TaxUnavailable)) throw e;
      console.error(`multi quote: tax unavailable: ${e.message}`);
      // Still show the prices; say plainly that tax is missing. Payment
      // stays closed until it can be worked out.
      const { quote } = await quoteCart(body.gifts as GiftInput[], world, null, codes);
      const paper = await paperBodyProblems(quote, body.gifts as GiftInput[]);
      return NextResponse.json({
        quote,
        fedexNeedsPhone: paper.fedexNeedsPhone,
        taxError: "Sales tax couldn't be worked out just now — try again in a minute.",
      });
    }
  } catch (e) {
    console.error(`multi quote failed: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "Something went wrong pricing your cart — please try again." }, { status: 500 });
  }
}
