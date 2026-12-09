import { createHash, randomBytes } from "node:crypto";
import { addressKey, formatAddress, type CartLine } from "../flow";
import type { AttributeInput } from "../order-core";
import { releaseCart, startMultiCheckout } from "./checkout";
import { multiBackendReady } from "./config";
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
  /** Record the checkout for the comparison, once Shopify's draft exists. */
  commit?: () => Promise<void>;
};

const UNTOUCHED: SingleRouting = { handled: null, attributes: [], cookies: [] };

/**
 * "Shopify only": a checkout that must never be drawn for the Stripe share.
 * The ordering connector (branch feat/ordering-mcp) calls this route
 * in-process with no cookies and its tools only know Shopify drafts, so its
 * checkouts are today's checkout whatever the share says. It already sends
 * `source: "mcp"`; any caller can also send `payPath: "shopify"`. Both only
 * opt OUT of the share (a browser that sends them just gets Shopify), so
 * nothing needs to trust them.
 */
export function shopifyOnly(body: Record<string, unknown> | null | undefined): boolean {
  return body?.payPath === "shopify" || body?.source === "mcp";
}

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
      `insert into builder_pay_checkouts (id, at, draw, share_bp, assigned, path, reason, cart_id, host, flow, visitor)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [row.id, nowIso(), row.a.draw, row.a.shareBp, row.a.assigned, row.path, row.reason?.slice(0, 80) ?? null,
        row.cartId, row.host || "unknown-host", row.flow, row.a.visitor],
    );
  } catch (e) {
    // The comparison loses one row; the buyer's checkout goes on.
    console.error(`single share: couldn't record a checkout: ${e instanceof Error ? e.message : e}`);
  }
}

/** A promise that gives up after `ms` (the work itself goes on). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<typeof TIMED_OUT>((resolve) => {
      t = setTimeout(() => resolve(TIMED_OUT), ms);
    }),
  ]);
}
const TIMED_OUT = Symbol("timed out");
/** The Stripe attempt's share of the checkout's time: past it, the cart
 *  goes to Shopify while there is still time for Shopify's own work (the
 *  browser gives up at 45 seconds, the route at 60). */
const STRIPE_BUDGET_MS = 20_000;
/** Reading the kill switch: slower than this counts as killed. */
const SWITCH_READ_MS = 3_000;

/** Close a Stripe cart this attempt made but won't use (it failed part-way,
 *  or answered after the cart went to Shopify): no page may stay payable. */
async function closeUnused(db: Db, clientKey: string): Promise<void> {
  try {
    const c = await db.query<{ token: string; status: string }>(`select token, status from builder_multi_carts where client_key = $1`, [clientKey]);
    const cart = c.rows[0];
    if (cart && cart.status === "awaiting_payment") await releaseCart(db, cart.token);
  } catch (e) {
    console.error(`single share: couldn't close an unused Stripe cart: ${e instanceof Error ? e.message : e}`);
  }
}

export async function routeSingle(req: Request, body: Record<string, unknown>): Promise<SingleRouting> {
  // A Stripe page this checkout replaces is closed FIRST — whatever the
  // share setting says now (it may have been switched off or killed since
  // that page opened): the buyer must never have two pages that can both
  // take money. (Only a cart that came from the Stripe path carries such
  // an id, so today's checkout never gets here.)
  const replacesToken = tokenFromPendingId((body?.supersedes as Record<string, unknown> | undefined)?.draftOrderId);
  let db: Db | null = null;
  if (replacesToken && multiBackendReady()) {
    const unsure = json({ error: "We couldn't update your earlier payment page — nothing was charged. Please try again in a minute." }, 503, []);
    try {
      db = await getDb();
      const r = await withTimeout(releaseCart(db, replacesToken), SWITCH_READ_MS * 3);
      if (r === TIMED_OUT) return { handled: unsure, attributes: [], cookies: [] };
      // Paid a moment ago in another tab: that order stands, and this
      // checkout is a new one (as on Shopify's path). Anything else unclear
      // stops here.
      if (!r.ok && r.code !== "already_paid") return { handled: json({ error: r.error }, r.status, []), attributes: [], cookies: [] };
    } catch (e) {
      console.error(`single share: couldn't close the replaced Stripe page: ${e instanceof Error ? e.message : e}`);
      return { handled: unsure, attributes: [], cookies: [] };
    }
  }

  // After the replaced page is closed (a "Shopify only" checkout must still
  // never leave a payable Stripe page behind), before any draw or cookie.
  if (shopifyOnly(body)) return UNTOUCHED;
  if (!shareConfigured()) return UNTOUCHED;
  try {
    db ??= await getDb();
  } catch (e) {
    console.error(`single share: no database, everyone to Shopify: ${e instanceof Error ? e.message : e}`);
    return UNTOUCHED;
  }
  const killed = await withTimeout(killedByStaff(db), SWITCH_READ_MS);
  if (killed === TIMED_OUT || killed) return UNTOUCHED;

  const a = assign(req.headers.get("cookie"));
  const info = requestInfo(req, body?.previewVariant);
  const id = newId("pc");
  const cookies = [...a.setCookies];
  let reason: string | null = null;
  // Only carts of exactly one piñata are compared, and only they may go to
  // Stripe; anything bigger is today's checkout (with no attributes).
  const blocked = singleBlocker(body);
  const isSingle = blocked !== "not_one_line" && blocked !== "not_one_piece";

  if (isSingle && a.assigned === "stripe") {
    reason = a.cameBack ? "came_back" : blocked;
    if (!reason) {
      const line = (body.lines as CartLine[])[0];
      const clientKey = `single-${randomBytes(18).toString("base64url")}`;
      const attempt = startMultiCheckout(
        db,
        {
          gifts: [giftFromLine(line)],
          email: typeof body.email === "string" ? body.email : "",
          clientKey,
          expectedTotalCents: 0,
          discountCodes: Array.isArray(body.discountCodes) ? body.discountCodes : body.discountCode != null ? [body.discountCode] : [],
          clientIp: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "",
          clientUa: req.headers.get("user-agent") ?? "",
          analytics: body.analytics,
          ...info,
        },
        { single: { draw: a.draw } },
      );
      try {
        const r = await withTimeout(attempt, STRIPE_BUDGET_MS);
        if (r === TIMED_OUT) {
          // Too slow (Paper or Stripe Tax dragging): Shopify now, and the
          // page this attempt may still open is closed as soon as it exists.
          const dbNow = db;
          void attempt.then(() => closeUnused(dbNow, clientKey)).catch(() => {});
          reason = "stripe_slow";
        } else if (r.ok) {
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
        } else {
          reason = `stripe_${r.code}`.slice(0, 80);
          await closeUnused(db, clientKey);
        }
      } catch (e) {
        console.error(`single share: the Stripe path failed, sending the cart to Shopify: ${e instanceof Error ? e.stack ?? e.message : e}`);
        reason = "stripe_error";
        await closeUnused(db, clientKey);
      }
    }
  }

  if (!isSingle) return { handled: null, attributes: [], cookies };
  // The "came back from Stripe" note has done its job.
  if (a.cameBack) cookies.push(clearBackCookie());
  const dbNow = db;
  return {
    handled: null,
    attributes: [
      { key: "_payPath", value: "shopify" },
      { key: "_payAssigned", value: a.assigned },
      { key: "_payCheckout", value: id },
    ],
    cookies,
    // counted once Shopify's draft exists (a refused cart isn't a checkout)
    commit: () => record(dbNow, { id, a, path: "shopify", reason, cartId: null, host: info.reqHost, flow: info.flow }),
  };
}
