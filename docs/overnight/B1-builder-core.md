# B1 — builder-pinatagrams: core, API, checkout, embed, lib, tests

Reviewer B1. Repo: `/home/user/builder-pinatagrams`. Scope: README.md, MOBILE-UX-RECOMMENDATIONS.md,
.env.example, .claude/**, package.json, vercel.json, next.config.mjs, src/lib/**, src/app/api/**,
src/app/cart/**, src/app/embed/**, src/app/reviews/**, src/app/terms/**, files directly in src/app
and src/, tests/**. Cross-checked against paper-next (`src/lib/ingest/parse.ts`, `src/lib/builder-art.ts`,
`src/lib/builder-embed.ts`, `src/lib/shipping-tier.ts`), admin.btal (`src/app/api/public/{catalog,price,discount}`,
`src/lib/shopify-discount.ts`, `(hub)/catalog/actions.ts`) and my-betterthanaletter
(`src/lib/builder-embed.ts`, `src/lib/art.ts`, `src/lib/shopify.ts`).

Coverage notes: `src/app/api/checkout/route.ts` (1430 lines) read in full. `src/app/globals.css`
(4601 lines) was not read line by line (the task allowed a skim for dead styles). `src/app/cart/cart-view.tsx`
(1693 lines, v1-only) was read for logic; its JSX tail was skimmed. Small v1/home chrome files
(`builder-preview.tsx`, `landing-overlay.tsx`, `promise-line.tsx`, `stars.tsx`, `error*.tsx`, `loading.tsx`,
`app-states.module.css`) were not opened individually. Line numbers prefixed with `~` are approximate.

---

## 1. What this part is and does

### 1.1 In one paragraph
A Next.js 15 (App Router, React 19) app on Vercel, with **no database**. It is a stateless storefront
in front of the Piñatagrams Shopify store: the customer picks a piñata body, a front graphic (library,
hub-uploaded, or their own design built in a konva editor), a filling, add-ons, a message, a delivery
date and an address. The browser renders the print file, uploads it straight to Vercel Blob, and
`POST /api/checkout` re-prices everything server-side from the hub (admin.btal) and creates **one
Shopify draft order per shipping address**, returning Shopify's `invoiceUrl` for payment. Paper
(paper-next) later ingests the paid Shopify order and reads the line-item properties this app wrote.
All customer state (cart, pending drafts, address book, autosaved editor documents) lives in the
browser (localStorage / sessionStorage / IndexedDB).

### 1.2 Data model (there are no tables)
- **Browser** (`src/lib/flow.ts`): cart lines (`CartLine`), "pending" orders (drafts created but not
  yet paid; kept 30 days, each with `draftOrderId` + server-issued `nonce`), supersede pointer, address
  book, discount code captured from `?discount=CODE` (`src/app/discount-capture.tsx`). Editor autosave
  in IndexedDB (`src/lib/editor-autosave.ts`).
- **Vercel Blob (builder project store, host `yrfds6n4iwscziqm.public.blob.vercel-storage.com`)**:
  `builder-art/<uuid>/front.(png|jpg)` (print file, 2400x1170 at 300 dpi) and
  `builder-art/<uuid>/design.json` (editable design document). All **public** URLs. The hub writes
  `library/graphics/<code>...` and `catalog/boxes/...` into this same store using the builder's blob
  token (`admin.btal/src/app/(hub)/catalog/actions.ts:428-438`, env `BUILDER_BLOB_READ_WRITE_TOKEN`).
- **Shopify**: draft orders tagged `builder` are the only server-side record of a checkout.
- **Hub (admin.btal Neon)**: authoritative for body styles, stock flag, fillings, add-ons, prices,
  shipping charges, delivery calendars, variant (storefront) profiles, hub graphics, discount
  descriptions, reviews. README line 15 mentions a future `builder_*` schema for saved designs; not built.

### 1.3 Variant (storefront) profiles
`src/lib/variant.ts` + hub `builder.variants`. The request **Host** header selects a profile:
`pricing` flat|tiered, `carriers` (fedex, usps), `library` all|birthday|none, `allowCustom`,
`showLanding`, `flatPrice {unitCents, shipCents}`, `guaranteeCents`, per-profile add-on prices,
restricted graphic folders. The hub resolves `?host=` (or `?variant=` for preview) and reports
`resolvedVia` name|host|fallback (`admin.btal/src/app/api/public/catalog/route.ts:102-158`). A fallback
on an unexpected host is tagged `variant-unresolved` on the draft.

### 1.4 Flow version
`src/lib/flow-version.ts` + `src/middleware.ts` stamp `x-pg-flow`. README: v1 sunsets 2026-09-30;
`builder2.pinatagrams.com` = version-b. Today is past that date, so v1 (`src/app/page.tsx` v1 branch,
`src/app/cart/cart-view.tsx`, `design-flow.tsx`, most of `globals.css`) is dead in production;
`src/app/cart/page.tsx` redirects v2 users to `/design?step=deliver`.

### 1.5 Checkout, step by step (`src/app/api/checkout/route.ts`)
1. Rate limit 6 requests/min per IP (in-memory, per serverless instance; `src/lib/rate-limit.ts`).
2. Parse body: `{ lines: CartLine[], email?, sendInvoice?, discountCode? | discountCodes?, analytics?,
   supersedes?: { draftOrderId, nonce }, previewVariant? }`. Limits: 20 lines, quantity 25 per line.
3. Parallel preflight: hub catalog (`/api/public/catalog?host=...`, `no-store` plus a `fresh=`
   cache-buster, 3 s timeout), hub price (`/api/public/price?qty=1&fill=filled&bodyType=standard&graphicType=custom&mode=individual&carrier=standard`),
   free-shipping rule for the codes (hub `/api/public/discount?code=`), Shopify variant map for product
   `gid://shopify/Product/7741496623202` (SKUs `CUSTOM-{BODY}`, cached 10 minutes).
4. Per-line validation, with a per-line error contract (`lineErrors`): style offered and in stock;
   quantity; filling by label; add-ons by id and the filling's allowed-add-ons rule; delivery date
   (`deliveryIssueAtCheckout`, one day of grace, America/Chicago); address parts; graphic:
   - `shopify` type: code matches `DESIGN_RE = /^[A-Z0-9]{2,24}$/`, art matches `ART_RE = /^https:\/\/cdn\.shopify\.com\//`, `isOfferedDesign(code)`;
   - `hub` type: re-resolved **by design code** from the catalog (art and sha are taken from the hub, not the client);
   - `custom` type: exact blob host + `builder-art/` path + sha256 required; `designUrl` optional.
5. Price (server-side, client totals ignored): unit = `priceForVariant(hubPrice, variant)` + graphic
   tier upcharge + filling price; add-ons priced from the catalog; shipping = per-unit FedEx charge
   (hub price) or USPS charge (`pricing.uspsShipPerUnitCents`) x units, plus `guaranteeCents` x
   guaranteed units; free shipping zeroes it.
6. Group lines by `addressKey`; one carrier per order; one `draftOrderCreate` per group.
7. Optional `draftOrderInvoiceSend` when `sendInvoice` is true and an email is present.
8. Response `{ dryRun:false, orders:[{ groupKey, shipTo, draftOrderId, invoiceUrl, invoiceSent, nonce }] }`;
   failures `{ error, lineErrors?, createdSoFar? }`. With no Shopify credentials the route answers a dry run.
9. After the response: delete the superseded draft (only if unpaid, tagged builder, and the nonce
   matches timing-safe), and make sure the orders-paid webhook exists (once per instance).

### 1.6 The exact Shopify payload contract (DraftOrderInput)
- `email` (optional); `discountCodes` + `allowDiscountCodesInCheckout:false` when codes were sent.
- `tags`: `["builder", "variant-<name>"]` or `["builder", "variant-unresolved"]`.
- Order `customAttributes`: `_builderHost`, `_builderFlow`, `_builderVariant` ("name (pricing/carriers)"),
  `_builderCatalog` (catalog `asOf`), `_builderNonce` (32 hex), `_phDistinctId`, `_phSessionId`,
  `_gaClientId`, `_fbp`, `_fbc`. The order **note is never set** (Paper falls back to the note as the message).
- `shippingAddress`: `firstName?`, `lastName`, `address1`, `address2`, `city`, `province`, `zip`,
  `countryCode:"US"`, `phone`.
- `shippingLine.title` (Paper keys its carrier tier off this text) + `priceWithCurrency`:
  - "Guaranteed delivery on your selected dates" (legacy FedEx), optional " — free shipping"
  - "FedEx delivery" + optional " — guaranteed date" + optional " — free shipping" (profiles with a guarantee price)
  - "USPS First Class — arrives around your selected dates" + optional " — free shipping"
- Line items: `{ variantId (CUSTOM-{BODY}; `white-uni` -> "WHITE UNICORN", `pink-uni` -> "PINK UNICORN",
  otherwise upper-case with hyphen -> space), quantity, priceOverride, customAttributes }`, plus one
  aggregated line per add-on `{ variantId (by add-on sku), quantity, priceOverride }`.
- Line `customAttributes`:
  - visible: `Graphic`, `Body style`, `Filling`, `Add-ons`, `Arrives`, `Guaranteed date`
  - hidden: `_guaranteedDate` ("true"), `_bodyStyle`, `_design` (code or "custom"), `_frontGraphic`,
    `_frontGraphicSha256` (blob art only), `_designJson`, `_fillings`, `_addons` (comma-joined labels),
    `_requestedDate` (YYYY-MM-DD), `_carrier` (only when the profile offers USPS),
    `_requestedWindow` ("start..end", USPS), `message` (max 300 chars, max 9 lines).

### 1.7 Does paper-next agree? (verified)
| Builder writes | paper-next reads | Result |
|---|---|---|
| SKU `CUSTOM-{BODY}` | `isCustomBuilderSku`, body via `splitSku` (`src/lib/ingest/parse.ts`) | agrees |
| `_frontGraphic`, `_frontGraphicSha256`, `_designJson` | read; sha required for builder-host files (`src/lib/builder-art.ts`) | agrees |
| `_fillings`, `_addons`, `message`, `_requestedDate` | read (`_addons\|addons\|addon`, `message\|_message`, then metafield, then order note) | agrees |
| shipping-line title | `isFedexTierTitle` prefixes "guaranteed", "fedex" (`src/lib/shipping-tier.ts`) | agrees |
| `_guaranteedDate` | read in `src/lib/shopify/builder-prices.ts` | agrees |
| `_bodyStyle`, `_design`, `_carrier`, `_requestedWindow` | **not read** by paper-next | dead rails (see 8) |
| (not written) `_insideGraphic`, `_insideGraphicSha256` | read by Paper; written only by the portal (`my-betterthanaletter/src/lib/shopify.ts:331-332`) | see bug 3 |
| add-on product lines | become "digital" in Paper only if the Shopify variant has requires-shipping off | unverifiable from code |

The contract is implicit: strings duplicated in two repos, no shared package, no version field, and the
carrier is inferred from the human-readable shipping title.

### 1.8 Other API routes
| Route | Auth | What it does |
|---|---|---|
| `api/art/upload` | none; 30/min/IP | Vercel Blob client-upload token. Checks only `pathname.startsWith("builder-art/")`, content types png/jpeg/json, 12 MB. |
| `api/address` | none; 120/min/IP | Proxy to Google Places (New) autocomplete/details (`GOOGLE_PLACES_API_KEY`); client falls back to Photon/OSM. Suggestion only, not validation. |
| `api/discount` | none; 20/min/IP | Proxy to hub `/api/public/discount`. No fetch timeout. |
| `api/order-status` | none; 30/min/IP | Any DraftOrder gid -> paid / open / gone / unknown. |
| `api/webhooks/orders-paid` | HMAC (`SHOPIFY_WEBHOOK_SECRET` or `SHOPIFY_CLIENT_SECRET`) | Forwards `order_paid` to PostHog (PII trimmed via `includeFields`). GET (unauthenticated) triggers webhook registration and returns status. |
| `api/cron/cleanup-art` (08:00 UTC) | `CRON_SECRET` bearer | Deletes `builder-art/` blobs older than 90 days. |
| `api/cron/expire-drafts` (09:30 UTC) | `CRON_SECRET` | Unpaid `tag:builder` drafts >= 24 h old whose `_requestedDate` is no longer reachable; **dry-run unless `DRAFT_EXPIRY_MODE=delete`**; max 50 deletes. |
| `api/cron/ensure-webhooks` (09:45 UTC) | `CRON_SECRET` | Re-registers the orders/paid webhook. |

### 1.9 Embed routes
`/embed/design` (editor; `?side=inside` for the inside card) and `/embed/sample` (body + library pick;
`?only=`). `src/middleware.ts` sets `Content-Security-Policy: frame-ancestors` only on `/embed/*`,
from the table in `src/lib/embed.ts`: Paper `https://paper.betterthanaletter.com` (dev
`http://localhost:3000`) and portal `https://my.betterthanaletter.com` (dev `http://localhost:3007`).
postMessage contract v1, `source: "pinatagrams-builder-embed"`, messages `ready`, `init`, `design`,
`close`, `choice`, `held`, `pick-state`. Analytics are off inside embeds. Both parents carry their own
copy of the contract (`paper-next/src/lib/builder-embed.ts`, `my-betterthanaletter/src/lib/builder-embed.ts`)
with the same source string, version, blob host and path patterns; I found no disagreement.
The portal copies the builder's art into its own `corporate-art/{orderId}/` store
(`my-betterthanaletter/src/lib/art.ts:224-251`); Paper downloads from the builder store directly.

### 1.10 Delivery rules (`src/lib/delivery.ts`)
Shop timezone America/Chicago. FedEx: next fulfillment day + 2 FedEx business days, exact date.
USPS: 5 mailing days, window of +/- 2 days. `maxDaysOut` 120. Calendars come from the hub catalog
(`delivery.*` keys); a compiled holiday list (2026 through 2031-04) is the fallback.

---

## 2. External platforms

| Platform | Direction | API / mechanism | Env vars | Data | Authoritative for |
|---|---|---|---|---|---|
| Shopify Admin GraphQL `2026-07` | out | client-credentials grant; `draftOrderCreate`, `draftOrderInvoiceSend`, `draftOrderDelete`, product variants query, webhook subscription create | `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | whole order, address, phone, email, message | payment, tax, the order itself |
| Shopify webhook `orders/paid` | in | HMAC-verified POST to `https://builder.pinatagrams.com/api/webhooks/orders-paid` (URI hard-coded in `src/lib/webhooks.ts`) | `SHOPIFY_WEBHOOK_SECRET` (falls back to client secret) | order totals, line properties, analytics ids | — |
| Shopify CDN | read | library art `https://cdn.shopify.com/...` | — | images | library artwork |
| Vercel Blob | out | `@vercel/blob` client-direct upload, list, delete | `BLOB_READ_WRITE_TOKEN` | print files, design JSON (can embed customer photos) | customer artwork for 90 days |
| Vercel Cron | in | 3 crons in `vercel.json` | `CRON_SECRET` | — | — |
| Google Places (New) | out | autocomplete + details | `GOOGLE_PLACES_API_KEY` | partial addresses typed by customers | — |
| Photon / OpenStreetMap | out (browser) | fallback autocomplete | — | partial addresses | — |
| PostHog | out (browser + server capture) | posthog-js; server `order_paid` | `NEXT_PUBLIC_POSTHOG_KEY`, `NEXT_PUBLIC_POSTHOG_HOST` | funnel events; ids ride the order as `_phDistinctId`, `_phSessionId` | analytics |
| GA4, Meta Pixel, OpenAI ads pixel | out (browser) | `src/lib/analytics*.ts`, `src/lib/openai-ads.ts` | `NEXT_PUBLIC_GA_ID`, `NEXT_PUBLIC_META_PIXEL_ID`, `NEXT_PUBLIC_OPENAI_PIXEL_ID` | page and conversion events; `_gaClientId`, `_fbp`, `_fbc` ride the order | ads attribution |

Not used here: Stripe, ShipStation, FedEx/USPS APIs (dates are computed, not quoted), EasyPost, email
provider (Shopify sends the invoice email), Neon, any LLM API, Turnstile, Upstash.

`.env.example` documents only `NEXT_PUBLIC_HUB_URL`. Every other variable above is undocumented.
Public client ids for GA/Meta/OpenAI/PostHog are hard-coded as defaults in `src/lib/analytics-config.ts`
(these are public identifiers, not secrets). I found no secret values committed in my assigned files.

---

## 3. Cross-app links

**admin.btal (hub)** — `NEXT_PUBLIC_HUB_URL`, default `https://admin.betterthanaletter.com`:
- `GET /api/public/catalog?host=|variant=` — CORS `*`, edge cache `s-maxage=60, swr=120`; the builder
  fetches `no-store`. Returns bodyStyles (with `inStock`), box, addons, fillings, landing, pricing,
  shipping, hubGraphics, graphicCategories, variant, delivery, asOf.
- `GET /api/public/price` — CORS `*`, `s-maxage=300, swr=600`.
- `GET /api/public/discount?code=` — describes a code; **does not check usage limits or per-customer
  eligibility** (`admin.btal/src/lib/shopify-discount.ts:16-19`, `src/app/api/public/discount/route.ts:84-88`).
- `GET /api/public/reviews` — `/reviews` page.
- Shared blob store: the hub writes into the builder's store with `BUILDER_BLOB_READ_WRITE_TOKEN`.
- Shared Shopify app: the builder uses the hub's dev-dashboard app credentials (same client id/secret).
- Hub analytics classify orders by the `builder` tag (`admin.btal/src/lib/channel-stats.ts:115`,
  `src/lib/metrics-sync.ts:40`). Hub admin pages: `(hub)/builder/storefronts|discounts|content`,
  `(hub)/delivery`, `(hub)/catalog`.

**paper-next** — no direct call. Coupling is (a) the Shopify order contract in 1.6/1.7, (b) the public
blob URLs Paper downloads (`ALLOWED_HOSTS` in `paper-next/src/lib/builder-art.ts`), (c) the iframe:
Paper frames `/embed/design` and `/embed/sample` from `https://builder.pinatagrams.com`
(`BUILDER_EMBED_ORIGIN` for local only).

**my-betterthanaletter** — frames the same two embed routes (`NEXT_PUBLIC_BUILDER_ORIGIN`, default
`https://builder.pinatagrams.com`), copies returned art into `corporate-art/{orderId}/`, and writes its
own draft orders including `_insideGraphic`. README still says only Paper may frame `/embed`.

**Others** — `src/lib/links.ts` `CORPORATE_URL = https://www.pinatagrams.com/pages/corporate`. README
mentions sibling apps `quote/` and `gift/` and a design-system repo. The "pinatagrams" ordering MCP
connector (create_checkout, open_designer, quote_bulk) is referenced by hub catalog comments
(`admin.btal/src/app/api/public/catalog/route.ts:332-337`) but its code is in none of the six repos.
No link to alpaca-card or makeasite.

---

## 4. Status

**Live and working**: v2 design flow, server-priced checkout into draft orders, variant storefronts,
hub graphics, FedEx/USPS date rules, discount codes, embeds for Paper and the portal, orders-paid ->
PostHog, art cleanup cron, reviews page, terms page, Google Places autocomplete.

**Half-built / gated**:
- `expire-drafts` deletes nothing unless `DRAFT_EXPIRY_MODE=delete` is set (dry-run by default).
- Checkered body is withheld (`NOT_YET_OFFERED` in `src/lib/hub.ts:~92-111`, with a 4-step re-enable checklist).
- `sendInvoice` ("corporate / pay-later flows", `route.ts:316`) is accepted by the server but no client in the repo sends it.
- `previewVariant` in checkout for storefront preview.

**Not built (README milestones)**: 3 server-authoritative 300-dpi render (the render is the customer's
browser canvas); 4 hardened uploads (magic-byte sniff, EXIF strip, Turnstile); 5 saved designs in Neon.

**Dead code**: all v1 (`src/app/page.tsx` v1 branch, `src/app/cart/cart-view.tsx` 1693 lines,
`design-flow.tsx`, most of the 4601-line `globals.css`). `/reviews` is live but still styled by v1 classes,
so the CSS cannot be deleted blindly. MOBILE-UX-RECOMMENDATIONS.md mostly cites v1 CSS line numbers.

**Stale docs**: README "Current state (B2C flow v1)" and "Deployed" (CLI deploy, `PENDING_RENDER_UPLOAD`
placeholder, delivery "placeholder rules" at README:152, 160); the embed framing claim.

**Tests** (`node --test`, no `test` script in package.json, no lint script, no CI):
`tests/embed.test.mjs`, `tests/openai-ads.test.mjs`, `tests/styles.test.mjs`. Many are regex-on-source
"guards". **Nothing tests** checkout pricing, grouping, the Shopify payload, `delivery.ts`, supersede,
the webhook HMAC, rate limiting, or discount math — that is, none of the money paths.

---

## 5. Roadmap & notes found

**Milestones / architecture**
- README:162 onward — milestones 1-6: canvas editor (seeded), server render, hardened uploads, saved designs in Neon, betterthanaletter.com embed.
- README:15 — "Design documents (saved designs): `builder_*` schema on the customer Neon instance (later milestone)".
- README:152 — delivery rules "placeholder rules, port the real pinatagrams.com blackout logic" (stale; rules now come from the hub).
- README:160 — "art upload to Blob is still a placeholder (`PENDING_RENDER_UPLOAD`)" (stale).
- `src/lib/design-document.ts:4` — design is re-rendered "later, at full 300 DPI on the server (the authoritative print render)"; `:33` — "a future per-style artboard"; also a note about "Blob URL once the hardened upload lands".
- `src/lib/library-data.ts:5` — "Long-term all of this belongs in the hub catalog" (library tags are compiled in and described as AI-authored).

**Pricing / catalog**
- `src/lib/hub.ts:~92-111` and README:95 — Checkered "not yet / for now", with re-enable checklist; `tests/styles.test.mjs:84` guards it; `src/app/embed/design/page.tsx:23` repeats it.
- `admin.btal/.../catalog/route.ts:199-201` — builder keeps its own USPS rate "until" the price book publishes shipping charges.
- `route.ts:763-765` (checkout) — acknowledges the classic-vs-library tier claim is not fully enforced (about $2).

**Abuse / security**
- `src/lib/rate-limit.ts:6` — "Turnstile or an Upstash limiter is the upgrade".

**Analytics**
- `src/lib/analytics.ts:247` — "a future server-side (Conversions API) send".

**Corporate / pay-later**
- `route.ts:316` — `sendInvoice` opt-in for "corporate / pay-later flows".
- `src/lib/links.ts` — corporate link points at the Shopify page, not at my.betterthanaletter.com.

**Explicit theme call-outs**
- AI / chat / MCP / LLM: no LLM call in this repo. `library-data.ts` tags are "AI-authored"; `openai-ads.ts` is an ads pixel (with `__oppref`), not a model call. The ordering MCP is referenced only from hub comments.
- QR codes / digital products: `src/app/discount-capture.tsx` mentions "Marketing/QR links" for `?discount=CODE`. Add-ons are separate Shopify variants that Paper treats as digital when they do not require shipping — the nearest existing rail for "attach a digital product".
- Quoting / price book: all prices from hub `/api/public/price` and catalog; README mentions sibling `quote/`.
- Address validation: none. Autocomplete only; checkout checks that address parts are present.
- Campaigns, CRM, lead finding, Alpaca Card: no mention.
- Order source of truth: Shopify. The builder keeps nothing server-side.
- Merging / splitting apps: README positions builder, quote and gift as siblings over one hub.

---

## 6. Bugs (most severe first)

**B1. Free shipping is granted without a valid code — HIGH, confirmed.**
`builder-pinatagrams/src/app/api/checkout/route.ts:261-296, 1112-1118, 1203`. The route zeroes the
shipping line whenever the hub *describes* the code as a free-shipping code. The hub description
deliberately skips usage limits, once-per-customer and eligibility
(`admin.btal/src/lib/shopify-discount.ts:16-19`, `src/app/api/public/discount/route.ts:84-88`). Shopify
then silently ignores an exhausted or ineligible code on the draft, but the shipping price is already $0.
Scenario: a single-use or fully-used free-shipping code is entered again; every order ships free, on
every address group in the cart. The same structure applies to any code whose value the builder mirrors.

**B2. Anyone can make Shopify email invoices to arbitrary addresses — MEDIUM-HIGH, confirmed.**
`route.ts:547, 1383-1404`. `sendInvoice:true` + `email` are accepted from an anonymous caller. Shopify
then sends a store-branded invoice containing attacker-chosen text (recipient name, `Graphic` title up
to 120 chars, message). No client in the repo sends `sendInvoice` (grep confirmed), so the feature is
unused but exposed. The limiter is per instance, 6/min, and one request can create 20 drafts (20 lines,
20 addresses), so draft-order flooding is also cheap.

**B3. The inside card the customer previews is not the one printed — MEDIUM, likely.**
The v2 stage shows the message on the chosen library design's own card
(`src/v2/design/stage.tsx:26-29`; `src/lib/flow.ts:79-81` says "exactly what Paper prints"), but checkout
never writes `_insideGraphic`. For a `CUSTOM-*` SKU Paper prints the generic product's message card
(`paper-next/src/lib/ingest/parse.ts:382-385`). Confirm with one real printed order.

**B4. Library graphic is not checked against the library — MEDIUM, confirmed.**
`route.ts:298, 726-771`. A `shopify`-type graphic passes with any `https://cdn.shopify.com/` URL (any
merchant's files) and any code matching `DESIGN_RE`. Claiming design `STANDARD` with other art also
avoids the library upcharge (the comment at 763-765 accepts this). Paper accepts any cdn.shopify.com
file and treats it as company art in its public store (`paper-next/src/lib/builder-art.ts:52-55, 177`).
Scenario: a crafted request prints arbitrary third-party artwork at the Classic price.

**B5. Paid orders can point at deleted artwork — LOW-MEDIUM, confirmed.**
`route.ts:834-863` does not check the blob exists; `src/app/api/cron/cleanup-art/route.ts:21` deletes at
90 days by upload age. Carts persist indefinitely in localStorage and pending drafts for 30 days.
Scenario: a customer designs in September, checks out the saved cart in December; Paper finds the art gone.

**B6. Orders-paid analytics misclassify graphics and count lines as units — LOW, confirmed.**
`src/app/api/webhooks/orders-paid/route.ts:131-136`: hub graphics carry `_frontGraphicSha256`, so they
count as "custom". `:157-160`: `classic_units`, `library_units`, `custom_units`, `addon_lines` count
lines, not quantities. PostHog revenue-by-tier is wrong for any multi-quantity line or hub graphic.

**B7. `api/art/upload` returns 500 on a malformed body — LOW, confirmed.**
`src/app/api/art/upload/route.ts:24`: `request.json()` sits outside the try block.

**B8. Hub numbers are trusted without type checks — LOW, suspect.**
`route.ts:939, 1109, 1211`: `fillingRec.priceCents` and `addon.priceCents` are used as numbers. The hub
route sanitises both today (`catalog/route.ts:218, 242`), so this only bites if the hub changes.

**B9. Duplicate unpaid drafts after a timeout — LOW, likely.**
`draftOrderCreate` has no idempotency key and a 10 s timeout (`src/lib/shopify.ts`). A slow success
followed by a customer retry leaves two drafts; only one is superseded, and the expiry sweep is dry-run
by default. Multi-address checkouts also supersede only one earlier draft.

---

## 7. Security & data-integrity concerns

- **Server-side pricing: good.** Client totals are never trusted; prices, add-ons, fillings, hub graphics
  and dates are re-derived from the hub per request. The weak spots are B1 and B4.
- **Rate limiting** is an in-memory map per serverless instance; it does not hold under concurrency or
  across regions. No bot check (Turnstile is named as the upgrade).
- **Uploads are unauthenticated**; content type is client-declared; no magic-byte check, no EXIF strip.
  Files are public blob URLs protected only by an unguessable UUID path. `design.json` can embed customer
  photos as data URLs. Retention 90 days; `src/app/terms/page.tsx` offers deletion by email to support only.
- **`api/order-status`** (`:49-70`) answers for any draft order in the store, not only builder-tagged
  ones: a paid/open/gone oracle over draft ids.
- **`api/webhooks/orders-paid` GET** is unauthenticated, has a side effect (registration) and returns error text.
- **Cron bearer comparison** is a plain string compare (not timing-safe). Low risk.
- **`api/discount`** has no fetch timeout (`src/app/api/discount/route.ts:35`).
- **Framing**: `frame-ancestors` is set only on `/embed/*`; the rest of the site, including the checkout
  step, can be framed by any origin.
- **Webhook**: HMAC verified; falls back to the app client secret when no webhook secret is set. No
  replay or duplicate-delivery guard, so `order_paid` can double-count in PostHog.
- **`expire-drafts` scope** is `tag:builder`. If another app (portal, the MCP connector) tags its drafts
  `builder`, they would be swept once delete mode is on. Not verified — the connector's code is not in these repos.
- **Shared credentials**: the builder runs on the hub's Shopify app credentials, and the hub holds the
  builder's blob write token. A leak in either app reaches both.
- **PII**: recipient name, address, phone and message go only to Shopify. Analytics ids are written onto
  the order. Typed address fragments go to Google and, on fallback, to Photon/OSM from the browser.
- **Timezone**: consistently America/Chicago with one day of grace at checkout. Compiled holiday fallback ends 2031-04.
- **Money math**: integer cents throughout. Discount codes are attached to every address group's draft.

---

## 8. Design critique

**Keep**: server-side repricing with a per-line error contract; nonce-guarded supersede; the sha256
fingerprint contract for art; hub graphics resolved by code server-side; fail-closed crons; PII-trimmed
webhook; analytics disabled in embeds; one origin table driving both CSP and postMessage checks;
last-good catalog fallback; `variant-unresolved` tagging.

**Fragile**
- The builder -> Paper contract is a set of magic strings in line-item properties and a human-readable
  shipping title, duplicated across three repos with no shared package, schema or version. A copy edit
  to the shipping title changes how Paper ships.
- The embed contract exists in three hand-synchronised copies, guarded by regex tests on source text.
- The print file is rendered in the customer's browser; the server never verifies pixel size or content.
- A 1430-line route handler holds validation, pricing, grouping, Shopify mapping and analytics.
- Shopify draft orders are used as a session store (pending, supersede, expiry), with expiry switched off by default.

**Duplicated**: `b2cPrice` (`src/app/page.tsx` vs `src/v2/lib/server.ts`); SKU token table (checkout vs
`src/lib/embed.ts`); delivery defaults (builder compiled vs hub); blob host constant in three repos;
discount math in builder and hub.

**Delete**: v1 flow and its CSS (after moving `/reviews` off v1 classes); the unread rails `_bodyStyle`,
`_design`, `_carrier`, `_requestedWindow` — or, better, have Paper read `_carrier` instead of parsing the
title; the `sendInvoice` path until it has authentication; stale README sections; MOBILE-UX-RECOMMENDATIONS.md.

**Smaller**: `/embed/design` says "Sent to Paper" even when the portal is the parent
(`src/app/embed/design/embed-design.tsx:~293`); `.env.example` lists one of about fifteen variables;
no test or lint script and no CI; `.claude/launch.json` carries a personal Windows path.

**Architecture input**: this app is correctly thin — keep it a stateless storefront. What is missing is a
single, typed "order intent" definition owned by one place (the hub is the natural home, since it already
owns catalog and price) that the builder, the portal, the MCP connector and Paper all import. The checkout
pricing function is the piece worth extracting: the portal's quoting tool and an AI order-builder need
exactly the same "price these lines for this storefront" call, and today the MCP connector says it prices
"the same way checkout charges", which implies a second implementation somewhere.

---

## 9. Open questions for the owner

1. Are any free-shipping or limited-use discount codes live? (Decides how urgent B1 is.)
2. Is `sendInvoice` used by anything outside this repo? If not, remove it.
3. Is `DRAFT_EXPIRY_MODE=delete` set in production? If not, how many stale builder drafts exist?
4. For a library design, which inside card do you expect to print: the design's own or the generic one?
5. Do the add-on Shopify variants have "requires shipping" switched off? Paper depends on it.
6. Where does the ordering MCP connector's code live, and does it tag its drafts `builder`?
7. Is 90 days the intended retention for customer artwork, and should art be private rather than public URLs?
8. Is v1 fully retired (sunset was 2026-09-30) so its code can be deleted? Is `builder2.pinatagrams.com` still in use?
9. Are milestones 3-5 (server render, hardened uploads, saved designs) still wanted?
10. Should the corporate link go to my.betterthanaletter.com instead of the Shopify corporate page?
11. Is `SHOPIFY_WEBHOOK_SECRET` set, or is the webhook verified with the app client secret?
