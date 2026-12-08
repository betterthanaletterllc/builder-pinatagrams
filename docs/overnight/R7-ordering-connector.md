# R7 — The "pinatagrams" ordering connector (branch `feat/ordering-mcp`)

Reviewer R7. Read-only review of `/home/user/builder-ordering-mcp` (one commit, `e6bb78d`, 2026-11-24,
"get_catalog: side-view, in-box and open-box photos for mockups") against `main` at
`/home/user/builder-pinatagrams` (`8c11d64`, 2026-12-02). Cross-checked against the hub
(`/home/user/admin.btal/src/app/api/public/catalog/route.ts`) and the earlier notes B1/B2.

**How I compared.** The clone is shallow, so git reports no merge base. I measured the branch against every
commit on main: the nearest is `31bc602` (2026-10-02), 57 files / +16,126 / -395. So the branch is
"main as of 2 October plus the connector"; main has moved about 40 commits since. All "branch adds" statements
below are the diff `31bc602..HEAD`; all "drift" statements are the diff `HEAD..main`.

**Coverage.** Read in full: `src/app/api/mcp/route.ts`, `src/app/api/mcp/render-probe/route.ts`,
`src/lib/mcp-http.ts`, `src/lib/order-tools.ts`, `src/lib/app-mode.ts`, `src/lib/mcp-tools/{checkout,price,quote,catalog,designs,designer}.ts`,
`src/lib/render/{index,images}.ts`, the branch's diffs to `checkout/route.ts`, `hub.ts`, `variant.ts`,
`webhooks.ts`, `middleware.ts`, `README.md`, `package.json`, `next.config.mjs`, `vitest.config.mts`, and the
JavaScript of `src/mcp-app/designer.html` (the CSS, lines 1-168, was skimmed). Partly read:
`src/lib/paper-contract.ts` (first 140 lines plus its export list), `src/lib/render/{scenes,text,fonts}.ts`
(escaping only). Tests (about 6,500 lines in 12 files) were read for what they assert, not line by line.
**Tests were not run**: there is no `node_modules` in either checkout and installing was out of scope.
Nothing was called over the network; statements about what is deployed come from the README and from the
connector text visible in this session, not from probing the live server.

---

## 1. What it is, mechanism level

One codebase, two Vercel projects. `APP_MODE=mcp` turns the builder into a different product:

- `src/middleware.ts:33-50` — in mcp mode every path is a 404 except `/api/mcp`, `/api/mcp/*` and
  `/.well-known/*`; `/api/cron/*` answers a no-op 200 (the storefront's three crons in `vercel.json` fire on
  both projects). In storefront mode `/api/mcp` answers 404 (`src/lib/mcp-http.ts:147`).
