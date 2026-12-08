# B2 — builder-pinatagrams: design flow v1 (`src/app/design/**`), v2 (`src/v2/**`), `public/**`

Reviewer B2. Scope read completely: `src/app/design/*` (10 files, ~7.2k lines), `src/v2/**` (~8k lines TS/TSX,
~5.9k lines CSS skimmed for dead/duplicate rules), `public/*.json` (structure) and asset inventory. Context read:
`README.md`, `src/lib/flow.ts`, `design-document.ts`, `design-render.ts`, `print-png.ts`, `design-upload.ts`,
`editor-autosave.ts`, `checkout-client.ts`, `links.ts`, part of `hub.ts`, `api/art/upload/route.ts`, parts of
`api/checkout/route.ts`, `app/cart/page.tsx`; in paper-next `src/lib/builder-art.ts` (head), `builder-embed.ts`.
All paths below are relative to `/home/user/builder-pinatagrams` unless prefixed with another repo.

---

## 1. What this part is and does

### 1.1 Two flows, one URL

- `/design` is served by `src/app/design/page.tsx`. It reads the `x-pg-flow` request header stamped by
  `src/middleware.ts` from `src/lib/flow-version.ts`. `flowForHost()` returns `"v2"` for every host. A
  `?flow=v1` query / `pg-flow` cookie override exists only when `VERCEL_ENV !== "production"`.
  So **v2 is the only live flow in production**; v1 (`design-flow.tsx`, 2473 lines, dynamically imported so v2
  visitors never download it) is reachable only on preview/local. README states v1 sunset 2026-09-30 (today is
  after that date, and the code is still in the tree).
- `/` renders `src/v2/home/home-v2.tsx` under v2 (v1 home is `src/app/page.tsx` + `landing-overlay.tsx` +
  `builder-preview.tsx` + `promise-line.tsx`).
- `/cart` (`src/app/cart/page.tsx`) redirects to `/design?step=deliver` under v2; the 1693-line
  `cart-view.tsx` is v1-only.

### 1.2 v2 journey (`src/v2/design/design-flow-v2.tsx`, the orchestrator)

Four steps on one client page: **Design -> Card -> Inside -> Deliver & pay**.

- Server entry `src/v2/design/design-page-v2.tsx`: resolves host/variant (`requestContext`), fetches hub
  catalog + price + reviews, resolves deep-link preset server-side (`?design=`, `?occasion=`, `?style=`,
  `?make=photo`, `?step=`, `?edit=`, `?discount=`, `utm_content` via `UTM_PRESETS`, which is empty), and passes a
  `Preset` to the client. Hub down -> `HubDown` screen (mailto contact).
- Client state: one `V2Draft` (`src/v2/lib/draft.ts`): graphic, styleId (+ "auto-follow design" flag),
  message parts (body/from, legacy "to"), filling, add-ons, date (ymd or "soonest"), carrier, recipient
  (address fields or a saved-address id / "new" = someone else), guarantee add-on.
- Navigation is history-backed: each step is a `history.pushState` entry carrying `pgDepth`; a full-screen
  `Sheet` pushes its own `pgSheet` entry; View Transitions where supported. `resolveRestore()` (pure, in
  `src/v2/lib/`) decides on load whether to restore a draft, a parked draft, a resumed last cart line, or a
  preset.
- Step 1 (`step-design.tsx`): occasion chips, a strip of designs (best sellers / occasion collections from
  `src/v2/lib/catalog-server.ts`, which imports the `public/*.json` files at build time), full library in a
  full-screen sheet (`sheets.tsx` lazy-loads `src/app/design/graphic-library.tsx`, which fetches
  `/graphics.json`, `/library-index.json`, `/popular.json`, `/collections.json` on the client), long-press
  "quick look", "make your own" -> editor (`editor-view.tsx` -> `src/app/design/editor-shell.tsx` ->
  `editor.tsx`), body style picker.
- Step 2 (`step-card.tsx`): message body + "From" with starter messages (`src/v2/lib/message.ts` STARTERS per
  occasion). Composed message is `body` + `\nFrom: Name` (v1 composed `body\n— from`).
- Step 3 (`step-inside.tsx`): filling + add-ons (rules from hub catalog; `PREFIX_FILLINGS` design-prefix
  defaults).
