import { createHash } from "node:crypto";
import { vi } from "vitest";
import {
  ADDON_VARIANTS,
  BLOB_HOST,
  catalog,
  CUSTOM_VARIANTS,
  HUB,
  PRICE,
  SHOP,
  type VariantName,
} from "./fixtures";

/**
 * A fake of everything the checkout route talks to — the hub's public API
 * and Shopify's Admin API — so the route can be run for real, end to end,
 * with no network. Every Shopify GraphQL call is recorded.
 */

export type ShopifyCall = { query: string; variables: Record<string, unknown> | undefined };

export type World = {
  variant: VariantName;
  /** Hub answers for /api/public/discount?code= (absent = unknown code). */
  discounts: Record<string, unknown>;
  hubDown: boolean;
  /** draftOrderCreate fails (userErrors) from this call number on (1-based). */
  failDraftFrom: number | null;
  shopifyCalls: ShopifyCall[];
  draftsCreated: number;
  hubRequests: string[];
  /** Print files downloaded from the store's CDN (to fingerprint them). */
  artRequests: string[];
  artDown: boolean;
  /** The hub catalog's bodyStyles, when a test wants its own list. */
  bodyStyles?: unknown[];
  /** The Authorization header each discount look-up carried (null = none). */
  discountAuth?: (string | null)[];
  /** The group checkout's POSTed look-ups, as sent. */
  discountPosts?: { url: string; body: { code?: string; email?: string } }[];
};

export function newWorld(over: Partial<World> = {}): World {
  return {
    variant: "default",
    discounts: {},
    hubDown: false,
    failDraftFrom: null,
    shopifyCalls: [],
    draftsCreated: 0,
    hubRequests: [],
    artRequests: [],
    artDown: false,
    ...over,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** What the made-up CDN and art store serve at an address: a (tiny, made-up)
 *  PNG whose bytes depend on the address, so each file has its own fingerprint. */
export function artBytes(url: string): Uint8Array {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return new Uint8Array([...png, ...new TextEncoder().encode(`print file at ${url}`)]);
}
export const artSha = (url: string) => createHash("sha256").update(artBytes(url)).digest("hex");

export function fakeFetch(world: World): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(HUB)) {
      const u = new URL(url);
      // The group checkout POSTs its discount look-ups (the email in the
      // body, never the address): recorded in the old query form, so tests
      // read what was asked either way; the real request is kept too.
      const posted =
        init?.method === "POST" && u.pathname === "/api/public/discount"
          ? (JSON.parse(String(init.body ?? "{}")) as { code?: string; email?: string })
          : null;
      if (posted) (world.discountPosts ??= []).push({ url, body: posted });
      world.hubRequests.push(
        posted
          ? `${url}?code=${encodeURIComponent(posted.code ?? "")}${posted.email ? `&email=${encodeURIComponent(posted.email)}` : ""}`
          : url.replace(/fresh=\d+/, "fresh=<now>"),
      );
      if (world.hubDown) return json({ error: "down" }, 503);
      if (u.pathname === "/api/public/catalog") {
        return json(world.bodyStyles ? { ...catalog(world.variant), bodyStyles: world.bodyStyles } : catalog(world.variant));
      }
      if (u.pathname === "/api/public/price") return json(PRICE);
      if (u.pathname === "/api/public/discount") {
        (world.discountAuth ??= []).push(new Headers(init?.headers).get("authorization"));
        const code = posted ? (posted.code ?? "") : (u.searchParams.get("code") ?? "");
        return json({ discount: world.discounts[code] ?? null });
      }
      return json({ error: "not found" }, 404);
    }
    if (url.startsWith("https://cdn.shopify.com/") || url.startsWith(`${BLOB_HOST}/`)) {
      world.artRequests.push(url);
      if (world.artDown) return new Response("gone", { status: 404 });
      return new Response(new Blob([artBytes(url) as BlobPart]), { status: 200, headers: { "Content-Type": "image/png" } });
    }
    if (url === `https://${SHOP}.myshopify.com/admin/oauth/access_token`) {
      return json({ access_token: "shpat_test", scope: "write_draft_orders,read_products", expires_in: 86399 });
    }
    if (url.startsWith(`https://${SHOP}.myshopify.com/admin/api/`)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as ShopifyCall;
      world.shopifyCalls.push({ query: body.query, variables: body.variables });
      const q = body.query;
      if (q.includes("product(id: $id)")) {
        return json({ data: { product: { variants: { nodes: CUSTOM_VARIANTS } } } });
      }
      if (q.includes("productVariants(first: 5")) {
        const want = String(body.variables?.q ?? "");
        return json({
          data: {
            productVariants: {
              nodes: ADDON_VARIANTS.filter((v) => want === `sku:${JSON.stringify(v.sku)}`),
            },
          },
        });
      }
      if (q.includes("draftOrderCreate")) {
        world.draftsCreated++;
        if (world.failDraftFrom !== null && world.draftsCreated >= world.failDraftFrom) {
          return json({
            data: {
              draftOrderCreate: {
                draftOrder: null,
                userErrors: [{ field: ["input", "lineItems"], message: "nope" }],
              },
            },
          });
        }
        const n = 9000 + world.draftsCreated;
        return json({
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: `gid://shopify/DraftOrder/${n}`,
                invoiceUrl: `https://${SHOP}.myshopify.com/invoices/${n}`,
              },
              userErrors: [],
            },
          },
        });
      }
      return json({ data: {} });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
}