- `src/lib/mcp-http.ts` — a hand-written, stateless Streamable-HTTP shell: one JSON-RPC exchange per POST, no
  sessions, no SSE. Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`,
  `resources/read`, `resources/templates/list`. Protocol versions 2024-11-05 through 2025-11-25.
- `src/lib/order-tools.ts` — the registry: a plain object of `{description, inputSchema, annotations, handler(args)}`.
  Handlers get **only the arguments** (no request, no caller identity). No zod; each tool hand-validates.
- `src/app/api/mcp/route.ts` — server name `pinatagrams-ordering` v0.4.0, a long `instructions` string,
  `maxDuration = 60`.

### Tools
| Tool | What it actually does |
|---|---|
| `get_catalog` | `getCatalog()` (hub `/api/public/catalog`, **no host scope**, 3 s timeout, last-good fallback up to 24 h) projected by `catalog.ts`: styles with stock flag and three photo URLs, fillings with add-on rule, add-ons, shipping per unit, graphic upcharges, earliest/latest dates. No base piñata price. |
| `get_delivery_options` | Same catalog, `delivery.ts` rules; earliest/latest and optionally whether one date works. |
| `list_designs` | `public/graphics.json` (494 Shopify library designs compiled into the build, generated 2026-07-06) plus the hub's uploaded graphics; search by words/occasion; returns design codes. |
| `price_order` | Fetches hub catalog (scoped to `MCP_HOST`) and hub price with a cache-buster on every call, then re-implements the checkout route's arithmetic (`price.ts:460-623`). 1-20 lines, qty 1-25. Accepts `custom` graphic "for reference". |
| `create_checkout` | `dry_run` (default) = validate + `price_order` + delivery check, returns a preview. `dry_run:false` + `confirm:true` = builds `CartLine[]` and **calls the storefront's `/api/checkout` POST handler in-process** with a synthetic `Request` (`checkout.ts:1035-1108`): Host = `MCP_HOST`, `x-pg-flow: v2`, the caller's `x-forwarded-for`, body `source:"mcp"`. Returns Shopify's `invoiceUrl` as `continue_url`, plus `draft_order_id` and `nonce`. Caps: 5 lines, 10 per line, one address, no custom art. |
| `update_checkout` | Same path with `supersedes {draft_order_id, nonce}`; verifies the old draft is unpaid, builder-tagged and the nonce matches before creating; the route deletes the old draft afterwards. |
| `cancel_checkout` | Reads the draft, checks unpaid + `builder` tag + nonce (timing-safe), then `draftOrderDelete`. |
| `get_checkout_status` | One `draftOrder(id)` read → open / paid / gone / unknown. No nonce needed. |
| `quote_bulk` | POSTs to hub `/api/public/quote` (15-50,000 units), projects the answer, returns `https://my.betterthanaletter.com` as where to order. Places nothing. |
| `open_designer` | Returns prefill + catalog + 24 designs as `structuredContent` and points at the `ui://pinatagrams/designer.html` resource: a 64 KB single-file app the chat host renders in an iframe. The app calls `price_order`, `list_designs` and `create_checkout` (dry run, then confirm with its own UUID) through the host bridge. |

Also on the branch: `/api/mcp/render-probe` (public GET that renders a box photo / print label / open-box
scene with a caller-supplied message via resvg + sharp) and `src/lib/render/*`. No tool uses the renderer; it
is a "Phase 0 probe" left deployed.

### What the branch changed in shared storefront code
- `src/app/api/checkout/route.ts`: accepts `source:"mcp"` and `agent`; adds the `mcp` tag after
  `builder`/`variant-*` (line 1112) and the order attributes `_orderSource` / `_orderAgent` (sanitised to
  `[A-Za-z0-9 ._/:-]`, 64 chars).
- `src/lib/webhooks.ts`: never registers the orders/paid webhook in mcp mode (the MCP project has its own
  Shopify app; a second subscription would be signed with the wrong secret).
- `src/lib/variant.ts`: `mcp.pinatagrams.com` added to the hosts where a fallback profile is "expected".
- `src/lib/hub.ts`: types for `profileUrl`, `inBoxUrl`, `openBoxUrl`.
- `src/lib/paper-contract.ts` (672 lines) + two golden tests: constants and validators describing what Paper
  reads off a builder draft, "frozen 2026-10-15". Imported only by tests and one fixture — it guards nothing
  at runtime, and the route keeps its own private copies of every literal.
- `package.json`: `vitest`, `@resvg/resvg-js`, `sharp`; a `test` script. Main still has no `test` script.

---

## 2. Auth model

**There is none, by design.** `mcp-http.ts:9-11`: "this server is PUBLIC by design — payment on Shopify's
hosted checkout is the only gate an order needs". No OAuth, no API key, no capability URL, no session, no
client registration. `/.well-known/*` is let through the middleware but no route exists there, so there is no
OAuth metadata either.

- The only request check is the `Origin` header (`mcp-http.ts:100-108`): a present Origin must be one of six
  (mcp.pinatagrams.com, claude.ai, claude.com, chatgpt.com, chat.openai.com, platform.openai.com) or
  `MCP_ALLOWED_ORIGINS`. **A request with no Origin is allowed**, so any script, curl or server can call every
  tool, including `create_checkout`. The Origin list only stops a web page driving it from a visitor's browser.
