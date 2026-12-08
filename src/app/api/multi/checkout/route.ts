import { NextResponse } from "next/server";
import { startMultiCheckout } from "@/lib/multi/checkout";
import { multiEnabled } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { requestInfo } from "@/lib/multi/http";
import type { GiftInput } from "@/lib/multi/types";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * "Pay" on a several-recipient cart: checks and prices everything again,
 * saves the cart, and answers with the Stripe payment page to go to
 * (lib/multi/checkout has the full story). Nothing is sent to Paper until
 * Stripe says the payment succeeded.
 *
 * Off (404) unless MULTI_ADDRESS_CHECKOUT is on and fully set up.
 */
export async function POST(req: Request) {
  if (!multiEnabled()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`multi-checkout:${clientIp(req)}`, 6, 60_000)) {
    return NextResponse.json(
      { error: "Too many checkout attempts — give it a minute and try again." },
      { status: 429 },
    );
  }
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "We couldn't read your cart — refresh the page and try again." }, { status: 400 });
  }
  try {
    const result = await startMultiCheckout(await getDb(), {
      gifts: body?.gifts as GiftInput[],
      email: String(body?.email ?? ""),
      clientKey: String(body?.clientKey ?? ""),
      expectedTotalCents: Number(body?.expectedTotalCents),
      replacesToken: typeof body?.replacesToken === "string" ? body.replacesToken : null,
      discountCodes: body?.discountCodes,
      phone: body?.phone,
      analytics: body?.analytics,
      ...requestInfo(req, body?.previewVariant),
    });
    if (result.ok) return NextResponse.json({ url: result.url, token: result.token, ref: result.ref });
    const { status, ...rest } = result;
    return NextResponse.json(rest, { status });
  } catch (e) {
    console.error(`multi checkout failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
    return NextResponse.json(
      { error: "We couldn't start your payment just now — nothing was charged. Please try again in a minute." },
      { status: 500 },
    );
  }
}
