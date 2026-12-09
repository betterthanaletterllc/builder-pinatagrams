import { createHash, randomBytes } from "node:crypto";
import { addressKey, formatAddress, type CartLine } from "../flow";
import type { AttributeInput } from "../order-core";
import { releaseCart, startMultiCheckout } from "./checkout";
import { getDb, type Db } from "./db";
import { requestInfo } from "./http";
import {
  assign,
  clearBackCookie,
  killedByStaff,
  shareConfigured,
  singleBlocker,
  STRIPE_PENDING_PREFIX,
  tokenFromPendingId,
  type Assignment,
} from "./single-share";
import { newId, nowIso } from "./store";
import type { GiftInput } from "./types";

/**
 * The regular checkout's first step while the share setting is on
 * (lib/multi/single-share): decide this visitor's path, and either open
 * Stripe's page for a one-piñata cart or hand the cart on to the Shopify
 * checkout with a few order attributes that say which path it took.
 *
 * With the setting off (or killed) nothing here runs beyond one look at
 * the environment: `handled` is null, there are no attributes and no
 * cookies, and the Shopify checkout is byte-for-byte what it was.
 */

export type SingleRouting = {
  /** The whole answer when the cart went to Stripe (or must stop). */
  handled: Response | null;
  /** Order attributes for the Shopify draft (empty when off). */
  attributes: AttributeInput[];
  /** Set-Cookie values to add to the Shopify checkout's answer. */
  cookies: string[];
};

const UNTOUCHED: SingleRouting = { handled: null, attributes: [], cookies: [] };

/** The Stripe path's piñata, from the cart line the browser sent. */
export function giftFromLine(l: CartLine): GiftInput {
  return {
    id: String(l.id ?? ""),
    styleId: String(l.styleId ?? ""),
    styleName: typeof l.styleName === "string" ? l.styleName : undefined,
    graphic: l.graphic,
    message: typeof l.message === "string" ? l.message : "",
    filling: String(l.filling ?? ""),
    addons: Array.isArray(l.addons) ? l.addons : [],
    deliveryDate: String(l.deliveryDate ?? ""),
    carrier: l.carrier === "usps" ? "usps" : "fedex",
    ...(l.guaranteed ? { guaranteed: true } : {}),
    address: l.address,
  };
}

function json(body: unknown, status: number, cookies: string[]): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

async function record(
  db: Db,
  row: {
    id: string;
    a: Assignment;
    path: "stripe" | "shopify";
    reason: string | null;
    cartId: string | null;
    host: string;
    flow: string;
  },
): Promise<void> {
  try {
    await db.query(
      `insert into builder_pay_checkouts (id, at, draw, share_bp, assigned, path, reason, cart_id, host, flow)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [row.id, nowIso(), row.a.draw, row.a.shareBp, row.a.assigned, row.path, row.reason?.slice(0, 80) ?? null,
        row.cartId, row.host || "unknown-host", row.flow],
    );
  } catch (e) {
    // The comparison loses one row; the buyer's checkout goes on.
    console.error(`single share: couldn't record a checkout: ${e instanceof Error ? e.message : e}`);
  }
}

export async function routeSingle(req: Request, body: Record<string, unknown>): Promise<SingleRouting> {
  if (!shareConfigured()) return UNTOUCHED;
  let db: Db;
  try {
    db = await getDb();
  } catch (e) {
    console.error(`single share: no database, everyone to Shopify: ${e instanceof Error ? e.message : e}`);
    return UNTOUCHED;
  }
  if (await killedByStaff(db)) return UNTOUCHED;

  const a = assign(req.headers.get("cookie"));
  const info = requestInfo(req, body?.previewVariant);
  const id = newId("pc");
  const cookies = [...a.setCookies];
  const replacesToken = tokenFromPendingId((body?.supersedes as Record<string, unknown> | undefined)?.draftOrderId);
  let reason: string | null = null;
  // Only carts of exactly one piñata are compared, and only they may go to
  // Stripe; anything bigger is today's checkout (with no attributes).
  const blocked = singleBlocker(body);
  const isSingle = blocked !== "not_one_line" && blocked !== "not_one_piece";

  if (isSingle && a.assigned === "stripe") {
    reason = a.cameBack ? "came_back" : blocked;
    if (!reason) {
      const line = (body.lines as CartLine[])[0];
      try {
        const r = await startMultiCheckout(
          db,
          {
            gifts: [giftFromLine(line)],
            email: typeof body.email === "string" ? body.email : "",
            clientKey: `single-${randomBytes(18).toString("base64url")}`,
            expectedTotalCents: 0,
            replacesToken,
            discountCodes: Array.isArray(body.discountCodes) ? body.discountCodes : body.discountCode != null ? [body.discountCode] : [],
            clientIp: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "",
            clientUa: req.headers.get("user-agent") ?? "",
            analytics: body.analytics,
            ...info,
          },
          { single: { draw: a.draw } },
        );
        if (r.ok) {
          const cart = await db.query<{ id: string }>(`select id from builder_multi_carts where token = $1`, [r.token]);
          await record(db, { id, a, path: "stripe", reason: null, cartId: cart.rows[0]?.id ?? null, host: info.reqHost, flow: info.flow });
          // The same answer the Shopify checkout gives, so the page records a
          // pending order and goes to the payment page exactly as it does
          // for a draft (/api/order-status knows the "stripe:" ids).
          return {
            handled: json(
              {
                dryRun: false,
                payPath: "stripe",
                orders: [
                  {
                    groupKey: addressKey(line.address),
                    shipTo: formatAddress(line.address),
                    draftOrderId: `${STRIPE_PENDING_PREFIX}${r.token}`,
                    invoiceUrl: r.url,
                    invoiceSent: false,
                    nonce: createHash("sha256").update(r.token).digest("hex").slice(0, 32),
                  },
                ],
              },
              200,
              cookies,
            ),
            attributes: [],
            cookies: [],
          };
        }
        if (r.code === "already_paid") {
          // The Stripe page this checkout replaces was paid a moment ago.
          return { handled: json({ error: r.error }, 409, cookies), attributes: [], cookies: [] };
        }
        reason = `stripe_${r.code}`.slice(0, 80);
      } catch (e) {
        console.error(`single share: the Stripe path failed, sending the cart to Shopify: ${e instanceof Error ? e.stack ?? e.message : e}`);
        reason = "stripe_error";
      }
    }
  }

  // To Shopify. A Stripe page this checkout replaces is closed first: the
  // buyer must never have two pages that can both take money.
  if (replacesToken) {
    const stop = await releaseCart(db, replacesToken).catch(() => ({
      ok: false as const,
      status: 502,
      code: "payment_unavailable",
      error: "We couldn't update your earlier payment page — nothing was charged. Please try again in a minute.",
    }));
    if (!stop.ok) return { handled: json({ error: stop.error }, stop.status, cookies), attributes: [], cookies: [] };
  }
  if (!isSingle) return { handled: null, attributes: [], cookies };
  // The "came back from Stripe" note has done its job.
  if (a.cameBack) cookies.push(clearBackCookie());
  await record(db, { id, a, path: "shopify", reason, cartId: null, host: info.reqHost, flow: info.flow });
  return {
    handled: null,
    attributes: [
      { key: "_payPath", value: "shopify" },
      { key: "_payAssigned", value: a.assigned },
      { key: "_payCheckout", value: id },
    ],
    cookies,
  };
}