- The single gate on writes is the env flag `MCP_ORDERING_ENABLED === "true"` (create, update, cancel).
  Reads and dry runs are always on.
- Authority over an existing draft is possession of its `nonce` (32 hex, stored on the draft as
  `_builderNonce`). That part is sound: timing-safe compare, builder tag required, paid drafts refused.
- No caller identity reaches a tool handler, so there is no customer, no account, no price list, no order
  history, and no way to attribute a draft to a person. `_orderAgent` is self-reported text.

Consequence for the "one order layer" goal: this auth model cannot serve the client portal (which needs a
signed-in organisation, negotiated prices and invoicing) or Paper intake (staff) without a real identity layer.

---

## 3. Pricing: how it is computed and where it can disagree

**Inside the branch it is consistent.** `price_order` re-implements the route's maths:
`unit = hub price.unitPriceCents + graphic tier + filling.priceCents`; add-ons aggregated per id;
shipping = (FedEx: `price.shipPerUnitCents`; USPS: `pricing.uspsShipPerUnitCents`) x units. The preview is
`price_order`'s number; the charge is recomputed by the route. `price.differential.test.ts` runs both against
the same fixtures and asserts cents-for-cents equality, and documents the known asymmetries. That is good
discipline — but note it is still **two implementations kept equal by a test**, not one function.

**Against the builder on `main` it is not consistent.** The branch's route is the 2 October route. Since then
main added (all verified absent on the branch — `grep flatPrice|guaranteeCents` finds nothing):