- Step 4 (`step-deliver.tsx`, `recipient.tsx`, `order-summary.tsx`, `discount-box.tsx`, `dry-run.tsx`):
  date calendar (`src/app/design/date-calendar.tsx`), carrier (FedEx 2-Day exact date / USPS window),
  address (`address-search.tsx`: Google Places through `/api/address`, Photon fallback direct from browser),
  saved addresses, "add another pinata", order summary, discount, guarantee, "Continue to payment".
- Checkout: `startCheckout()` in `src/lib/checkout-client.ts` -> `POST /api/checkout` -> Shopify draft order
  -> redirect to the invoice URL. Lines are moved from cart to a `PendingOrder`; `PendingBanner` polls
  `/api/order-status`.

### 1.3 The editor (`src/app/design/editor.tsx`, 1932 lines, react-konva)

Shared by v1, v2 (`EditorView`), and the staff embeds (`/embed/design`, `/embed/sample`).

- Document model (`src/lib/design-document.ts`): `DesignDocument` v2 = one of 8 templates + slots, each slot
  `photo | text | null`. Artboard 8.0 x 3.9 in at 300 DPI = **2400 x 1170 px**. Gutter 20 px. Text: fonts
  classic / bold (Poppins) / party (Arbotek), 4 colour swatches, min 48 px, max 300 chars per box.
  No free-form canvas, no layers, no stickers; the "graphic library" is a picker of finished label art, not
  clip-art inside the editor.
- Photo ingest (`editor.tsx:259-319`): file -> canvas -> **data URL** stored inside the document, laddered down
  to fit a storage quota (550k chars JPEG / 900k PNG; long edge down to 1280 px, quality to 0.55). DPI warning
  threshold 110 effective DPI.
- Save (`commitDesign`, `editor.tsx:1149-1197`): exports the live Konva layer with
  `toCanvas({ pixelRatio: px.width / (px.width*geo.scale) })`, then `saveDesignArt(doc, { canvas })`
  (`src/lib/design-upload.ts`): `toPrintBlob` (`src/lib/print-png.ts`) forces exactly 2400x1170, stamps
  300 DPI (pHYs / JFIF), JPEG q0.9 if any photo slot else PNG, sha256 of the bytes, then
  `@vercel/blob/client upload()` to `builder-art/<uuid>/front.{jpg|png}` and a `design.json` sidecar
  (both `access: "public"`), token from `/api/art/upload`. A headless path `renderDesignCanvas(doc)`
  (`src/lib/design-render.ts`) re-renders from the document when no stage is mounted (cart re-save).
- Autosave: IndexedDB `pinatagrams-builder` / `kv` / `editor-autosave` (one slot, 7 days), sessionStorage
  fallback `pinatagrams-editor-autosave`; "Continue your design?" prompt on reopen.

### 1.4 What the print file is (and is not)

| Property | Value |
|---|---|
| Size | 2400 x 1170 px, stamped 300 DPI = 8.0 x 3.9 in trim. **No bleed, no safe-area marks.** |
| Format | JPEG q0.9 (any photo) or PNG (text only). Text is rasterised. |
| Colour | sRGB canvas output. No ICC profile embedded, no CMYK. |
| Fonts | Poppins + Arbotek, rendered by the shopper's browser (whatever loaded at export time). |
| Photos | Already downsampled to <= 1280 px long edge and JPEG-compressed to fit localStorage quota **before** being placed, then re-encoded at export (double JPEG). A full-label photo is therefore at most ~160 DPI effective, often less. |
| Authority | Rendered and hashed entirely in the browser. The server never re-renders; it only checks URL host + sha format. README milestone "server-authoritative 300-DPI render" was never built. |

What paper-next expects (`paper-next/src/lib/builder-art.ts:1-90`): an https URL on the exact builder Blob
host (same hostname hard-coded in `src/app/api/checkout/route.ts:299-303`) or `cdn.shopify.com`, a
`_frontGraphicSha256` that matches the bytes, PNG/JPEG/WebP by content sniff, 1 byte..12 MB. It copies the
file to its own private store at ingest. I found **no dimension / aspect / DPI check** in paper's
`builder-art.ts`, `content/index.ts` or `cards/*` (grep for 2400/1170/aspect returned nothing), so the
2400x1170 contract is enforced only by the builder client. The contract matches as far as it is checked.

