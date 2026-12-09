import { releaseCart } from "@/lib/multi/checkout";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { requestInfo } from "@/lib/multi/http";
import { backCookie } from "@/lib/multi/single-share";
import { cartByToken } from "@/lib/multi/store";
import { clientIp, rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Where Stripe's back arrow goes for a single piñata (lib/multi/
 * single-share): close that payment page, so it can't also be paid, note
 * that this buyer came back (their next checkout opens Shopify's page,
 * where gift cards, Shop Pay and PayPal work), and go to their cart. The
 * cart page then finds the order "gone" and puts the piñata back.
 *
 * Only a single cart's token does anything; anything else is the site's
 * plain 404 (so with the feature off this address shows nothing). If the
 * page can't be closed for sure, the buyer still lands on the cart: its
 * pending order stays, and the next checkout closes the page or stops
 * (lib/multi/single-checkout).
 */
export async function GET(req: Request) {
  const { origin } = requestInfo(req, null);
  const to = new Headers({ Location: `${origin}/cart`, "Cache-Control": "no-store" });
  const notFound = () => new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain" } });
  const token = new URL(req.url).searchParams.get("c") ?? "";
  if (!multiBackendReady() || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return notFound();
  if (!rateLimit(`single-back:${clientIp(req)}`, 20, 60_000)) return new Response(null, { status: 303, headers: to });
  try {
    const db = await getDb();
    const cart = await cartByToken(db, token);
    if (cart?.kind !== "single") return notFound();
    if (cart.status === "awaiting_payment") {
      const r = await releaseCart(db, token);
      if (r.ok) to.append("Set-Cookie", backCookie());
      else if (r.code === "already_paid") to.set("Location", `${origin}/send/thanks?c=${cart.token}`);
    } else if (cart.status === "paid") {
      to.set("Location", `${origin}/send/thanks?c=${cart.token}`);
    }
  } catch (e) {
    console.error(`single back: ${e instanceof Error ? e.message : e}`);
  }
  return new Response(null, { status: 303, headers: to });
}