1. **All-in flat price.** Main: `priceForVariant(await priceP, variant)` overlays the hub profile's
   `flatPrice {unitCents, shipCents}` on the price book. Branch (`route.ts:948`): `const price = await priceP`.
   The hub returns the `default` profile for any unknown host (`admin.btal .../catalog/route.ts:136-139`), and
   `mcp.pinatagrams.com` is not a configured host anywhere in the hub code. So **if the default profile carries a
   flat price (main's November commits describe a "$50 flat" storefront), the connector charges price-book
   retail + FedEx rate (fixtures: $29.99 + $15.00 = $44.99) while builder.pinatagrams.com charges the flat
   price for the same piñata.** Whether the live default profile has `flatPrice` set is database state I could
   not read; the code path is certain.
2. **Paid guaranteed date.** Main charges `guaranteeCents` per guaranteed piñata and retitles FedEx shipping
   "FedEx delivery" / "FedEx delivery — guaranteed date". The branch charges nothing for it, always writes
   "Guaranteed delivery on your selected dates" (`route.ts:1173`), and every tool description promises
   "FedEx 2-Day — guaranteed arrival on the chosen date". Where the storefront profile sells the guarantee as
   an extra, the connector gives it away and promises it in writing.
3. **Graphic upcharge wording.** On a `flat` profile (the hub's compiled default is `pricing:"flat"`),
   checkout charges no design upcharge, but `get_catalog` still reports `graphic_upcharge_cents`, and
   `list_designs` says every non-Classic design "adds the library upcharge". The quote is right; what the
   agent tells the customer beforehand is wrong.
4. **Two sources for FedEx shipping.** `get_catalog` shows `catalog.shipping.fedexCents`; `price_order` charges
   `price.shipPerUnitCents` from the price API. They are equal only while the hub keeps them equal.
5. **Catalog scope.** `price_order`, `create_checkout`, `open_designer` scope the catalog to `MCP_HOST`;
   `get_catalog`, `get_delivery_options`, `list_designs` and `render-probe` use the unscoped catalog. The day
   someone adds a hub profile for the mcp host (different carriers, add-on prices, graphic folders), the
   browse tools and the money tools describe different stores.

**Against the hub price API:** the base number *is* the hub's (`/api/public/price?qty=1&fill=filled&bodyType=standard&graphicType=custom&mode=individual&carrier=standard`),
fetched uncached. It agrees with the hub by construction; it disagrees with the hub's *profile* overlay as in (1).

**Discount codes:** the preview says "totals here do not include them". True for order codes. But the route
still zeroes the shipping line when the hub *describes* a code as free-shipping (B1's bug 1, unchanged on the
branch), so an exhausted or ineligible free-shipping code gives free shipping through the connector too.

**Bulk:** `quote_bulk` is the hub's quote engine untouched — a third pricing surface (retail builder,
flat-profile builder, bulk quote) with no shared code with `price_order`.

---

## 4. Idempotency, rate limiting, nonce, abuse

### Idempotency (`checkout.ts:944-989, 1112-1154`)
- In-memory `Map`, per serverless instance, 24 h, 200 keys. The README and the tool description say so honestly.
- The key is **optional**. A confirm without one has no protection at all.
- **Check-then-act race**: lookup (line 1126) → `prepare()` (three hub fetches) → optional Shopify read →
  `createViaRoute` → store (line 1151). Nothing marks a key "in flight". Two confirms with the same key that
  overlap, or that land on two instances, both create a draft. This is exactly the retry case the key exists for.
- A function timeout or a thrown route leaves the key unbound; the tool then tells the agent to retry with a
  *new* key (possible duplicate, acknowledged in the text).
- The map is global by key, not by caller: anyone presenting the key and the identical request gets the stored
  result, including `continue_url`, `nonce` and the address. Needs a leaked UUID; low.
- `draftOrderCreate` itself has no idempotency (B1's bug 9 still applies).

### Rate limiting
- Only two limits exist: the route's 6 checkouts/min per IP (reached because the tool forwards
  `x-forwarded-for`) and 30 Shopify draft reads/min per IP for status/cancel/update/replay. Both use
  `src/lib/rate-limit.ts`: an in-memory map per warm instance — not a global limit.
- **Read tools have no limit at all**: `get_catalog`, `list_designs`, `get_delivery_options`, `price_order`,
  `quote_bulk`, `open_designer`, and every `create_checkout` dry run. `price_order` and the dry run add a
  `fresh=<timestamp>` cache-buster, so each anonymous call is 2-3 uncached hub requests that hit the hub's
  database (the hub's public routes have no limiter either). The designer app calls `price_order` on every
  change (400 ms debounce). This is an unauthenticated amplifier pointed at admin.betterthanaletter.com.
- Hosted assistants call from shared egress IPs, so the per-IP buckets are shared by all users of one
  assistant: one busy or hostile chat can make "Too many checkout attempts" appear for everyone else on that
  instance. The tool description admits this and tells agents to retry once.

### Nonce
Good: minted server-side per draft, stored on the draft, required for cancel and update, compared timing-safe,
never accepted from the caller on create. Weak spot: it is returned to the model and the designer app pushes
`continue_url`, `draft_order_id` and `nonce` into the model context (`designer.html`, `contextText()`), so it
lives in the chat transcript; a shared chat exposes a payable link (showing the recipient's address and the
card message on Shopify's page) and the right to cancel it. `cancel_checkout` also works on storefront drafts
(same tag, same nonce attribute) — intended, stated in the description.

### Abuse and cost
- **Draft-order spam**: no auth + no global limit = roughly 6 drafts/min per IP per warm instance, each with
  attacker-chosen name, address, message and email, in the real Shopify admin, tagged `builder` + `mcp`.
  Clean-up depends on the *storefront's* `expire-drafts` cron, which is dry-run unless `DRAFT_EXPIRY_MODE=delete`
  (B1), needs drafts older than 24 h whose date is no longer reachable, and deletes at most 50 a day. Drafts
  with a date 120 days out are not eligible for months.
- **Inventory holds**: none. The route sets no `reserveInventoryUntil`; drafts do not reserve stock.
- **Email abuse**: closed on this face. The tool never sends `sendInvoice`, and `/api/checkout` is a 404 over
  HTTP in mcp mode, so B1's "invoice to arbitrary address" hole is not reachable through the connector.
- **Status oracle**: `get_checkout_status` answers open/paid/gone for *any* draft id in the store (portal and
  staff drafts included), 30 a minute per IP per instance, no nonce. Status only, no PII.
- **Chat-side risk**: an agent with this connector and a poisoned document in context can be steered into a
  confirm. The two-flag rule (`dry_run:false` + `confirm:true`) is a speed bump the model itself controls, not
  a human gate. The damage is bounded to an unpaid draft because payment happens on Shopify.
- **render-probe**: public, 30/min per IP per instance, CDN-cached for an hour: a generator of
  Piñatagrams-branded box images carrying any 120-character Latin text. Error responses echo internal
  messages including blob URLs. It is a probe; it should not be on a production host.

### Prompt-injection surface
- **Tool output**: text comes from the hub catalog (style names, filling labels and blurbs, add-on labels,
  graphic category labels) and from `graphics.json` titles — all staff-controlled. Hub graphic titles are
  deliberately withheld. Refusals echo the caller's own input truncated to 60 characters; unknown field
  *names* are echoed untruncated and uncounted (`unknownKeys`, `checkout.ts:316-330`), a self-inflicted
  bloat only. Created/replayed results echo the caller's own address and message. No customer-authored text
  from other parties reaches the model. The risk is therefore "whoever can edit the hub catalog can write
  into every customer's chat" — acceptable, but worth knowing.
- **designer.html**: builds the DOM with `textContent` only (no `innerHTML`), image URLs must match
  cdn.shopify.com or `*.public.blob.vercel-storage.com`, links must be `https://`. It only accepts messages
  from `window.parent`. Weak points: it posts to the parent with target `'*'`; the image allowlist and the
  declared CSP `resourceDomains` are the *whole* Vercel Blob domain (anyone's store), not the company's store;
  it loads Google Fonts (third-party request from every chat); it can inject a user-role message into the chat
  (`ui/message`, a fixed string plus the recipient name and occasion typed in the form — a small
  self-injection path); the tool names it calls come from `structuredContent.tools`; copy is hard-coded to
  "Claude" although ChatGPT origins are allowed. Its date check is min/max only, so blackout days are caught
  only at the dry run.

---

## 5. Where it is deployed from

- README (branch) states: Vercel project **`pinatagrams-mcp`**, `APP_MODE=mcp`, **tracks `feat/ordering-mcp` as its
  production branch**, domain `mcp.pinatagrams.com`, its own Shopify custom app (`read_products`,
  `write_draft_orders`). There is no `.vercel` directory or project config in the repo to confirm it;
  `vercel.json` holds only the three storefront crons.
- Evidence it is live at this commit: the connector instructions loaded in this session are word-for-word the
  `INSTRUCTIONS` string in `src/app/api/mcp/route.ts`, including the photo wording added by the last commit.
- So **production for the connector is an unmerged, single-commit branch**. On main, `/api/mcp` does not exist;
  hub comments reference the connector, main's README does not.

**Drift, measured.** Fork point about 2026-10-02; main is about 40 commits ahead. The connector therefore runs
a two-month-old copy of the money path. What it is missing (each verified in `git diff HEAD main`):
`priceForVariant` / `flatPrice`; `guaranteeCents` and the new FedEx titles and `_guaranteedDate` rails;
`offeredStyles` (Chonky/Checkered withheld); `isOfferedDesign` (CHONKY prefix excluded); `capLines` (9-line
card cap); all of `/embed`. In the other direction main lacks the `source/agent` fields, the webhook guard,
the tests and the paper contract. Both sides edited `checkout/route.ts`, `hub.ts`, `variant.ts` and
`middleware.ts`, so the merge is not free, and `paper-contract.ts` (frozen 15 October) already rejects what
main now emits (`Guaranteed date`, `_guaranteedDate`, "FedEx delivery…" titles) — the golden tests will fail
on merge until the contract is updated.

Structural risk: any fix to pricing, styles or the Paper contract on main silently does not reach the
connector, and nobody is warned. Three of the bugs below are exactly that.

---

## 6. Verified bugs

Severity is for the business, assuming ordering is switched on. "Verified" = read in the code on both sides;
where an outcome also depends on live hub or Shopify data I say so.

**1. Connector sells at a different price than the builder when the storefront profile is flat — HIGH (conditional on hub data).**
`src/app/api/checkout/route.ts:948` (branch) vs main's `priceForVariant`; `src/lib/mcp-tools/price.ts:560`.
Scenario: default hub profile has `flatPrice`; customer is quoted and charged price-book + FedEx in chat and
a different total on builder.pinatagrams.com for the same gift. Code certain; live profile value not read.

**2. Connector offers styles the owner removed from sale — HIGH for experience, verified.**
`src/app/api/checkout/route.ts:647` and `src/lib/hub.ts` `getCatalog` (branch) have no `offeredStyles`.
Main's note (hub.ts, 2026-11-15) says Chonky must never appear and Checkered not yet, and that the Shopify
product has no `CUSTOM-CHECKERED` variant. Scenario: `get_catalog` lists both as in stock, `price_order`
prices them, the dry-run preview succeeds, the human says yes, the confirm fails with "Checkout is
temporarily unavailable for the … body — try again in a minute" (`route.ts:1233-1238`), and the agent is told
to retry something that can never work. If a Chonky variant ever exists, a different product would be sold at
the standard price.

**3. Connector sells the "NO FRONT GRAPHIC" placeholder as a design — MEDIUM-HIGH, verified.**
`src/lib/library-data.ts:23` (branch): `EXCLUDED_PREFIXES` lacks `CHONKY`; `public/graphics.json` contains
`CHONKY01 "Chonky Donkey"` with print art. `list_designs` returns it, `price_order` and `create_checkout`
accept it, the branch route has no `isOfferedDesign`. Scenario: an order for a regular piñata whose printed
front reads NO FRONT GRAPHIC — the exact defect main fixed.

**4. Free guaranteed date and wrong shipping title on profiles that sell the guarantee — MEDIUM (conditional on hub data).**
`route.ts:1167-1176` (branch) and the tool texts (`price.ts:609-612`, `checkout.ts:1395`). No `guaranteeCents`
charge, title always "Guaranteed delivery on your selected dates", promise always "guaranteed". Revenue leak
plus a promise ops may not have priced. Depends on the profile having `guaranteeCents`.

**5. Idempotency key does not stop concurrent or cross-instance duplicates — MEDIUM, verified.**
`src/lib/mcp-tools/checkout.ts:1124-1152`. Scenario: host times out at 60 s and retries with the same key
while the first call is still inside Shopify, or the retry lands on another instance: two payable drafts.
The designer tells the user "trying again in a minute returns the same one" (`designer.html`,
`CONFIRM_TIMEOUT_TEXT`), which is only true on the same warm instance after the first call has finished.

**6. Card message can exceed what the card prints — MEDIUM-LOW, verified.**
`route.ts:940` (branch) `message: str(l.message, 300)`; `checkout.ts:420-432` checks length only. Main caps at
9 lines (`capLines`) and the builder UI refuses a ninth. Scenario: an agent writes a 12-line poem under 300
characters; the draft carries all 12 lines to Paper.

**7. Unlimited anonymous read traffic is forwarded uncached to the hub — MEDIUM, verified.**
`price.ts:128-144`, `checkout.ts:247-260`, `quote.ts:329-337`; no `rateLimit` call in any read tool.
Scenario: a loop on `price_order` (or one stuck designer) produces two uncached hub DB reads per call with no
ceiling.

**8. Browse tools and money tools read differently scoped catalogs — LOW today, verified.**
`order-tools.ts:67,100` and `designs.ts:300` call `getCatalog()`; `price.ts:704`, `checkout.ts:821`,
`designer.ts:641` scope to `MCP_HOST`. Also `get_catalog` may serve a 24-hour-old catalog marked `stale`
while `price_order` refuses outright. Harmless until a hub profile for the mcp host exists.

**9. Agent is told designs cost extra when checkout charges nothing — LOW, verified.**
`designs.ts:257-260`, `catalog.ts` `graphic_upcharge_cents`, on any `flat` profile (`price.ts:371` sets the
tier to 0). The customer hears a higher price than the quote.

**10. `get_checkout_status` is a status oracle over every draft in the store — LOW, verified.**
`checkout.ts:1288-1309`: no nonce, no tag check. Same as B1's order-status finding, now on a second host.

**11. Free shipping from a code that Shopify will not honour — HIGH on main already, inherited, verified.**
`route.ts:258-293, 1176` reached through `discount_codes`. The preview text ("a code it can't honour is simply
skipped") is false for the shipping line.

**12. `render-probe` left on the production connector host — LOW, verified.**
`src/app/api/mcp/render-probe/route.ts`: public branded-image generator, leaks internal error text (line 125).

**13. Stale documentation — LOW.** `order-tools.ts:24-27` still says "Phase 0 ships the two reads…pricing and
checkout follow"; README says tools live in `order-tools.ts` and that the hub push is "pending"; `paper-contract.ts`
calls the monorepo "pinatagrams-monorepo, apps/backend", not paper-next.

Not bugs, but note: `.env.example` documents none of `APP_MODE`, `MCP_ORDERING_ENABLED`, `MCP_STOREFRONT_HOST`,
`MCP_ALLOWED_ORIGINS`, or the second Shopify app's variables.

---

## 7. What it would take to make this the shared "order tools" layer

The company's target is one set of order functions used by screens, chat and connectors. This branch has the
right *shape* in one place (`order-tools.ts`: a transport-free table of named functions with JSON schemas)
and the wrong *substance* everywhere else. Concretely:

**What is reusable as is**
- The registry pattern and the MCP shell (already a port of the hub's `admin.btal/src/lib/mcp-http.ts`).
- The validation style: refuse loudly, name every problem, never clip silently, integer cents.
- The two-step preview/confirm contract and the nonce rule.
- `paper-contract.ts` as the seed of a real, shared, versioned contract — today it is test-only.
- The differential test idea (prove the quote equals the charge).

**What blocks it**
1. **It is not a layer, it is a wrapper around one screen's HTTP handler.** `create_checkout` fabricates a
   `Request` and calls the 1,400-line storefront route. The "order function" must be extracted from that route
   into pure functions — `validateOrder(intent, catalog)`, `priceOrder(intent, catalog, priceBook, profile)`,
   `toDraftOrderInput(pricedOrder)`, `createDraft(...)` — and the route, the connector, the portal and Paper
   must all call those. Then `price_order` stops being a second implementation and bug 1-4 cannot happen.
2. **It lives in the wrong repo and on a branch.** The functions belong where catalog and price already live
   (the hub), or in a small shared package that all apps import at one version. A connector deployed from an
   unmerged branch of the consumer storefront is the opposite of shared.
3. **No identity.** Portal chat needs "this organisation, this price list, invoice instead of card"; Paper
   intake needs staff authority. That means OAuth (or signed service tokens) on the transport and a `caller`
   object passed to every handler: `{kind: anonymous|customer|org|staff, id, profile}`. Handlers currently
   receive only `args`.
4. **One address, one carrier, retail only.** Corporate and bulk orders are many recipients, per-recipient
   dates, one-location or mixed shipping, MOQ tiers, inserts, invoices and net terms. The intent schema needs
   recipients as a list and a `channel` (retail / corporate / bulk), and pricing must be one engine that the
   bulk quote (`/api/public/quote`) and the retail price are both views of. Today `quote_bulk` only returns a
   number and a URL; there is no `create_bulk_order`, no hand-off of the quote into the portal (not even a
   quote id).
5. **Custom art is refused because nothing can make or verify it.** The storefront renders the print file in
   the customer's browser. To take art from chat or from Paper the layer needs: an upload/attach function
   (URL or bytes → the company's blob store, type sniffed, size checked, sha256 returned), a server render of
   the 2400x1170 print file (the `src/lib/render` probe is the start: text on a label only, Latin only), a
   proof image the human approves, and the existing `_frontGraphic` + `_frontGraphicSha256` rails. The inside
   card (`_insideGraphic`, written only by the portal today) must be in the same contract.
6. **State.** Idempotency, rate limits and "which chat made which draft" are in process memory. A shared layer
   needs a store (the hub's Postgres or Upstash, as the README's own Phase 3 says): idempotency with an
   in-flight lock, global limits, and an order-intent record so a draft can be found, resumed and audited.
7. **The Paper contract must be enforced, not described.** Build the draft through the contract module, add a
   version attribute on the order, have Paper read `_carrier` and a `_guaranteed` flag instead of parsing the
   shipping title, and run the contract check in CI of every app that writes drafts (builder, portal,
   connector).
8. **Profiles.** Decide what a channel's storefront profile is for chat. Either the connector has its own hub
   profile (then every tool must scope to it) or it follows the main storefront (then it must apply
   `flatPrice`, `guaranteeCents`, add-on overrides exactly as the builder does).

**A realistic order of work**
1. Merge main into the branch (or the reverse) now; update `paper-contract.ts` for the guarantee rails; turn
   on the tests in CI. Until then keep `MCP_ORDERING_ENABLED` off.
2. Extract the pricing and draft-building functions out of the route; route and tools call the same code;
   delete the arithmetic in `price.ts`.
3. Move those functions and the contract to the hub (or a shared package); the builder, portal and connector
   import them.
4. Add caller identity and a durable store; then expose the same tool table to the portal chat (org caller)
   and to Paper (staff caller).
5. Add multi-recipient and bulk intents on the one engine; then art attach + server proof.

---

## 8. Hypercritical verdict

Carefully written, heavily commented, well tested in isolation — and pointed at the wrong target. The code
inside `src/lib/mcp-tools` is some of the most defensive in the company's repos: strict input checking,
honest wording about what exists and what does not, a nonce that is actually enforced, a differential test on
money. None of that changes the three facts that matter:

1. **It is a public, unauthenticated write path into the live Shopify store, deployed to production from an
   unmerged two-month-old branch.** Its only protections are an env flag, per-instance in-memory counters and
   the fact that payment is on Shopify.
2. **It does not share the order logic; it forks it.** It re-implements pricing next to the route and then
   runs a stale copy of the route. Main has since changed price (flat/all-in), shipping promise (paid
   guarantee), what is sold (Chonky, Checkered, CHONKY01) and the card limits; the connector has none of it.
   The differential test proves the fork agrees with itself, which is the wrong thing to prove.
3. **It refuses the orders the company most wants to automate** — custom art and bulk — and has no customer
   identity, so it cannot be the portal's or Paper's order layer without being rebuilt at its core.

The idempotency promise is weaker than the tool text makes it sound, the read tools are an open tap onto the
hub, a debugging endpoint is live on the production host, and about 6,500 lines of tests guard a contract
module nothing imports at runtime.

Keep: the registry shape, the validation style, the preview/confirm rule, the nonce, the contract file, the
tests' intent. Do not keep: the in-process route call, the duplicate price maths, the branch-as-production
deployment, the no-identity transport. As it stands it is a good demo of "chat can produce a Shopify payment
link for one retail piñata", not a foundation. Ordering through it should stay switched off until it runs the
same code as the builder.

---

## 9. Open questions for the owner

1. Is `MCP_ORDERING_ENABLED` set to `true` on the `pinatagrams-mcp` Vercel project today?
2. Does the hub's `default` builder profile carry `flatPrice` and/or `guaranteeCents`? (Decides bugs 1 and 4.)
3. Are Chonky and Checkered ticked active in the hub right now, and does a `CUSTOM-CHONKY` variant exist?
4. Is `DRAFT_EXPIRY_MODE=delete` set on the storefront project? MCP drafts rely on that sweep.
5. Is the connector listed publicly (a directory) or only installed by hand in a few accounts?
6. Who owns keeping the branch in step with main, and is there a reason it was never merged?
7. Is `/api/mcp/render-probe` still needed on the production host?