### 1.5 State persistence and cart model (all client-side; `src/lib/flow.ts`)

- **localStorage**: cart `pinatagrams-builder-cart` (`CartLine[]`, including the full `DesignDocument` with
  photo data URLs and a preview data URL), pending orders `pinatagrams-builder-pending-v2` (max 5, 30 days),
  legacy `pinatagrams-builder-pending`, `pinatagrams-builder-supersede`, `pinatagrams-builder-discount`,
  `pinatagrams-builder-addresses` (max 8 recipient addresses).
- **sessionStorage**: v1 draft `pinatagrams-builder-draft`; v2 `pinatagrams-v2-draft`, `-parked`, `-order`,
  `-preset`; `pinatagrams-builder-filling-auto`; editor autosave fallback.
- **IndexedDB**: editor autosave. **In memory**: upload job map keyed by `designKey` in `design-upload.ts`.
- **Server**: nothing. No account, no saved designs, no server cart. README lists "builder_* schema on Neon"
  as a later milestone. The only server artefacts are the public Blob art + sidecar (deleted by cron after 90
  days, `src/app/api/cron/cleanup-art/route.ts:21`) and the Shopify draft order.
- Cart invariants: one address and one carrier per order; `forTheWire()` strips design doc and preview before
  POST; the server re-prices from ids. v2 has no quantity control (qty is 1 unless a legacy line carries more).

### 1.6 v2 home (`src/v2/home/home-v2.tsx`)

Server component. Promise chips (soonest FedEx arrival, price, rating), hero, occasion chips, best sellers,
"Put their face on it" (`/design?make=photo`), body styles, reviews, corporate link. A storefront variant with
`showLanding=false` redirects to `/design`. An "all-in" layout exists but is hard-disabled
(`const allInLayout = false as boolean`, line 75, "TEST 2026-11-06").

### 1.7 `public/`

- `graphics.json` (399 KB): `{generatedAt: 2026-07-06, source, graphics[494], products[533]}`. Its own
  `source` string says: "shopify pinatagram.myshopify.com via MCP snapshot — replace with a hub
  /api/public/graphics endpoint once the admin.btal app has read_products scope — client-specific designs
  excluded at generation". `products` carries Shopify variant GIDs and SKUs.
- `library-index.json` (29 KB): per-design tags `{r: recipients, v: vibes, m: months}` for 504 codes.
- `popular.json`: 49 design codes, "sales-ranked, trailing 365d (volumes withheld)", dated 2026-07-02.
- `collections.json`: `{birthday: [6 codes]}`.
- `pinatas/*.png` (19 body cut-outs, fallback when hub has no `cutoutUrl`), `box-open.jpg`, logo.
- No robots.txt / sitemap / manifest in `public/`.

---

## 2. External platforms (as touched from my scope)

| Platform | Direction / use | Where |
|---|---|---|
| Vercel Blob (client upload) | browser -> Blob, token from `/api/art/upload`; public objects under `builder-art/` | `src/lib/design-upload.ts:154-165`, `src/app/api/art/upload/route.ts` |
| Shopify | draft order + invoice URL via `/api/checkout`; library art served from `cdn.shopify.com` with CDN resize (`cdnThumb`) | `checkout-client.ts`, `graphic-library.tsx`, `home-v2.tsx:492` |
| Hub (admin.btal) | catalog, pricing, reviews, hub graphics, delivery config, variant profile (server-side fetch; client price fetch in 3 places) | `src/lib/hub.ts`, `src/v2/lib/server.ts` |
| Google Places | via own `/api/address` proxy | `src/app/design/address-search.tsx` |
| Photon (photon.komoot.io) | **direct browser call** fallback autocomplete, sends typed address text | `address-search.tsx:227` |
| PostHog / GA4 / Meta pixel / OpenAI ads pixel | funnel events (`editor_opened`, `begin_checkout`, `purchase_confirmed` ...); `ph-no-capture` on custom art | `design-flow-v2.tsx`, `box-thumb.tsx`, `pending-banner.tsx:13` (`openAiCheckoutUrl`) |
| Browser APIs | IndexedDB, localStorage, sessionStorage, View Transitions, Web Animations, `navigator.vibrate`, SubtleCrypto sha256 | various |

