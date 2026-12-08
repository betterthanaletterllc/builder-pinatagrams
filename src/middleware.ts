import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  FLOW_COOKIE,
  FLOW_HEADER,
  VARIANT_COOKIE,
  flowForHost,
  parseFlow,
  previewOverridesAllowed,
  type FlowVersion,
} from "@/lib/flow-version";
import { EMBED_HEADER, embedFrameAncestors, embedToolFor, isEmbedPath } from "@/lib/embed";
import { multiBackendReady, multiEnabled, multiFlagOn } from "@/lib/multi/config";

/**
 * The several-recipient cart's pages don't exist while it is switched off
 * (MULTI_ADDRESS_CHECKOUT, lib/multi/config): they answer exactly like any
 * other unknown address — a real 404, the site's usual "not found" page,
 * nothing naming the feature. The confirmation and staff pages stay
 * reachable after a switch-off for as long as the database and Stripe key
 * are set, so an order that was already paid can still be seen and finished.
 */
function multiPageIsOff(pathname: string): boolean {
  const under = (base: string) => pathname === base || pathname.startsWith(`${base}/`);
  if (under("/send/thanks")) return !multiBackendReady();
  if (under("/send")) return !multiEnabled();
  if (under("/staff")) return !multiFlagOn() && !multiBackendReady();
  return false;
}

/**
 * Variant hosts must never be indexed: a search engine finding an A/B arm
 * or niche storefront would keep serving its divergent flow (and prices) to
 * organic traffic long after a test ends — and every new subdomain is
 * public knowledge the hour it gets TLS (certificate-transparency logs).
 * Only the canonical main site stays indexable.
 */
const CANONICAL_HOST = "builder.pinatagrams.com";

// Preview cookies only live on localhost / Vercel previews; a week covers a
// test session without leaving a forgotten override around for months.
const PREVIEW_COOKIE = {
  path: "/",
  sameSite: "lax" as const,
  httpOnly: true,
  maxAge: 60 * 60 * 24 * 7,
};

export function middleware(req: NextRequest) {
  const host = (req.headers.get("host") ?? "")
    .toLowerCase()
    .replace(/:\d+$/, "");

  // Which journey this request gets (lib/flow-version): v2 on every host;
  // outside production ?flow=v1|v2 overrides it and is remembered in a
  // cookie so the preview survives navigation (?flow= alone clears it).
  let flow: FlowVersion = flowForHost(host);
  let flowCookie: FlowVersion | null | undefined; // undefined = untouched
  let variantCookie: string | null | undefined;
  if (previewOverridesAllowed()) {
    const q = req.nextUrl.searchParams;
    if (q.has("flow")) {
      flowCookie = parseFlow(q.get("flow"));
      if (flowCookie) flow = flowCookie;
    } else {
      flow = parseFlow(req.cookies.get(FLOW_COOKIE)?.value) ?? flow;
    }
    // ?variant= previews a hub profile by name (v1 reads the param only;
    // v2 pages also read this cookie so the profile sticks across pages).
    if (q.has("variant")) {
      const v = q.get("variant") ?? "";
      variantCookie = /^[a-z0-9-]{1,32}$/.test(v) ? v : null;
    }
  }

  // Hand the decision to server components (layout + pages) as a REQUEST
  // header — always set, never appended, so a client can't smuggle its own.
  const headers = new Headers(req.headers);
  headers.set(FLOW_HEADER, flow);
  // The staff embed (lib/embed, /embed/*): tell the layout to leave out the
  // site chrome. Set on EVERY request, like the flow, so it can't be sent in.
  const embed = isEmbedPath(req.nextUrl.pathname);
  headers.set(EMBED_HEADER, embed ? "1" : "0");
  const pathname = req.nextUrl.pathname;
  const res = multiPageIsOff(pathname)
    ? NextResponse.rewrite(new URL("/_switched-off", req.url), { request: { headers } })
    : NextResponse.next({ request: { headers } });
  // The staff pages are never shown inside another site's frame.
  if (pathname === "/staff" || pathname.startsWith("/staff/")) {
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  }

  if (flowCookie) res.cookies.set(FLOW_COOKIE, flowCookie, PREVIEW_COOKIE);
  else if (flowCookie === null) res.cookies.delete(FLOW_COOKIE);
  if (variantCookie) res.cookies.set(VARIANT_COOKIE, variantCookie, PREVIEW_COOKIE);
  else if (variantCookie === null) res.cookies.delete(VARIANT_COOKIE);

  if (process.env.VERCEL_ENV === "production" && host !== CANONICAL_HOST) {
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  if (embed) {
    // Only the apps granted THIS tool (lib/embed EMBED_PARENT_APPS) may
    // frame it (plus their dev servers off production), and it is never a
    // search result. No other page gets this header: framing of the rest of
    // the site is exactly as it was.
    res.headers.set(
      "Content-Security-Policy",
      embedFrameAncestors(
        !previewOverridesAllowed(),
        embedToolFor(req.nextUrl.pathname, req.nextUrl.searchParams.get("side")),
      ),
    );
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return res;
}

export const config = {
  // Pages + API only; static assets don't need the header.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|pinatas/).*)"],
};