let ipCounter = 0;

/**
 * Run POST /api/checkout once. Every call comes from a different address
 * (the route's rate limit is per address); its other per-instance memory —
 * the Shopify token and the variant list — holds the same fake answers
 * throughout. `after()` callbacks are swallowed: they are cleanup, not the
 * answer.
 */
export async function runCheckout(
  world: World,
  body: unknown,
  opts: { creds?: boolean; host?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: unknown; draftInputs: unknown[]; setCookies?: string[] }> {
  vi.stubGlobal("fetch", fakeFetch(world));
  vi.stubEnv("NEXT_PUBLIC_HUB_URL", HUB);
  if (opts.creds === false) {
    vi.stubEnv("SHOPIFY_SHOP", "");
    vi.stubEnv("SHOPIFY_CLIENT_ID", "");
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
  } else {
    vi.stubEnv("SHOPIFY_SHOP", SHOP);
    vi.stubEnv("SHOPIFY_CLIENT_ID", "client-id");
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "client-secret");
  }
  vi.doMock("next/server", async (orig) => ({
    ...(await orig<typeof import("next/server")>()),
    after: () => {},
  }));
  const { POST } = await import("@/app/api/checkout/route");
  const before = world.shopifyCalls.length;
  const res = await POST(
    new Request("https://builder.pinatagrams.com/api/checkout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        host: opts.host ?? "builder.pinatagrams.com",
        "x-forwarded-for": `10.0.0.${++ipCounter % 250}`,
        "x-pg-flow": "v2",
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(body),
    }),
  );
  const draftInputs = world.shopifyCalls
    .slice(before)
    .filter((c) => c.query.includes("draftOrderCreate"))
    .map((c) => c.variables?.input);
  return {
    status: res.status,
    json: scrub(await res.json()),
    draftInputs: scrub(draftInputs) as unknown[],
    // only when there are any: the golden snapshots pin today's answer
    ...(res.headers.getSetCookie().length ? { setCookies: res.headers.getSetCookie() } : {}),
  };
}

/** Replace the per-draft random nonce so answers compare across runs. */
export function scrub<T>(v: T): T {
  return JSON.parse(
    JSON.stringify(v).replace(/"[a-f0-9]{32}"/g, '"<nonce>"'),
  ) as T;
}