No Anthropic/OpenAI model calls, no Stripe, no email in this scope.

---

## 3. Cross-app links

- **admin.btal (hub)**: `NEXT_PUBLIC_HUB_URL` (default `https://admin.betterthanaletter.com`), `/api/public/*`
  catalog/price/reviews/graphics. Hub is authoritative for body styles, stock, fillings, add-ons, prices,
  delivery calendar, storefront variant, hub-uploaded graphics (art + sha). `public/graphics.json` is a stale
  stand-in for a hub `/api/public/graphics` endpoint that does not exist yet.
- **paper-next**:
  - Print hand-off: draft-order line properties `_frontGraphic`, `_frontGraphicSha256`, `_designJson`
    (`src/app/api/checkout/route.ts:834-862`); paper pins the same Blob hostname
    (`paper-next/src/lib/builder-art.ts` `BUILDER_ART_HOST`) and copies the art at ingest. Hostname is
    duplicated as a literal in both repos.
  - Staff embeds: `/embed/design`, `/embed/sample` framed by paper (`src/lib/embed.ts` <->
    `paper-next/src/lib/builder-embed.ts`, env `BUILDER_EMBED_ORIGIN` on paper, CSP `frame-ancestors
    https://paper.betterthanaletter.com`), postMessage contract ready/init/close/choice/held/pick-state.
    `isBuilderDesignDocument` in paper is a hand-copied validator of the builder's `DesignDocument` type.
    `src/app/embed/sample/embed-sample.tsx` imports `src/v2/design/flow.module.css`.
- **my-betterthanaletter**: only by link — `CORPORATE_URL = https://www.pinatagrams.com/pages/corporate`
  (`src/lib/links.ts`), i.e. the builder sends bulk buyers to the Shopify marketing page, not to
  my.betterthanaletter.com. Paper separately accepts portal art via `PORTAL_ART_HOST` (not builder code).
- **alpaca-card, makeasite**: no references in my scope.
- **"pinatagrams" MCP connector** (open_designer / create_checkout / price_order / list_designs): not
  referenced anywhere in `src/app/design`, `src/v2` or `public`. Its own description says custom art is not
  available through it and points to builder.pinatagrams.com; it uses design CODES, the same vocabulary as
  `?design=CODE`.

---

## 4. Status

- **Live**: v2 home, v2 four-step flow, shared editor, library, embeds.
- **Dead in production (still shipped in repo)**: `src/app/design/design-flow.tsx` (2473),
  `recipient-form.tsx`, `src/app/cart/cart-view.tsx` (1693), v1 home (`app/page.tsx` v1 branch,
  `landing-overlay.tsx`, `builder-preview.tsx`, `promise-line.tsx`), `FlowDraft`/`saveDraft`/`loadDraft` in
  `lib/flow.ts`, the `?flow=` override, and a large share of `globals.css` (4601 lines).
- **Dead inside v2**:
  - `home-v2.tsx:75` `allInLayout = false as boolean` makes the whole all-in hero, `ReviewSlider`,
    `OrderCountdown`, `StickyCta`, `heroPhotos`, review scoring, closing section and `extra` unreachable;
    the inner `allInLayout ? ... : ...` at line 385 sits inside the `!allInLayout` branch and can never be
    true even if the flag is flipped.
  - `Problem` kind `"email"`, `prefs.email`, `emailProblem` (`src/v2/lib/address.ts`), `touched.email`,
    `StepDesign` `status` prop, `Stage` `empty` prop, `ADDRESS_IDS.phone`.
  - CSS: `flow.module.css:685 .stageSkeleton`, `steps.module.css:44 .muted`, `:313 .links`,
    `:356/:963 .fieldPair`, `:839 .sheetGroup`, `ui.module.css:349/363/629 .check` have no TSX consumer.
    No large duplicated blocks found between modules; the duplication is v2 modules vs `globals.css`
    (editor, library, calendar, box-preview still style from global class names).
- **Half-built / placeholders**: `UTM_PRESETS` empty; `collections.json` has one collection; Checkered style
  "not yet offered" with a 4-step checklist in `hub.ts`; Chonky never offered; server-side render milestone.
- **Tests**: `tests/embed.test.mjs`, `tests/styles.test.mjs`, `tests/openai-ads.test.mjs` only. Nothing
  covers the editor, export size, `resolveRestore`, `computeOrder`, address validation, storage plumbing,
  or the checkout client. The pure functions in `src/v2/lib` are test-shaped but untested.

---

## 5. Roadmap & notes found (my scope + README)

**Order source of truth / server state**
- README: "builder_* schema on Neon — later milestone"; "server-authoritative 300-DPI render" milestone;
  `PENDING_RENDER_UPLOAD` placeholder mention (the code now refuses unsaved art instead).
- `public/graphics.json` `source`: replace snapshot with hub `/api/public/graphics` "once the admin.btal app
  has read_products scope".

**v1 sunset / flow versions**
- `src/app/design/page.tsx:30`: "v2 visitors — everyone in production since v1's sunset — never download it."
- README: v1 sunset 2026-09-30; stale "Current state (B2C flow v1)" and Milestones 1-6 sections.
- `src/app/cart/page.tsx`: old `/cart` links land on step 4.

**Pricing / landing experiments**
- `src/v2/home/home-v2.tsx:70-75`: "TEST 2026-11-06 ... Builder starts fell from ~40% to ~26% of sessions
  after the all-in landing went live; this isolates the layout from the price. Flip back to `allIn`."
  Still in test state a month later.
- README: "quote/gift still ship an older pink/teal palette — alignment is a separate decision".

**Product catalog**
- `src/lib/hub.ts`: Checkered `NOT_YET_OFFERED` + 4-step enable checklist; Chonky never.
- README: "port the real pinatagrams.com blackout logic".

**Compatibility shims (each is a delete-later note)**
- `step-card.tsx:58-68` legacy "to" message part; `dry-run.tsx:32` deprecated Shopify price field;
  `checkout/route.ts:319` "`discountCode` kept for older cart clients mid-deploy";
  `checkout/route.ts:841-852` carts saved before the sha existed; legacy pending-orders key.

**Embeds / B2B**
- README item "6. betterthanaletter.com embed (iframe/postMessage)"; "Still to do: GitHub repo + Vercel git
  integration, DNS" (stale — it is deployed).

**Explicit mentions requested by the brief**
- AI/chat/agent/MCP/LLM: none in my scope except (a) the OpenAI **ads pixel** (`pending-banner.tsx:13`,
  README 58-67 — "same public pixel ID as Shopify's official ChatGPT app") and (b) "via MCP snapshot" in
  `graphics.json`.
- QR: one comment, `design-flow.tsx:643` "Deep links (ads, QR codes): ?design=CODE preselects that graphic".
  No QR generation, no digital products.
- Quoting/price book: prices come from hub; client fetches price in three places; no quote tool here
  (a separate `quote-pinatagrams` repo exists outside the six).
- Campaigns / CRM / lead finding: none. Address validation: autocomplete only (Google/Photon) plus regex
  checks; no deliverability validation (USPS/EasyPost) on the client.
- Alpaca Card: none. Merging/splitting apps: only the embed relationship with paper.

---

## 6. Bugs

1. **Order total and analytics value include a pinata that is not being bought ("Someone else" mode)** —
   `src/v2/design/design-flow-v2.tsx:1142` (`valueCents: order.total`), `:1191-1206` (`payOrderFirst`),
   `:1368`; `src/v2/lib/order.ts` `computeOrder`. With recipient mode "new" the in-progress pinata cannot join
   the current order, the bar offers "Check out my order first", and `payOrderFirst` checks out only the cart
   lines — but the summary/"Total" and the `begin_checkout` / `purchase_confirmed` value are computed with
   the in-progress pinata included. Scenario: one pinata in cart, start a second for a different person, tap
   "Check out order": displayed total and reported conversion value are roughly double what Shopify charges.
   Severity medium (wrong number shown at the pay button, inflated ad/analytics revenue). Confidence
   confirmed by reading; not executed.

2. **Placeholder text can be printed** — `src/app/design/editor.tsx:1888-1907` (confirm panel),
   `:1034` (`addTextTo`), `:1149` (`commitDesign`). "Use this design" with an empty box opens the
   "some boxes are empty" confirm; `confirmEmpty` is never reset by later edits. Tapping "Words" on an empty
   box creates a text slot with `""`; "Use it anyway" then calls `commitDesign` directly, and the live-stage
   export includes the grey "Your text" placeholder (rendered at 0.35 opacity) in the 2400x1170 file.
   Severity medium for the affected order (wrong print), low frequency. Confidence likely.

3. **Print resolution is silently capped by browser storage quota** — `editor.tsx:192-319`. Photos are
   reduced to <= 1280 px long edge / JPEG q>=0.55 so the document fits in localStorage, then that copy is what
   gets exported. A sharp 12 MP phone photo on the whole-label template prints at about 160 DPI; the DPI
   warning (threshold 110) will not fire. This is a design defect that behaves like a bug: the "300 DPI" stamp
   on the file is not true of photo content. Severity medium. Confidence confirmed.

4. **Photo placed with a stale template** — `editor.tsx:931-965` (`onUpload`). The slot rect and template are
   captured before the async ingest; switching template while a large photo decodes places it with the old
   rect's crop/offset, or drops it silently if the new template has fewer slots. Severity low. Confidence
   likely.

5. **Editor remounts on save in v2** — `src/v2/design/editor-view.tsx:76`
   (`key={existing ? "edit" : \`new:${startText ?? ""}\`}`) with `design-flow-v2.tsx:913-932`. Saving a new
   design sets `draft.graphic` (so `existing` becomes truthy) while the editor view is still mounted
   (`closeEditor` uses async `history.back()`); the key flips, the editor remounts once, re-decodes photos
   and fires a spurious `editor_opened {mode:"edit"}` before popstate closes it. Severity low (wasted work on
   slow phones, polluted funnel event). Confidence likely.

6. **No unsaved-changes guard in the v2 editor** — `editor-view.tsx` does not pass `onDirtyChange`; Back
   from the editor discards work without a prompt and relies on the autosave "Continue your design?" on the
   next open. Autosave has one slot, so starting a different design overwrites it. Severity low. Confirmed.

7. **`home-v2.tsx:385`** inner `allInLayout` branch is unreachable in both flag states (it is nested in the
   `else` of the same flag). Flipping the flag back will not restore the "Everything included" list in the
   classic hero as the code suggests. Severity low. Confirmed.

8. **`Sheet` history coupling** — `src/v2/ui/sheet.tsx:86-104`. The cleanup calls `history.back()` when a
   full sheet closes by any non-Back route. If the flow pushes a step entry in the same tick as closing a full
   sheet (e.g. picking a design in the library that also advances), `history.state.pgSheet` no longer equals
   the token, so the sheet entry stays in the stack as a dead Back stop; conversely an effect re-run on
   `full` prop change pops and re-pushes. I verified the mechanism but not a concrete flow path that
   advances a step from inside a full sheet. Severity low. Confidence suspect.

Not bugs but hazards: `Konva.hitOnDragEnabled = true` set as a module-level global at `editor.tsx:119`;
`sheet.tsx:11-20` adds a document-level capture listener at module load that is never removed.

---

## 7. Security & data-integrity concerns

- **Open upload endpoint** — `src/app/api/art/upload/route.ts`. No auth, no CAPTCHA, in-memory per-IP rate
  limit (30/min per serverless instance, so not a real limit), any path under `builder-art/`, PNG/JPEG/JSON up
  to 12 MB, `addRandomSuffix: false`, public access. Anyone can use the company Blob store as free public
  image hosting on the store's domain until the 90-day cron. Whether an existing object can be overwritten
  depends on the `@vercel/blob` 2.x default (`allowOverwrite` is not set anywhere in the repo, so the default
  applies); the sha256 check in paper is what actually protects print integrity. Medium.
- **Print art is client-authoritative** — the server checks only host regex and sha format
  (`checkout/route.ts:834-852`). A modified client can submit any image (any size, any content) as
  `_frontGraphic` with a matching sha. Paper does not check dimensions. This is a content-moderation and
  print-quality hole more than a money hole. Medium.
- **Customer photos are public URLs** — custom designs (often faces of children) are uploaded
  `access: "public"` at unguessable-UUID paths before any payment, with a `design.json` sidecar that embeds
  the source photos as data URLs. Paper moves its copy to a private store, but the builder's copy stays public
  for 90 days, including for abandoned carts. Medium (PII).
- **PII in localStorage** — up to 8 recipient names/addresses, message text, and photo data URLs persist
  indefinitely on shared devices; there is no "clear my data" control. Low-medium.
- **Third-party address leak** — `address-search.tsx:227` sends keystrokes of a recipient address straight
  to photon.komoot.io from the browser, bypassing the `/api/address` proxy. Low; check privacy policy.
- **Hard-coded Blob hostname** in two repos (`checkout/route.ts:303`, paper `builder-art.ts`); a store
  migration breaks checkout and ingest until both are changed. Not a secret.
- `public/graphics.json` publishes Shopify variant GIDs, SKUs and the shop's myshopify domain. Not secret,
  but it is the whole catalog with print-file URLs (full-resolution label art is publicly downloadable).
- Money math in my scope is display-only (server re-prices) — except bug 1, where display disagrees with
  the charge.
- Time zones: delivery math is in `src/lib/delivery` / `src/v2/lib/dates.ts` using shop time (America/Chicago)
  consistently as far as I read; `OrderCountdown` uses `suppressHydrationWarning` to paper over
  server/client tick differences.

---

## 8. Design critique

**Good, keep**
- The `DesignDocument` template/slot model: small, serialisable, validated, renderable headlessly
  (`renderDesignCanvas`). It is the right abstraction and the natural API for automation.
- `src/v2/lib/*` pure functions (`resolveRestore`, `computeOrder`, address problems, dates, message) and the
  v2 UI kit (real inputs, native `<dialog>`, focus return, reduced-motion handling). Accessibility care is
  well above average.
- Server re-pricing from ids; refusing unsaved/unhashed art at checkout instead of at print time; sha256
  fingerprint carried end to end to paper.
- Dynamic imports keep editor/library out of the first load.

**Fragile**
- Everything the shopper owns lives in browser storage. Clearing site data, switching device, or an in-app
  browser (Instagram/Facebook webviews, where the ads land) loses the cart; storage-full handling is
  elaborate precisely because photo data URLs are stored in localStorage. This also dictates print quality
  (bug 3). Uploading the original photo to Blob at ingest and storing a URL would remove the quota ladder,
  the double JPEG, most of the storage-error code, and raise print resolution.
- Client-rendered print file: font loading, device canvas limits (iOS canvas memory) and browser JPEG
  encoders decide what gets printed. A server render from `design.json` (already uploaded) would make the
  output deterministic and allow bleed/safe-area and moderation.
- No bleed. If the label is trimmed or applied with any tolerance, edge-to-edge photos will show white
  slivers; ask the print floor.
- History-driven navigation with three independent markers (`pgDepth`, `pgSheet`, URL params) and a patched
  `replaceState`; works, but every new sheet/step interaction is a chance for a stuck Back entry.
- `design-flow-v2.tsx` is a ~1400-line component holding all state and effects with refs mirroring state
  ("the refs mirror state a render later", line 426). A reducer + context would be easier to reason about.

**Duplicated**
- v1 and v2 implement the same journey twice: PO-box regex and address validation (`recipient-form.tsx` vs
  `src/v2/lib/address.ts`, with different regexes), message composition ("— Name" vs "From: Name"),
  `DEFAULT_MESSAGE_CARD` (`design-flow.tsx` and `src/v2/design/stage.tsx`), design-prefix filling defaults
  (`DESIGN_FILLINGS` vs `PREFIX_FILLINGS`), occasion seeds, carrier labels, price fetching (3 call sites).
- Library data exists three times: Shopify (truth), `public/graphics.json` snapshot (5 months old), and the
  same JSON bundled into the server via `catalog-server.ts` imports. New Shopify designs do not appear until
  someone regenerates and redeploys.
- `DesignDocument` validation is copied into paper-next; the Blob hostname is copied into paper-next.
- Two stars components (`src/app/stars.tsx`, `src/v2/ui/stars.tsx`), two homes, two carts.

**Delete**
- v1. To remove it: (1) move the shared files out of `src/app/design/` — `editor.tsx`, `editor-shell.tsx`,
  `graphic-library.tsx`, `box-preview.tsx`, `date-calendar.tsx`, `address-search.tsx` — into `src/v2` or
  `src/editor`; (2) delete `design-flow.tsx`, `recipient-form.tsx`, `app/cart/cart-view.tsx` (keep the
  redirect), v1 branch of `app/page.tsx`, `landing-overlay.tsx`, `builder-preview.tsx`, `promise-line.tsx`,
  `app/stars.tsx`, `cart-link.tsx` if unused by v2 chrome; (3) drop `FlowDraft`/`saveDraft`/`loadDraft` and
  the v1 draft key from `lib/flow.ts`; (4) remove `flow-version.ts`, the `x-pg-flow` middleware stamp and the
  `?flow=` override; (5) prune `globals.css` (4601 lines) down to what the shared editor/library/calendar
  still use, ideally converting those to CSS modules; (6) update README. Roughly 6-7k lines of TSX and a few
  thousand lines of CSS go away. Risk is low: nothing in production routes to v1.
- The all-in landing branch in `home-v2.tsx` once the test is called, or put it behind the variant profile
  instead of a compile-time constant.
- Dead props/kinds listed in section 4.

**Over-engineered**
- Storage plumbing (blocked/full/memory fallback, three stores, supersede keys, legacy migrations) for what
  is a one-item-most-of-the-time cart.
- Hand-rolled confetti, long-press, toast, announcer are fine; the cost is in the history machinery.

**Hook points for an AI / chat-driven design or order builder**
- `DesignDocument` JSON is a clean target for a model: choose template, fill text slots, reference photo
  URLs. `renderDesignCanvas(doc)` + `saveDesignArt(doc)` already turn a document into print art without the
  editor UI (client-side today; a server port is the missing piece for an agent that has no browser).
- Deep links are a ready "tool call" surface: `/design?design=CODE&occasion=&style=&make=photo&discount=
  &step=&edit=`; `Preset` / `draftFromPreset` / `applyPreset` map them into flow state; `UTM_PRESETS` is an
  empty table meant for exactly this. Missing params for chat hand-off: message text, from, date, carrier,
  filling, add-ons, address — adding them to `Preset` would let a chat pre-fill all four steps.
- `startCheckout({lines, ...})` is the single path to `/api/checkout`; a server-side equivalent taking the
  same `CartLine` wire shape is what the existing pinatagrams MCP `create_checkout` should share (I could
  not confirm from my scope that it does; if it re-implements pricing/validation there are two order
  builders).
- `STARTERS` (message suggestions per occasion) and editor `startText` are the obvious insertion points for
  generated copy.
- The embed postMessage contract (init with a document, receive `choice` with art URL + sha) lets any host
  page — my.betterthanaletter.com, a chat UI — drive the editor in an iframe if `frame-ancestors` is widened.
- The MCP connector's stated gap ("custom art is not available through this connector yet") is closed by a
  server render of `DesignDocument`.

---

## 9. Open questions for the owner

1. v1 passed its 2026-09-30 sunset. Is there any reason (a client storefront, a staff habit) not to delete it now?
2. The all-in landing test (2026-11-06) is still hard-coded off. What was the result, and should the layout be a per-storefront setting in the hub rather than a code constant?
3. Does the label get trimmed or applied edge-to-edge? Is the lack of bleed and the sRGB/JPEG output acceptable to the print floor, and have low-resolution photo labels been a complaint?
4. Is it acceptable that customers' photo designs sit at public (unguessable) URLs for 90 days, including for unpaid carts?
5. Should shoppers be able to resume a design or cart on another device (needs accounts or a magic link + server storage)? This is the same decision as "where does the order live before payment".
6. Who regenerates `public/graphics.json` / `popular.json`, and how often? Should the hub own the design library (the note in the file says that was the plan)?
7. The builder sends bulk buyers to `pinatagrams.com/pages/corporate`, while the MCP connector sends them to my.betterthanaletter.com. Which is the intended corporate entry point?
8. Message signature format changed from "— Name" (v1) to "From: Name" (v2). Does anything downstream (paper card layout, signature handling in `paper-next/src/lib/cards/signature.ts`) parse the old form?
9. Is Photon (a free third-party geocoder) an approved fallback for recipient addresses, and is real address validation wanted before checkout?
10. Is the pinatagrams MCP connector meant to share the builder's `/api/checkout` validation and pricing code, or is it a separate implementation?
