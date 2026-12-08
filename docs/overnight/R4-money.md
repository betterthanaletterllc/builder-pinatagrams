# R4 — Money: COGS and pricing, Stripe for the portal, order numbering

Read-only review, 2026-12-08. Nothing was edited, installed, committed or called over the network.
Paths are relative to `/home/user/<repo>/`. Line numbers were read from the checked-out heads:
admin.btal `b7c5d80`, my-betterthanaletter `645fc29`, builder-pinatagrams `8c11d64`,
quote-pinatagrams `74a0cc6`, paper-next `12f8477`, alpaca-card `b82a8cd`, pinatagrams-portal `d8fb69f`.
The MCP ordering connector (`price_order`, `quote_bulk`) is not on builder's main branch: it is the
`feat/ordering-mcp` branch of builder-pinatagrams, checked out at `/home/user/builder-ordering-mcp` (`e6bb78d`).

Limits of this review:
- **Live values were not read.** Every dollar figure below is a seed, fixture or code default. The live
  `pricing_params`, `cost_prices` and `markup_tiers` rows, and the live Shopify variant prices, may differ.
- **Stripe, Shopify and QuickBooks behaviour is from memory of their APIs**, not verified against current
  docs in this session. Items that need a check before building are marked "verify".
- **Tax advice is not in here.** Where the design depends on nexus or taxability it says "accountant".

---

## A. COGS and pricing

### A1. Where costs live today

| # | What | Where | Notes |
|---|------|-------|-------|
| 1 | **Cost book** (the intended single source) | admin.btal `src/db/schema.ts:526` `cost_components`, `:544` `cost_prices` (effective-dated, unique per component per day), `:562` `cost_recipe_lines`; loader `src/lib/cost-book.ts:101-131`; cost on a day `:134-143` | Good design. Dated costs, future-dated changes, history for analytics. |
| 2 | Base piñata recipe | Code: `src/lib/cost-book.ts:29-42` `PINATA_ROLES`, and the conditional sum in `src/lib/pricing-config.ts:293-307` `pinataUnitCostCents` | The recipe is code, not data. Acceptable for one product; it is the reason a second product would need a new engine. |
| 3 | Legacy COGS mirror | `pricing_params` rows `cogs.*` (schema `:347-364`), seeded in `scripts/seed.mjs:25-36` (body 275, candy 130, labor filled 300 / empty 175, label 12, slip 22, graphic 25, message 22, box 75, bag 32). Mirrored from the cost book via `cost_components.legacy_key` (schema `:531`) | **Duplicate of row 1**, kept "so older code stays consistent after a rollback". Still read by the generic engine (row 4). |
| 4 | Generic-product cost | `src/lib/engine.ts:127-134` sums `pricing_params` rows with `param_group = 'cogs'` for any product that is not `pinata` | Reads the *legacy* table, not the cost book. A second product would price from the wrong store. Dead today (one product). |
| 5 | Postage we pay | Cost book components `postage-usps`, `postage-fedex`, `postage-ups-bulk`, `postage-freight` (`cost-book.ts:63-68`, seeded `scripts/phase1-cost-book.mjs:81-84`) | Flat estimates per carrier. Real per-label cost exists in paper-next `label_buys.cost_usd` (`src/db/schema.ts` label_buys, ~`:965`) and is not fed back. |
| 6 | Analytics COGS | `cogs_daily` (runtime-created), three bases: actual (ledger units × cost book, every unit costed at `TYPICAL_BUILD`, `pricing-config.ts:286-290`) → manual yearly % → blended default **42 %** (`src/lib/metrics-data.ts:21`) | A fourth cost number (42 %) that is not derived from the cost book. |
| 7 | QuickBooks item cost rules | `qbo_item_costs` (schema `:1210-1215`): rule `pinata` / `pass_through` / `per_unit` (cents) / `pct` | `per_unit` and `pct` are hand-typed unit costs outside the cost book. |
| 8 | MCP read tools | `src/lib/cogs-tools.ts` `unit_costs`, `cogs_summary` | Read the cost book. Fine. |
| 9 | Other repos | None. quote, builder, portal, paper-next and alpaca-card hold no unit costs | Correct: COGS never leaves the hub. alpaca-card stores a per-order `total_cost` from its print vendor (`alpaca-card/src/db/schema.ts:246`) and has no price or margin model at all. |

Verdict on costs: **the cost book already is the single source.** What is left is cleanup: rows 3, 4, 6 and 7
are older or parallel stores that should read from it or be deleted.

### A2. Where prices live today

| # | Price | Where | Seed / default |
|---|-------|-------|----------------|
| 1 | Markup tiers (cost × multiplier by total qty) | `markup_tiers` (schema `:400-416`), one global table | `scripts/seed.mjs:57-64`: 0→3.5, 25→3.25, 50→3.0, 100→2.85, 250→2.8, 500→2.75 |
| 2 | Builder retail price | `pricing_params` `pinata / builder.retailPriceCents` (price-book field `src/lib/price-book.ts:57`) | 3499 (`scripts/seed-builder-b2c.mjs:28`) |
| 3 | Builder graphic upcharges | `builder.graphicLibraryUpchargeCents`, `builder.graphicCustomUpchargeCents` (`price-book.ts:68,79`) | 200 / 500 (`scripts/seed-pricing-tiers.mjs:11-12`) |
| 4 | Shipping charged to customers, **five keys for four services** | `src/lib/shipping.ts:27-43`: builder FedEx `shipping.fedexIndividualCents` (legacy `builder.shipPerUnitCents`), builder USPS `shipping.uspsIndividualCents` (legacy `builder.uspsShipPerUnitCents`), bulk USPS `rates.shipIndividual`, bulk FedEx `rates.shipIndividualPriority`, UPS `rates.shipOneLocation`, freight `rates.shipFreight` | 1000, 650, 675, 1208, 350, 150 (`seed-builder-ship.mjs:10`, `seed-pricing-tiers.mjs:13`, `seed.mjs:38-41`) |
| 5 | Fees and inserts | `fees.sampling`, `fees.exactDateLock`, `fees.customShapeSetup`, `fees.graphicDesign`, `rates.insertPerUnit` (`price-book.ts:158-246`) | 10000, 0, 0, 0, 100 |
| 6 | Flat custom-shape prices | `customShape.includedUnits / unitCents / boxCents / fillCents` (`price-book.ts:202-235`, read in `pricing-config.ts:189-205`) | not seeded |
| 7 | Minimums and thresholds | `limits.*` (`price-book.ts:257-313`) | MOQ 1 / 15 / 100, freight 500, estimate 1000 |
| 8 | Add-on prices | JSON array in `pricing_params` `'' / builder.addons` (`seed-builder-b2c.mjs:16-24`: Double Candy 499, SKU `DOUBLE-FILLING`) | Also pushed to the Shopify variant: `src/lib/shopify-admin.ts:78-131` |
| 9 | Filling price deltas | JSON array `builder.fillings[].priceCents` (`scripts/seed-fillings.mjs:20-66`) | all 0 |
| 10 | Per-storefront overrides | JSON array `builder.variants[]`: `flatPrice {unitCents, shipCents}`, `guaranteeCents`, `addonPrices` (`src/app/api/public/catalog/route.ts:56-66, 82-99, 126-133`) | A second price list per hostname, inside a JSON blob |
| 11 | Discount codes | `builder.discounts` JSON + native Shopify codes (`shopify-admin.ts` discount section) | |
| 12 | Draft / publish / undo | `pricebook.draft`, `pricebook.lastPublish` keys in the same table (`price-book.ts:326-327`); append-only `pricing_param_history` (schema `:371-389`) | Covers rows 2–7 only. Rows 8–11 are edited outside the draft/publish flow. |
| 13 | Shopify storefront variant prices | Shopify admin only. No repo reads or writes the main product's price | The hub's 3499 is a hand copy of "the live retail price" (`seed-builder-b2c.mjs:3`) |
| 14 | Compiled fallbacks in clients | builder `src/lib/hub.ts:258-260` (200 / 500 / 650); quote `src/lib/hub.ts:78-87` `LABEL_FALLBACK` (675 / 1208 / 350 / 150 / 100 / 10000) and `src/lib/limits.ts:12-27` | quote's are labels only, never priced from. builder's are used when the catalog omits the pricing block. |

### A3. How each outlet gets its price

| Outlet | Path | Engine |
|--------|------|--------|
| Shopify store (pinatagrams.com) | Shopify variant price, Shopify shipping rates, Shopify discounts. The hub is not involved | none |
| Gifting platforms (Reachdesk, Sendoso, Goody, Postal) | Orders arrive in the same Shopify store through their apps (`admin.btal/src/lib/metrics-sync.ts:42-47`). Price is whatever the variant or their catalog says | none |
| Builder | `GET /api/public/price` with a **fixed query** (qty 1, filled, standard, custom, individual, standard; `builder-pinatagrams/src/app/api/checkout/route.ts:618-621`) plus `GET /api/public/catalog`. Unit = retail + graphic tier + filling delta (`route.ts:978-979`); FedEx from the price call, USPS from the catalog (`:982-985`); storefront `flatPrice` laid over both. Sent to Shopify as `priceOverride` (`:1287`) | `engine.ts` + b2c override in the route (`admin.btal/src/app/api/public/price/route.ts:107-151`) |
| MCP `price_order` | Re-implements the builder checkout math from the same two hub endpoints (`builder-ordering-mcp/src/lib/mcp-tools/price.ts:24-52`, fixed query `:83-90`) | same as builder, **second copy of the arithmetic** |
| MCP `quote_bulk` | `POST /api/public/quote` (`mcp-tools/quote.ts:26`), then tells the buyer to place the order at my.betterthanaletter.com (`:27`) | `quote-pricing.ts` |
| Quote tool | `POST /api/public/quote` through `quote-pinatagrams/src/lib/hub.ts`; the answer is frozen on the quote row (`src/lib/price-snapshot.ts`, `migrations/0003_price_snapshot.sql`) | `quote-pricing.ts` |
| Portal (my.betterthanaletter.com) | `GET /api/public/price?channel=b2b&graphicType=custom&mode=one_location` (`my-betterthanaletter/src/lib/pricing.ts:110-120`); frozen on `corporate_orders` (`src/db/schema.ts:280-284`); sent to Shopify as `priceOverride` (`src/lib/shopify.ts:405`) | `engine.ts` |
| paper-next shipping change | Reads the storefront's `flatPrice.shipCents` and `guaranteeCents` from the catalog (`paper-next/src/lib/shopify/builder-prices.ts:74-114`) | catalog JSON |

### A4. Where they disagree or duplicate (ranked by money risk)

1. **The portal charges nothing extra for its "guaranteed" speed. Confirmed.** The portal sends
   `mode=one_location` with `carrier=standard|priority` (`my-betterthanaletter/src/lib/pricing.ts:116-117`).
   In `engine.ts:75-83`, one-location + priority means "freight if qty ≥ freightMin, else UPS". So under 500
   units "priority" prices at the UPS rate, identical to standard; the golden fixture shows it
   (`admin.btal/src/lib/__fixtures__/pricing-golden.json` line 2: priority → `shipPerUnitCents: 350`, note
   "freight needs 500+ units — UPS rate applied"). From 500 to the portal's cap of 999
   (`orders/new/actions.ts:585`) priority is *cheaper* than standard (freight 150 vs UPS 350 at seed values).
   Meanwhile the draft order's shipping line is titled "Guaranteed delivery by your need-by date"
   (`src/lib/shopify.ts:393-396`), which makes Paper schedule it as FedEx 2-Day. The customer buys a
   2-day guarantee at the ground price.
2. **`quote_bulk` and the portal can show two prices for the same order.** The connector quotes on
   `quote-pricing.ts` and sends the buyer to the portal, which prices on `engine.ts`. Differences:
   - one-location floor: `quote-pricing.ts:222, 236-238` charges the USPS rate under `limits.oneLocationMin`;
     `engine.ts` has no such rule;
   - exact-date fee, sample fee, inserts, no-box, mixed shipping: only in `quote-pricing.ts:270-285`;
   - flat custom-shape pricing: only in `quote-pricing.ts:142-144, 258-279`; `engine.ts:93-94` always says
     "concierge estimate";
   - individual FedEx: the quote engine forces FedEx when a date is guaranteed (`:183-190`); the price
     endpoint leaves it to the `carrier` knob.
   The same gap exists between a saved quote (`PG-Q-…`) and a later portal order for that customer.
3. **The checkout arithmetic exists three times.** Builder checkout route, the builder's client display
   (`builder-pinatagrams/src/v2/lib/pricing.ts`), and `price_order`. A differential test guards the third
   (`price.differential.test.ts`), which is the right instinct and also an admission that the sum
   belongs on the server that owns the prices.
4. **Shopify storefront price is a hand copy.** Nothing compares the variant price with
   `builder.retailPriceCents`. The only hub→Shopify price write is for add-ons (`shopify-admin.ts:113-131`),
   and it runs when someone saves the add-on, not on publish.
5. **Two unrelated things are both called "tiers".** Volume markup tiers (`markup_tiers`) and the builder's
   "tiered" storefront pricing (graphic upcharges; `catalog/route.ts:104`). Staff will mix them up.
6. **Channel is a string compared in a route, not data.** `b2c` vs `b2b` is an `if` in
   `public/price/route.ts:115`. A third channel (a gifting platform price list, a reseller) means editing
   that route.
7. **Markup is applied to label and packing-slip paper, and shipping is then charged again at a flat rate.**
   Not a bug, but the "multiplier" is not the margin: the unit price is (materials + labor + label stock) ×
   tier, and postage sits outside both cost and markup. Nobody can answer "what is our margin on a 100-unit
   FedEx order" from the price book alone; `price-readouts.ts` has to recompute it.
8. **Half the prices are outside publish.** Add-ons, fillings, storefront flat prices and guarantee prices
   change the moment they are saved; rates and retail go through draft → publish. A price change therefore
   has no single "as of" moment and no single version to stamp on an order.
9. Small: stale comments that describe the old world — `quote-pricing.ts:11-18` says quote still has its own
   copy of the math (it does not: `quote-pinatagrams/src/lib/pricing.ts:1-6` is types only);
   `my-betterthanaletter/src/lib/pricing.ts:18-19` cites a one-day edge cache that is now 10 minutes
   (`public/price/route.ts:29`).

### A5. The simplest model that fixes this

Principle: **one cost book, one function, one price rule per channel, one published version.** No new
service. No pricing DSL. Everything stays in the hub's Postgres.

#### Tables

Keep as they are: `cost_components`, `cost_prices`, `cost_recipe_lines`.

Add three small tables (names are suggestions):

```sql
-- Who is buying. One row per outlet that can have its own prices.
create table price_channels (
  id          text primary key,          -- 'retail' | 'b2b' | 'storefront:<name>' | 'partner:<name>'
  name        text not null,
  parent_id   text references price_channels(id),   -- a storefront inherits 'retail'
  active      boolean not null default true
);

-- One price rule per (channel, item, quantity floor).
create table price_rules (
  channel_id  text not null references price_channels(id),
  item        text not null,             -- 'pinata' | 'addon:double-candy' | 'filling:dog-treats'
                                         -- | 'graphic:library' | 'graphic:custom'
                                         -- | 'ship:usps' | 'ship:fedex' | 'ship:ups' | 'ship:freight'
                                         -- | 'fee:sample' | 'fee:exact-date' | 'fee:shape-setup' | 'insert'
  min_qty     integer not null default 1,
  kind        text not null check (kind in ('fixed','markup')),
  value       numeric(12,3) not null,    -- fixed: cents each; markup: multiplier on cost-book cost
  primary key (channel_id, item, min_qty)
);

-- Every publish is one immutable, numbered snapshot.
create table price_versions (
  id           serial primary key,       -- the number stamped on quotes, orders and invoices
  published_at timestamptz not null default now(),
  published_by text not null,
  note         text,
  rules        jsonb not null,           -- full copy of price_rules + limits at publish
  costs        jsonb not null            -- the cost-book costs in force that day
);
```

What this replaces: `markup_tiers` becomes `('b2b','pinata',min_qty,'markup',x)` rows. The builder retail
price becomes `('retail','pinata',1,'fixed',3499)`. The five shipping keys become `ship:*` rows per channel,
which is what "two FedEx charges" already is. Storefront `flatPrice` / `addonPrices` / `guaranteeCents`
become rows on a `storefront:<name>` channel whose parent is `retail`. Limits and MOQs stay in
`pricing_params`; they are rules, not prices.

Volume tiers are just `min_qty` on a rule. A fixed-price channel can have tiers too (retail 1 → $34.99,
10 → $31.99) with no new mechanism.

#### One public pricing API

`POST /api/public/price/v2` (keep the two old routes as adapters until their callers move):

```jsonc
// request
{ "channel": "b2b",                      // or "retail", "storefront:version-b"
  "lines": [ { "item": "pinata", "qty": 100,
               "fill": "filled", "body": "standard", "graphic": "custom", "box": true,
               "addons": ["double-candy"], "filling": "candy" } ],
  "shipping": { "individual": { "qty": 0,   "carrier": "usps"  },
                "oneLocation": { "qty": 100, "carrier": "ups"   } },
  "extras": { "inserts": 0, "sample": false, "exactDate": false } }

// response (never contains cost, multiplier or margin)
{ "priceVersion": 37,
  "pricingMode": "firm",                 // or "estimate"
  "lines": [ { "item": "pinata", "qty": 100, "unitCents": 2360, "subtotalCents": 236000 },
             { "item": "ship:ups", "qty": 100, "unitCents": 350, "subtotalCents": 35000 } ],
  "totalCents": 271000,
  "moq": 15, "meetsMoq": true,
  "nextTier": { "qty": 250, "unitCents": 2318 },
  "quoteToken": "v1.<expiry>.<hmac of request + response + priceVersion>" }
```

Three properties matter:
- **Line-shaped answer.** Every caller needs lines anyway: Shopify draft lines, Stripe invoice lines, the
  quote page. Returning lines removes the three client-side copies of the sum (A4.3) and gives refunds a
  per-unit price to work from (section B).
- **`priceVersion` on every answer.** Callers store it. "Why was this order $23.60 a unit" becomes a lookup.
- **`quoteToken`.** A signed, expiring copy of the answer. The portal can honour a `quote_bulk` or quote-tool
  price for, say, 14 days by presenting the token instead of repricing. This closes A4.2 without storing
  quotes in the hub. Skip it in the first cut if time is short; `priceVersion` is the part that cannot wait.

#### Versioning and publish

The existing draft → publish → undo flow (`price-book.ts`, one CTE with compare-and-swap) is good; keep it.
Two changes: (1) everything in A2 rows 8–10 moves under the same draft, so a publish is the only way a
customer-facing price changes; (2) publish inserts a `price_versions` row in the same statement.
Undo = publish the previous snapshot as a new version. Never mutate a version.

Cost changes: a cost-book edit changes every `markup` price immediately today. Keep that behaviour only for
channels that want it. Blunt recommendation: **make cost changes take effect on prices at the next publish**,
by pricing from the `costs` snapshot in the current version. Otherwise a candy price update on /costs
silently reprices every open corporate quote. The Prices page already has a "what publishing would change"
preview to show the effect.

#### Keeping Shopify variant prices in sync

Three kinds of Shopify price, three rules:
- **Draft orders from the builder, the connector and the portal:** already immune. They use `priceOverride`.
  Keep it.
- **Add-on variants and the `CUSTOM-{BODY}` variants:** set once, price irrelevant to what is charged, but
  visible in Shopify reports. Push on publish, reusing `ensureAddonProduct`'s update path.
- **The storefront product(s) people buy on pinatagrams.com:** on publish, a hub job writes
  `price_rules('retail', …)` to the mapped variants with `productVariantsBulkUpdate` (already in use,
  `shopify-admin.ts:117`). `sku_mappings` (schema `:159`) already ties SKUs to hub items. Then a daily
  read-back compares every mapped variant with the published list and raises an Inbox item on drift,
  because someone will edit a price in Shopify admin. Needs the `write_products` scope the add-on code
  already asks for.

If the owner would rather keep typing storefront prices into Shopify, do only the daily drift check. That
is one afternoon and removes the worst of A4.4.

#### Migration from the two engines

Each step ships alone and is checked with `scripts/price-parity.mjs` (capture before, diff after; it already
covers 864 price and 400 quote answers).

1. **Fix the portal's shipping knob now** (A4.1). Either price priority one-location at the bulk FedEx rate
   or remove the option. This is a pricing decision for the owner, not a refactor.
2. **One function.** Make `pinataPreviewWithConfig` (`engine.ts:62`) a thin projection of
   `priceQuoteWithConfig` (`quote-pricing.ts:310`): map `mode`/`carrier` to `shippingMode`/`carrier`/
   `bulkCarrier`, call the quote engine, project to the old response shape. Expected parity diffs, and only
   these: one-location orders under `limits.oneLocationMin`, and flat custom shapes. Review them, then accept.
3. **Channel as data.** Move the b2c override out of `public/price/route.ts:107-151` into the function as a
   channel rule. Add `price_channels` and `price_rules`; load them in `pricing-config.ts` in place of
   `markup_tiers` and the retail / shipping keys. Seed the new rows from the live values in one script.
4. **Versions.** Add `price_versions`; return `priceVersion` from every pricing answer. Store it on
   `quotes.price_snapshot` (quote), `corporate_orders` (portal) and as a hidden draft-order attribute
   (builder, connector).
5. **v2 endpoint with lines.** Move builder checkout, `price_order` and the portal to it one at a time.
   Delete each client's copy of the sum as it moves.
6. **Bring add-ons, fillings and storefront overrides under publish** (A2 rows 8–10).
7. **Shopify sync or drift check.**
8. **Delete:** `cogs.*` rows and `legacy_key`; `LEGACY_SHIPPING`; the generic engine (`engine.ts:120-153`) until
   a second product is real; `markup_tiers`; builder `hub.ts:258-260` defaults; the 42 % default once every
   year has an actual or manual basis; the old `GET /price` and `POST /quote` routes when their last caller
   is gone.

Steps 1, 2 and 4 are the ones that change outcomes. If only three things get done, do those.

What not to build: a rules engine, per-customer price lists (use a discount on the invoice until there are
ten customers asking), a currency model, effective-dated price rules (versions already give history; a
"publish at" timer is enough if scheduling is ever wanted), a shared npm pricing package (the server owns
the sum; clients display what it returns).

### A6. Volume tiers or a subscription

Blunt view: **volume tiers are the pricing model; a subscription is, at this size, a distraction with one
exception.**

Why tiers fit. The product is a physical, made-to-order gift with real unit cost (seed COGS about $8.28 to $8.93
a unit before postage, by build) and lumpy, occasion-driven demand. Cost falls with batch size (one print run, one art
setup, one pallet), so price falling with quantity is honest and customers already expect it. The machinery
exists: six tiers, a next-tier nudge (`quote-pricing.ts:315-332`), MOQs.

What is wrong with the tiers today:
- Six breakpoints with multipliers from 3.5 down to 2.75. The top three (2.85, 2.8, 2.75) differ by under
  2 % each. That is noise a customer cannot feel and staff must explain. Three or four steps (1, 25, 100,
  500) would do.
- Tiers are per order. A customer who sends 20 a month for a year (240 units) pays the 1–24 price forever,
  and the portal's beachhead is exactly that "standing program" buyer (`my-betterthanaletter/src/db/schema.ts:130-135`).
  Fix with an **annual volume tier per organization**: the tier is chosen by trailing-12-month units for
  the org, floor at the order's own quantity. One column (`organizations.tier_floor_qty`) or a query. No
  subscription needed.

When a subscription or membership makes sense for a gifting / direct-mail business:
- There is a **recurring, predictable send** the customer wants to stop thinking about: birthdays and work
  anniversaries off a roster, monthly client touches. Then the thing being sold is the program (roster sync,
  scheduling, reminders, reporting), and a monthly platform fee or a committed monthly minimum is fair.
- The business needs **cash before production**: prepaid credit packs (pay $5,000, get $5,500 of sends)
  are the useful form. That is a prepayment with a bonus, not a subscription, and section B designs it.
- There are **software costs per seat or per integration** (CRM connectors, SSO, approval flows) that scale
  with the customer and not with units.

When it is a distraction:
- Consumer gifting. People buy a piñata for an occasion a few times a year. A consumer membership ("free
  shipping for $X a year") needs frequency this product does not have, and adds churn, dunning, cancellation
  support and proration to a team that does not need them. The loyalty scheme already in
  pinatagrams-portal (`migrations/010_loyalty.sql`) is the right weight for consumers.
- Before the portal has a handful of repeat corporate buyers. Today the portal has no payment rail of its
  own, one working flow, and a likely bug that blocks single sends (M1 audit B2, not re-verified here). Subscription billing on top of
  that is building the roof first.
- As a substitute for a price list. If the real wish is "this client gets 10 % off", that is a discount.

The one exception worth planning for: a **program fee for drip sends**, charged monthly per active program,
once Flow B (many recipients, scheduled) actually executes. It should be a second Stripe product on the
same Customer, added after invoices, credits and refunds work. Until then: tiers, annual-volume tier per org,
prepaid credit packs. Nothing else.

---

## B. Stripe for my.betterthanaletter.com

### B1. What the portal does today for payment

There is no Stripe code in any repo. `stripe` appears only as an enum value, labels and design docs
(`my-betterthanaletter/src/db/schema.ts:81-86`, `src/app/admin/page.tsx:35-39`, `PHASE3-DESIGN.md`).

The one working rail is "Shopify invoice":
1. `organizations.payment_method` defaults to `shopify_invoice` (`src/db/schema.ts:98-100`). Any other rail
   cannot place a single-shipment order (`src/app/(portal)/orders/new/actions.ts:133, 563`).
2. `createDraftOrder` reprices from the hub (`actions.ts:710-726`), writes the price and `pricedAt` as a
   compare-and-swap claim (`:735-754`), then creates one Shopify draft order (`:761-803`,
   `src/lib/shopify.ts:266-440`) with `priceOverride` per line, a custom shipping line, tags
   `my-btal`, `corporate` (`shopify.ts:341`) and a hidden `_portalOrder` attribute (`:359-362`).
3. Shopify emails its hosted invoice (`draftOrderInvoiceSend`, `shopify.ts:446-476`). The buyer pays by card
   in Shopify checkout. Shopify adds tax.
4. "Paid" is discovered only when someone opens that order's page: it polls the draft
   (`src/app/(portal)/orders/[orderId]/page.tsx:101-121`) and flips the row to `paid`.
5. Many-recipient orders stop at `captured` (`schema.ts:204-210`). No price, no payment, no fulfillment.

### B2. Issues and risks in the current state

| # | Issue | Evidence | Consequence |
|---|-------|----------|-------------|
| 1 | No payment webhook; paid status depends on a page view | `orders/[orderId]/page.tsx:101-121` | Orders that were paid show as invoiced to staff and in the hub until a member revisits. The Shopify order id and number are never stored. |
| 2 | Price claim before the Shopify call, with no release | `actions.ts:735-754` then `:761`; prior audit M1 B1 | One Shopify error strands the order as "priced, not invoiced" for good. |
| 3 | No transactions | neon-http driver; the code says so (`actions.ts` ~`:877`, "no transactions on neon-http") | Every multi-row money write is a sequence of single statements. A credit ledger and a refund ledger cannot be built safely on this. **Switch the portal's money paths to a driver with transactions before any Stripe work.** |
| 4 | Card only, at card rates | Shopify checkout | A $3,000 order costs roughly $90 in card fees. ACH would cost about $5 (verify current Stripe pricing). |
| 5 | No terms, no PO number, no bill-to distinct from ship-to, no AP contact | schema has ship-to only (`schema.ts:267-275`); invoice goes to the ordering member's email (`actions.ts:646`) | Corporate AP cannot pay it the way they pay everything else. |
| 6 | No tax-exempt handling | nothing in schema | Nonprofits and resellers get taxed by Shopify with no way to file a certificate. |
| 7 | No refunds, credits or cancellations after invoice | status enum is draft / invoiced / paid / captured / canceled; no refund tables | Every refund is manual in Shopify admin, invisible to the portal. |
| 8 | Shipping speed is not priced (A4.1) | | Under-charging on every "guaranteed" order. |
| 9 | Tax position differs by rail in the plan | Portal copy: "+ applicable tax, added on the invoice" (`review/page.tsx:260-261`); `PHASE3-DESIGN.md:49-50, 465`: Stripe invoices "tax-free (matches the current manual QBO invoice practice)" | The same customer would be taxed on one rail and not on the other. If tax is due, not charging it is the company's liability. **Accountant decision before go-live.** |
| 10 | The Phase 3 plan settles in Stripe and then creates one paid, tax-exempt Shopify order per recipient | `PHASE3-DESIGN.md:28-36, 634-636` | Works with today's ingest and stock deduction for free. But revenue then exists in Stripe *and* as Shopify orders marked paid; the hub adds Shopify revenue and QuickBooks-paid revenue together (`admin.btal/src/app/(hub)/data/page.tsx:340`), so it will double count once Stripe money reaches the books. And a refund needs two actions in two systems that do not know about each other. |
| 11 | Rail and org-status endpoints are internal HTTP with a shared secret | `src/app/api/internal/orgs/rail/route.ts`, `src/lib/internal-auth.ts` | Fine today. With Stripe, "who may change how an org pays" becomes a money control; log every change with actor. |

### B3. Recommended Stripe design

One sentence: **every portal order is one Stripe Invoice on one Stripe Customer per organization; cards and
bank accounts are saved on the Customer; prepaid credits are Stripe customer balance mirrored in our own
ledger; refunds are Stripe credit notes; Shopify stops taking money for the portal.**

#### Objects

| Need | Use | Why not the alternatives |
|------|-----|--------------------------|
| Who pays | **Customer per organization** (`organizations.stripe_customer_id`). Billing email = AP contact, not the member. `metadata.org_id`. Tax ID and exemption status on the Customer | A Customer per member splits saved methods, balance and history. |
| Charging an order | **Invoices** (`collection_method=send_invoice` with `days_until_due`, or `charge_automatically` when the org has a default payment method) | *Checkout Sessions:* good for consumers, weak for AP: no terms, no PO, awkward partial credit. Use Checkout only for credit top-ups and for "add a payment method" (`mode=setup`). *Raw PaymentIntents:* you would rebuild invoices, receipts, tax lines, dunning and credit notes by hand. Do not. |
| Lines | One invoice line per order line with `quantity` = units and `unit_amount` = hub unit price. **Shipping as its own line with `quantity` = units and `unit_amount` = ship-per-unit**, not as invoice-level shipping | Per-unit shipping is how the hub prices it. Quantity-based lines make "refund 2 of 100" exact, tax included (B4). |
| Saved card / ACH | SetupIntent (or Checkout `mode=setup`) → PaymentMethod attached to the Customer → `invoice_settings.default_payment_method`. ACH = `us_bank_account` with instant verification, microdeposit fallback. Hosted invoice page offers card and ACH | |
| Terms | `days_until_due` per org (0, 15, 30). Default 0 = pay before production. Terms are a credit decision; store `organizations.terms_days` and who approved it | |
| PO number | Invoice `custom_fields` (PO, order ref) and `metadata.order_ref`, `metadata.po` | |
| Prepaid credits | Stripe **customer balance** (a credit balance is applied automatically to the next finalized invoice) plus our own append-only `credit_ledger` as the record customers see | See below. |
| Sales tax | Stripe Tax (`automatic_tax.enabled`) with the ship-to address as the tax location | See below. |
| Receipts, dunning, reminders | Stripe's hosted invoice page, emails and reminder schedule | Free with Invoicing; do not rebuild. |

Fees to expect (verify current rates): cards about 2.9 % + 30¢; ACH about 0.8 % capped near $5; Invoicing a
fraction of a percent per paid invoice; Stripe Tax about 0.5 % per transaction in registered states. For
orders above a few hundred dollars, steer buyers to ACH in the UI.

ACH specifics that change the order flow: payment takes about four business days to settle and can still
fail; `invoice.paid` arrives at settlement, not at submission. Rule: **production starts on `invoice.paid`**
unless the org has terms. For orgs with terms, production starts at finalization and the receivable is
tracked. Bank debits can be disputed for 60 days; keep the mandate record Stripe stores.

#### Prepaid credits

- **Buying:** a Checkout Session (`mode=payment`) or a one-line invoice for the item "Prepaid sending
  credit". On `checkout.session.completed` / `invoice.paid`, write a `credit_ledger` row (+amount, with
  the bonus as a second row of kind `bonus`) and create a Stripe customer balance transaction for the same
  total. Both keyed by the Stripe event id.
- **Spending:** nothing special. The next finalized invoice draws from the balance first; the rest goes to
  the saved method or to the hosted page. On `invoice.paid`, read how much balance the invoice used and
  write the matching negative ledger row.
- **Tax:** credit is stored value. It is not taxed when bought; the order invoice it pays for carries the
  tax. Set the top-up item non-taxable. Accountant to confirm.
- **Books:** unspent credit is a **liability** (deferred revenue), not income. The bonus portion is a
  discount recognised when spent. This is the one accounting point that is easy to get wrong.
- **Rules to decide up front:** do credits expire (state unclaimed-property rules can apply to balances
  that never expire or do expire; accountant), are they refundable to cash (recommend: purchased portion
  yes on request, bonus no), can they go negative (no).
- Why keep our own ledger when Stripe has the balance: the portal must show a statement, attribute each
  movement to an order and an actor, and survive a Stripe-side manual adjustment. Reconcile nightly:
  `sum(credit_ledger) == -customer.balance`; alert on mismatch.

#### Sales tax

- Turn on Stripe Tax monitoring first. It shows, per state, how close the company is to a registration
  threshold using the transactions Stripe sees. Shopify sales are not in that picture; give the accountant both.
- Product tax codes: the piñata box with candy is not obviously "general goods" everywhere (candy and food
  rules differ by state). Shipping taxability also differs by state. Assign tax codes to the three or four
  invoice items once, with the accountant.
- Single-destination orders: set the invoice's shipping address to the ship-to. `automatic_tax` does the rest.
- **Many-recipient orders are the hard case.** One invoice has one tax location, but 60 recipients can be
  in 25 states. Options, simplest first:
  1. If the company is registered only in its home state: put home-state recipients on one invoice and
     everyone else on another (or one invoice with the home-state units as their own lines taxed at a
     manual rate). Crude, cheap, correct while registrations are few.
  2. Compute tax per destination state with the Stripe Tax calculation API and write the amounts onto the
     invoice lines (one line per state group, "Piñatagram × 12, shipped to TX"). Correct everywhere; more
     code. Verify the current API for attaching externally computed tax to invoice lines.
  Do option 1 first. Build option 2 when a second or third registration happens.
- Exemptions: `customer.tax_exempt = 'exempt'` plus a stored certificate file and expiry on the org.
  A staff action, audited.
- Make the two rails agree (B2.9): whatever the accountant decides, Stripe and Shopify must treat the same
  sale the same way.

#### Webhooks and idempotency

One route, `/api/stripe/webhook`, signature-verified with the raw body.

```sql
create table stripe_events (
  id           text primary key,        -- evt_…  (the dedupe key)
  type         text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  status       text not null default 'received',  -- received | processed | ignored | error
  error        text,
  payload      jsonb not null
);
```

```ts
// pseudocode
export async function POST(req) {
  const event = stripe.webhooks.constructEvent(await req.text(), sigHeader, WEBHOOK_SECRET); // throws → 400
  const fresh = await db.insert(stripe_events).values({ id: event.id, type: event.type, payload: event })
                        .onConflictDoNothing().returning();
  if (fresh.length === 0) return ok();                    // replay
  try {
    await db.transaction(async (tx) => {                  // needs a transactional driver (B2.3)
      await handlers[event.type]?.(tx, event) ?? markIgnored(tx, event.id);
      await tx.update(stripe_events).set({ status: 'processed', processed_at: now() }).where(id = event.id);
    });
  } catch (e) {
    await db.update(stripe_events).set({ status: 'error', error: String(e) }).where(id = event.id);
    return new Response('retry', { status: 500 });        // Stripe retries; the insert above will conflict,
  }                                                       // so the retry path must re-run rows in 'error'
  return ok();
}
```

Handle: `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`,
`invoice.marked_uncollectible`, `credit_note.created`, `refund.created` / `refund.updated` / `refund.failed`,
`charge.dispute.created` / `closed`, `checkout.session.completed`, `setup_intent.succeeded`,
`payment_method.detached`, `customer.updated`, `payout.paid`. Record and ignore everything else.

Rules:
- Handlers are state transitions guarded by the current state (`update … where status = 'invoiced'`), so
  events arriving out of order or twice do nothing.
- Every call *to* Stripe carries an idempotency key built from our own identifiers:
  `inv:<order_ref>`, `finalize:<order_ref>`, `cn:<order_ref>:<refund_seq>`, `topup:<ledger_id>`.
  This is where a clean order number pays off (section C).
- Fetch the object again from Stripe inside the handler when the amount matters. Do not trust event order.
- A daily job lists Stripe invoices and credit notes changed in the last three days and compares them with
  the portal rows. Webhooks get lost; the hub already learned this with Shopify (paper-next runs sweeps
  because its Shopify webhooks were failing HMAC).

#### Reconciliation to QuickBooks

The decision on record is "QuickBooks is bookkeeping only, no Intuit wiring" (`PHASE3-DESIGN.md`); the hub
already reads QuickBooks read-only (`admin.btal/src/lib/qbo.ts`). Keep it that way:

- Do **not** sync invoice by invoice. Book **one journal entry per Stripe payout** from Stripe's payout
  reconciliation report: gross sales, refunds, sales tax collected (liability, by state), credits sold
  (liability), credits redeemed (liability → revenue), Stripe fees (expense), net = the bank deposit. The
  bank feed then matches to the cent.
- Until volume justifies automation, this is a monthly export and a template. A connector app is the next
  step; custom Intuit code is the last.
- Give each revenue line a class or item ("Corporate portal") so it is not confused with Shopify payouts.
- Stop the hub's double count (B2.10): once Stripe revenue reaches QuickBooks, the hub's "all-in revenue"
  must take corporate revenue from one place only.

#### Where Shopify still takes money

| Outlet | Rail after Stripe is live |
|--------|---------------------------|
| pinatagrams.com storefront | Shopify (Shopify Payments, Shop Pay). No change. |
| Builder checkout, including storefront variants | Shopify draft order → Shopify checkout. No change. |
| MCP connector `create_checkout` | Shopify draft order → Shopify checkout. No change. |
| Gifting platforms | Their own billing; orders land in Shopify. No change. |
| pinatagrams-portal (consumer occasions) | Shopify buy-now links. No change. |
| Portal, single shipment | **Stripe.** Retire `shopify_invoice` for the portal once Stripe invoices work. Two rails for one kind of customer doubles the refund, tax and reconciliation work. Keep the Shopify rail only as a per-org fallback during the switch. |
| Portal, many recipients | **Stripe.** |
| Manual corporate invoices in QuickBooks | Move to the portal + Stripe as customers are onboarded. |

How a Stripe-paid order reaches fulfillment, bluntly: the Phase 3 plan (generate paid Shopify orders) is
the faster build because Paper ingest and hub stock deduction already hang off Shopify. It is also the
choice that makes refunds, tax and revenue reporting permanently two-system. paper-next already hosts
non-Shopify orders with a channel, a number, per-unit rows and per-unit removal, and has the columns
waiting (`bulk_orders.portal_order_id`, `origin = 'my-hub'`; `paper-next/src/db/schema.ts:565, 596`).
What is missing is a paper-next intake endpoint and a hub stock deduction for hosted orders (the ledger
already reserves the key shape `corp:{ref}:{lineNo}`, `admin.btal/src/db/schema.ts:226-231`).
**Recommendation: build those two and send portal orders to Paper directly.** If the owner chooses the
Shopify-order route to ship sooner, accept that the refund design below needs a third step (cancel or
refund the shadow Shopify order with no money movement) and that corporate revenue must be excluded from
Shopify channel totals by tag.

### B4. Partial refunds for multi-unit orders

Example throughout: order `CP-20417`, 100 units at $23.60, shipping $3.50 a unit, tax 8.25 % on both,
paid by ACH. Two units arrive crushed; refund 2.

#### Schema sketch (portal DB)

```sql
alter table organizations
  add column stripe_customer_id text unique,
  add column terms_days integer not null default 0,
  add column tax_exempt boolean not null default false;

alter table corporate_orders
  add column order_ref text unique,              -- 'CP-20417' (section C)
  add column price_version integer,              -- hub price version (section A)
  add column stripe_invoice_id text unique,
  add column tax_cents integer,
  add column amount_paid_cents integer not null default 0,
  add column amount_refunded_cents integer not null default 0,
  add column amount_credited_cents integer not null default 0;

-- What was sold, as invoiced. One row per invoice line.
create table order_lines (
  id                    text primary key,
  order_id              text not null references corporate_orders(id),
  kind                  text not null check (kind in ('product','shipping','addon','fee')),
  description           text not null,
  qty                   integer not null,
  unit_cents            integer not null,
  stripe_invoice_line_id text,
  unique (order_id, stripe_invoice_line_id)
);

-- The per-unit ledger: one row per physical piñata. unit_no is the number Paper prints (CP-20417-012).
create table order_units (
  order_id        text not null references corporate_orders(id),
  unit_no         integer not null,
  product_line_id text not null references order_lines(id),
  shipping_line_id text references order_lines(id),
  recipient_id    text references corporate_order_recipients(id),   -- many-recipient orders
  status          text not null default 'active',
        -- active | cancelled (never made) | refunded (made/shipped, money returned)
        -- | reship (replacement owed) | reshipped
  fulfil_state    text not null default 'pending',   -- pending | printed | shipped | delivered (from Paper)
  primary key (order_id, unit_no)
);

create table refunds (
  id               text primary key,
  order_id         text not null references corporate_orders(id),
  seq              integer not null,                  -- 1, 2, 3 … per order
  reason           text not null,                     -- damaged | lost | late | customer_cancel | goodwill | other
  note             text,
  destination      text not null check (destination in ('original','credit')),
  product_cents    integer not null,
  shipping_cents   integer not null,
  tax_cents        integer not null,
  total_cents      integer not null,
  cash_cents       integer not null,                  -- back to card / bank
  credit_cents     integer not null,                  -- to customer balance
  stripe_credit_note_id text unique,
  stripe_refund_id text,
  status           text not null default 'requested', -- requested | issued | refund_pending | settled | failed
  requested_by     text not null,
  approved_by      text,
  created_at       timestamptz not null default now(),
  unique (order_id, seq)
);

create table refund_units (
  refund_id        text not null references refunds(id),
  order_id         text not null,
  unit_no          integer not null,
  include_shipping boolean not null,
  fulfil_action    text not null check (fulfil_action in ('cancel','none','reship')),
  primary key (refund_id, unit_no),
  unique (order_id, unit_no)                          -- a unit is refunded at most once
);

create table credit_ledger (
  id            text primary key,
  org_id        text not null references organizations(id),
  delta_cents   integer not null,
  kind          text not null,   -- purchase | bonus | spend | refund_to_credit | adjustment | cash_out
  order_id      text,
  refund_id     text,
  stripe_ref    text unique,     -- balance transaction / event id: the dedupe key
  actor         text not null,
  created_at    timestamptz not null default now()
);

-- Append-only. Every state change on an order, by anyone or anything.
create table order_events (
  id         bigserial primary key,
  order_id   text not null,
  at         timestamptz not null default now(),
  actor      text not null,      -- member email | staff email | 'stripe' | 'paper' | 'system'
  type       text not null,      -- invoiced | paid | unit_cancelled | refund_requested | refund_issued | …
  data       jsonb not null
);
```

Per-unit rows are cheap: the portal caps an order at 999 units. They are what lets a refund name units,
lets Paper report state per unit, and gives each unit the same number on the invoice, the card and the label.

#### Amounts and apportionment

- **Product:** `unit_cents × units`. Exact, because the invoice line is quantity-based.
- **Shipping:** `ship_per_unit × units` when the shipping line is included. Policy, not maths:
  - unit never shipped (cancelled before the label was bought): refund shipping;
  - our fault after shipping (damaged, lost, wrong): refund shipping;
  - customer changed their mind after shipping: do not refund shipping (the postage was spent).
  One-location orders ship several units per box. Per-unit shipping is still what was charged, so refund
  per unit. Do not try to recompute what the box would have cost with two fewer.
- **Tax:** never computed locally. A credit note that references the invoice line by quantity makes Stripe
  reverse the tax on exactly that share and records it for tax reporting. The preview call returns the
  figure shown to the user.
- **Rounding:** with integer unit prices there is none on product and shipping. Tax rounding is Stripe's.
  The last refund on a line gets whatever remains so the totals close; Stripe enforces that a credit note
  cannot exceed the line.
- **Tier clawback:** refunding 2 of 100 leaves 98, below the 100-unit price break. Rule:
  - our fault → no re-tiering, ever;
  - customer cancels units before production → reprice the remaining quantity at the current version's
    tier and refund `paid − price(remaining)`. That can be less than `units × unit price`; show it.
  - never let a customer cancellation take the order below its MOQ (15 for custom art); cancel the order or nothing.
- **Fees:** Stripe does not return its processing fee on a refund. That is a cost of refunds, to be booked.

#### Credits versus cash

- Default destination is the **original payment method**. The alternative offered is **portal credit**,
  available at once. Offering a small bonus for choosing credit is a commercial choice.
- If the invoice was paid partly from credit balance and partly by card or bank, return it in the same
  proportion, or all to credit if the customer chooses. Never return more cash than was paid in cash.
- An ACH payment cannot be refunded until it has settled, and the refund takes days to reach the bank. If
  the payment is still pending, offer credit now or cash once it settles.
- If the invoice is **unpaid** (terms), there is nothing to refund: the credit note simply reduces the
  amount due.

#### Pseudocode

```ts
// 1. Preview. No writes anywhere.
async function previewRefund(orderRef, unitNos: number[], opts: { reason, destination, includeShipping }) {
  const order = await loadOrder(orderRef);                     // must be invoiced or paid
  const units = await loadUnits(order.id, unitNos);
  assert(units.every(u => u.status === 'active'), 'already refunded or cancelled');

  const fulfil = await paper.unitStates(orderRef, unitNos);    // pending | printed | label_bought | shipped
  const plan = units.map(u => ({
    unitNo: u.unit_no,
    fulfilAction: fulfil[u.unit_no] === 'shipped' ? 'none'     // or 'reship' if the user asked for replacement
                 : 'cancel',
    includeShipping: opts.includeShipping ?? defaultShippingRule(opts.reason, fulfil[u.unit_no]),
  }));

  const lines = groupByInvoiceLine(plan, units);               // [{ invoice_line_item, quantity }]
  const preview = await stripe.creditNotes.preview({ invoice: order.stripe_invoice_id,
                                                     lines: lines.map(l => ({ type: 'invoice_line_item',
                                                       invoice_line_item: l.id, quantity: l.qty })) });
  const split = splitCashCredit(order, preview.total, opts.destination);
  return { plan, product: …, shipping: …, tax: preview.total_tax, total: preview.total, ...split,
           fingerprint: hash({ orderRef, plan, total: preview.total }) };   // shown-vs-done guard
}

// 2. Confirm. Idempotent end to end.
async function confirmRefund(orderRef, fingerprint, actor) {
  const p = await previewRefund(…);                            // recompute; refuse if anything moved
  if (p.fingerprint !== fingerprint) throw new Changed();
  if (p.total > APPROVAL_LIMIT && !isOwner(actor)) return requestApproval(p);

  const refund = await db.transaction(async tx => {            // claim the units first
    const seq = await nextRefundSeq(tx, order.id);
    const r = await tx.insert(refunds).values({ …p, seq, status: 'requested', requested_by: actor });
    await tx.insert(refund_units).values(p.plan.map(…));       // unique(order_id, unit_no) blocks a double refund
    await tx.update(order_units).set({ status: 'refund_pending' }).where(…);
    await tx.insert(order_events).values({ type: 'refund_requested', actor, data: p });
    return r;
  });

  // Fulfilment first for units not yet shipped: never refund a unit that then ships anyway.
  for (const u of p.plan.filter(u => u.fulfilAction === 'cancel'))
    await paper.cancelUnit(orderRef, u.unitNo, { idempotencyKey: `cancel:${orderRef}-${pad(u.unitNo)}` });
    // Paper refuses if the label was bought in the meantime → mark refund 'failed', release the units, tell the user.

  const cn = await stripe.creditNotes.create({
    invoice: order.stripe_invoice_id,
    lines: …,
    refund_amount: p.cash_cents,                               // Stripe creates the refund on the payment
    credit_amount: p.credit_cents,                             // Stripe adds to the customer balance
    reason: mapReason(p.reason),
    metadata: { order_ref: orderRef, refund_seq: refund.seq },
  }, { idempotencyKey: `cn:${orderRef}:${refund.seq}` });

  await db.transaction(async tx => {
    await tx.update(refunds).set({ status: p.cash_cents ? 'refund_pending' : 'settled',
                                   stripe_credit_note_id: cn.id, stripe_refund_id: cn.refund });
    await tx.update(order_units).set({ status: unitFinalStatus }).where(…);   // cancelled | refunded | reship
    if (p.credit_cents) await tx.insert(credit_ledger).values({ delta_cents: +p.credit_cents,
                                   kind: 'refund_to_credit', stripe_ref: cn.id, … });
    await tx.update(corporate_orders).set({ amount_refunded_cents: sql`… + ${p.cash_cents}`,
                                            amount_credited_cents: sql`… + ${p.credit_cents}` });
    await tx.insert(order_events).values({ type: 'refund_issued', actor, data: { cn: cn.id } });
  });
}

// 3. Webhooks close the loop.
on('refund.updated', r => r.status === 'succeeded' ? settle(r) : r.status === 'failed' ? flagForStaff(r) : null);
on('credit_note.created', cn => upsertFromStripe(cn));         // also catches a credit note made in the Stripe dashboard
```

If the process dies between the claim and the Stripe call, the refund row is `requested` with no credit
note. A sweeper retries with the same idempotency key, so the credit note is created once. Verify against
current Stripe docs: credit note `lines` by `invoice_line_item` + `quantity`, the `refund_amount` /
`credit_amount` split on a paid invoice, and the preview endpoint.

#### UI flow

1. **Order page → "Refund or replace units".** A table of units (`CP-20417-001` … `-100`) with recipient or
   box, fulfilment state and tracking. Tick units, or type "2" for an order of identical units and let the
   system pick the last two that have not shipped.
2. **Reason** (required) and, for shipped units, **refund or reship**. Reship is not a refund: it creates a
   zero-price replacement (`CP-20417-012-S1`, section C) and moves no money.
3. **Preview.** "2 units × $23.60 = $47.20. Shipping 2 × $3.50 = $7.00. Tax $4.47. Total $58.67." Then
   "Back to bank account ending 6789 (5–10 business days)" or "Add to your credit balance (available now)".
   If the tier clawback applies, show it as its own line.
4. **Confirm.** Customers can request; staff issue. Suggested rule: a customer may self-serve a
   cancellation of units not yet printed; anything after printing, and anything over a set amount, is a
   request that lands in the hub Inbox for staff to approve.
5. **After.** The order page shows the credit note PDF link, refund status, the units struck through, and
   the running totals: invoiced, paid, refunded, credited, net.

#### Telling Paper

| Unit state in Paper | Action | Mechanism |
|---------------------|--------|-----------|
| not printed | cancel the unit | New paper-next endpoint, e.g. `POST /api/hub/orders/{ref}/units/{n}/cancel`, same bearer-token pattern as the existing `/api/hub/schedule`. It calls the existing `removeBulkUnit` (`paper-next/src/lib/bulk/index.ts:697`), which already records `removed_at` / `removed_by`. Idempotent on `{ref}-{n}`. |
| printed, label not bought | cancel; Paper shows "pull this card" on the board | same endpoint; Paper decides the wording |
| label bought, not shipped | Paper refuses; staff void the label first, then retry | `label_buys` already has `voided_at`; the endpoint returns a typed refusal |
| shipped | no fulfilment action; refund only, or reship | reship = create a child unit in Paper with a link to the original |
| order on the Shopify rail (interim) | Shopify refund with the line quantity; Paper mirrors Shopify cancellations already | `refundCreate` on the Shopify order; no Stripe involved |

Paper should push unit state back (printed, label bought with tracking, shipped) to the portal by webhook
or let the portal poll one endpoint. Without it the refund screen cannot know what is safe to cancel.

Stock: a cancelled, never-made unit should return to hub stock; a refunded shipped unit should not. The
hub's rule for Shopify refunds is "needs review, never automatic restock"
(`admin.btal/src/lib/shopify-process.ts:17-24`). Keep the same rule: the refund writes an Inbox item, a
human decides.

#### Audit trail

- `order_events` is append-only and holds actor, time, before and after for every transition.
- `refunds` + `refund_units` say who asked, who approved, which units, why, how much, where the money went.
- Stripe holds the credit note (numbered, with PDF), the refund and the balance transaction; our rows store
  their ids. Stripe metadata stores our `order_ref` and `refund_seq`. Either side can be rebuilt from the other.
- A monthly report: refunds by reason and by channel. That is the feedback loop to fulfilment (damage rate,
  late rate) and it costs nothing once the reason is mandatory.

### B5. Build order

1. Transactional DB driver for money paths; `order_ref`; `order_lines`; `order_units`.
2. Stripe TEST: Customer per org, invoice with quantity lines, webhook table and route, `invoice.paid` →
   order paid. (This is the "spike" in `PHASE3-DESIGN.md §1`; keep it.)
3. Tax decision with the accountant; Stripe Tax on single-destination invoices.
4. Saved payment methods; ACH; terms per org.
5. Paper intake + unit-cancel endpoints; hub stock deduction for hosted orders.
6. Credit notes and the refund screen.
7. Prepaid credits.
8. Retire the Shopify invoice rail for the portal.

---

## C. Master order-numbering convention

### C1. Every identifier in use today

| # | Identifier | Format / example | Assigned by | Where (file:line) | Seen by |
|---|-----------|------------------|-------------|-------------------|---------|
| 1 | Shopify order name | `#187142`, `#200877` (6 digits now) | Shopify, at payment. One sequence for the whole store | stored with the `#` in paper-next `orders.number` (`src/db/schema.ts:112-113`); read at `src/lib/ingest/parse.ts:216`; hub `inventory_moves.source_ref` (`admin.btal/src/db/schema.ts:252`); `review_requests.order_name` (`:820`); pinatagrams-portal `shopifyOrderName` (`src/app/api/webhooks/shopify/orders-create/route.ts:101-114`) | customers, staff, labels |
| 2 | Shopify order gid | `gid://shopify/Order/5551234567890` | Shopify | paper-next `orders.id` (`schema.ts:109-110`); hub `reviews.shopify_order_id` (`:701`), `referral_conversions` (`:908`) | systems |
| 3 | Shopify draft order gid | `gid://shopify/DraftOrder/…` | Shopify | portal `corporate_orders.shopify_draft_order_id` (`my-betterthanaletter/src/db/schema.ts:289`); builder checkout response; MCP `draft_order_id` (`builder-ordering-mcp/src/lib/mcp-tools/checkout.ts:506-514`) | AI agents, systems |
| 4 | Shopify draft order name | `#D123` | Shopify | not stored anywhere | staff in Shopify admin |
| 5 | Shopify fulfillment name | `#1001.1` | Shopify | hub review requests store it as the order name when the trigger is `fulfillments/create` (prior audit A1; `admin.btal/src/lib/shopify-process.ts:175` takes `payload.name`) | review emails |
| 6 | Shopify line item / fulfillment-order ids | numeric / gid | Shopify | paper-next `order_units.line_item_id`, `fulfillment_line_item_id` (`schema.ts:146-149`) | systems |
| 7 | Paper unit id | `${fulfillmentOrderLineItemKey}-${planIndex}`; a uuid-based id for hosted rows | paper-next | `schema.ts:137-142` | URLs (`/units/<id>`) |
| 8 | Paper hosted order id | `bulk:<uuid>` | paper-next | `schema.ts:109` | systems |
| 9 | Bulk order number | `B-1001` … | paper-next: max+1 under an advisory lock | `src/lib/bulk/index.ts:96-122, 199` | staff, clients ("The client-facing reference is the order's own number", `schema.ts:563`), URLs `/bulk/B-1001` |
| 10 | Sample order number | `S-1001` … | same allocator, separate series | `bulk/index.ts:85-94` | staff, labels |
| 11 | Hosted unit text | `B-1001-3`, `S-1004-1` (row number, stable for life) | paper-next | `src/app/bulk/[number]/page.tsx:181`, `cards/page.tsx:79`, `src/app/units/[id]/page.tsx:198`, `src/lib/labels/v2/buy.ts:266` | cards, labels, board |
| 12 | Shopify unit text in a print run | `#187142-2` = position among that order's units **in that run** | paper-next | `src/app/runs/[id]/page.tsx:57-68` | printed cards |
| 13 | Box text | `B-1001 box 2 of 5` | paper-next | `src/lib/labels/v2/box-plan.ts:119-120` | box labels |
| 14 | Label reference (printed on the 4×6) | item 11, 13, or the bare Shopify number | paper-next → ShipStation `label_messages.reference1` | `src/lib/labels/v2/buy-client.ts:191`; `plan.ts:179`; `box-plan.ts:249` | carrier label |
| 15 | ShipStation key, Shopify-imported shipment | `<orderNumericId>-<fulfillmentOrderNumericId>` | ShipStation's Shopify import | `src/lib/labels/v2/check.ts:67-69` | ShipStation |
| 16 | ShipStation key, paper-next purchases | `pn-<24 hex of sha256(unitId)>-<attempt>`, `pn-shop-<22 hex>-<attempt>`, `pn-box-<20 hex>-<attempt>` | paper-next | `buy.ts:135-141`; `shopify-buy.ts:84-85` | ShipStation, logs |
| 17 | ShipStation / carrier ids | `label_id`, `shipment_id`, tracking number | ShipStation, carriers | `label_buys` (`schema.ts:~962-966`) | staff, customers (tracking) |
| 18 | Print run | uuid, shown by day; own-batch runs point at a bulk order | paper-next | `schema.ts:397-417`; URL `/runs/<uuid>` | staff |
| 19 | Portal order id | uuid, e.g. `3f2a…` | portal | `my-betterthanaletter/src/db/schema.ts:226-228`; shown to the customer as "reference {order.id}" (`orders/[orderId]/page.tsx:209`); in Shopify as `_portalOrder: my.betterthanaletter.com · org <slug> · order <uuid>` (`src/lib/shopify.ts:359-362`); in paper-next as `bulk_orders.portal_order_id` (`schema.ts:565`, unused) | customers, support |
| 20 | Portal recipient / config ids | uuid | portal | `schema.ts:317-319, 382-384` | systems |
| 21 | Quote number | `PG-Q-7K2MX` (5 random chars from a 33-letter alphabet) + a 64-hex retrieval token | quote tool | `quote-pinatagrams/src/lib/quote-number.ts:2-9`; unique index `src/db/schema.ts:157` | customers, CRM deal notes |
| 22 | Builder draft nonce | 32 hex, `_builderNonce` | builder | `builder-pinatagrams/src/app/api/checkout/route.ts:1099, 1156` | AI agents, the cart |
| 23 | MCP idempotency key | caller's UUID, ≥ 16 chars, 24 h | caller | `builder-ordering-mcp/src/lib/mcp-tools/checkout.ts:62, 614-615` | AI agents |
| 24 | Shopify tags as channel markers | `builder`, `variant-<name>`; `my-btal`, `corporate` | builder / portal | `checkout/route.ts:1132`; `my-betterthanaletter/src/lib/shopify.ts:341` | reports; hub channel split also uses the app name (`admin.btal/src/lib/metrics-sync.ts:42-47`) |
| 25 | Hub stock dedupe keys | `shopify:{shop}:{orderId}:{lineItemId}`, `restock:{eventId}:{lineItemId}`, `corp:{quoteNumber\|paperJobId}:{lineNo}` | hub | `admin.btal/src/db/schema.ts:226-231` | systems |
| 26 | Hub `corp_ref` | free text on a stock move and a Shopify note attribute of that exact name | hub | `schema.ts:251`; `src/lib/shopify-process.ts:553-557` | systems. **A Shopify order carrying a note attribute named `corp_ref` is skipped for stock deduction.** |
| 27 | Shopify webhook id | `X-Shopify-Webhook-Id` | Shopify | paper-next `schema.ts:292`; hub `webhook_events` | systems |
| 28 | QuickBooks invoice number | `doc_number` | QuickBooks | `admin.btal/src/db/schema.ts:1158` | customers on manual invoices |
| 29 | Hub internal rows | uuid for production orders, supply orders, tasks | hub | `schema.ts` (`productionOrders` `:605`, `supplyOrders` `:486`) | staff, by date and name only |
| 30 | Alpaca Card | campaign / order / recipient uuid; print vendor `pcmOrderId`, `pcmBatchId` (numeric); vendor reference `extRefNbr` = recipient uuid | alpaca-card, vendor | `alpaca-card/src/db/schema.ts:110-111, 234-246`; `src/lib/card-processor.ts:54, 155` | systems only; no human order number exists |
| 31 | Stripe | none yet | | | |

### C2. Collisions and ambiguities

1. **The Shopify number says nothing about the source.** Web store, builder, each builder storefront, the
   AI connector, portal single-shipment orders and four gifting platforms all get the next `#18xxxx`.
   Source is recoverable only from tags or the app name, and the gifting platforms are recognised by
   substring match on the app name (`metrics-sync.ts:42-47`).
2. **`#187142-2` is not a stable name for a piñata.** In a print run the suffix is the unit's position
   among that order's units *in that run* (`runs/[id]/page.tsx:57-60`). The same piñata reads `#187142` on
   its design page (`units/[id]/design/page.tsx:55`) and on its shipping label (`buy.ts:266`). An order
   whose units ship on two days prints `-1`, `-2` in one run and no suffix in the next. Two labels from
   one Shopify order carry the same reference. Hosted orders do not have this problem (row number is fixed).
3. **`B-1002` is a sample.** The code says so (`bulk/index.ts:91-92`). The prefix is already wrong once.
4. **`B` means "entered in paper-next", not a channel.** Every hosted channel shares the B series; the
   channel lives in `bulk_orders.channel_id`. A corporate-portal order, a CSV upload and a phone order
   would all be `B-`.
5. **The portal has no human number at all.** Support is asked to quote a 36-character uuid
   (`orders/[orderId]/page.tsx:209`). After payment the Shopify order number is never saved, so the customer
   holds `#187142` from Shopify's email and the portal cannot find it.
6. **Quote numbers are random.** `PG-Q-7K2MX` cannot be sorted or ranged, and five letters over the phone
   is harder than five digits. A collision (about 1 in 39 million per pair, more with volume) fails the
   insert on the unique index and the customer sees "couldn't save your quote"
   (`quote-pinatagrams/src/app/api/bulk/quote/route.ts:263, 523-526`); there is no retry with a new number.
7. **Two namespaces in one key.** `corp:{quoteNumber|paperJobId}:{lineNo}` (`schema.ts:230`) lets a quote
   number and a Paper job id share a slot.
8. **`corp_ref` is a trap name.** Any future "order reference" attribute must not be called `corp_ref`, or
   the hub will skip the stock deduction (`shopify-process.ts:553-557`). The portal's design docs already
   treat this as a safety rule (`my-betterthanaletter/src/db/schema.ts:286-288`).
9. **Fulfillment names leak into order fields** (`#1001.1` stored as an order name; item 5).
10. **Label purchase keys are opaque hashes.** `pn-9f3c…-1` is a good idempotency key and useless to a
    person looking at ShipStation. Shopify-imported shipments use a different shape again (item 15).
11. **Digits collide across series.** `B-1004` and `S-1004` both exist; Shopify issued `#1004` years ago.
    Typing "1004" into a search box is ambiguous by construction.
12. **Speech.** B, D, P and S-versus-F are the letters most often misheard on the phone. The two prefixes in
    use are B and S.
13. **Max+1 reuses a number if the highest order is ever hard-deleted** (`bulk/index.ts:113-121`). I did not
    find a hard delete of `orders` rows in the files read; `purge_after` exists and is unused
    (`schema.ts:~127`). Conditional risk; note it before anyone builds a purge.
14. **No reference for a replacement or a reprint.** A reshipped piñata is the same unit id with a second
    label attempt; nothing printed distinguishes it from the first.

### C3. The convention

```
PP-NNNNN[N][-UUU][-Xn]

PP      two capital letters: store/brand, then channel
NNNNN   order sequence, digits only, no leading zeros stripped
UUU     unit number within the order, zero-padded to 3
Xn      one letter + counter:  S = shipped again (replacement)   R = reprinted (same shipment)
                               X = box number (one-box orders)
```

Examples: `PW-187142`, `PB-187143-002`, `CP-20417-012`, `CP-20417-012-S1`, `CB-20418-X02`, `SM-20419-001`.
Regular expression: `^[A-Z]{2}-\d{4,7}(-\d{3})?(-[SRX]\d{1,2})?$`. Longest form 18 characters.

**Prefixes**

| Prefix | Store | Channel | Sequence |
|--------|-------|---------|----------|
| `PW` | Piñatagrams Shopify store | Web storefront checkout | Shopify's |
| `PB` | Piñatagrams Shopify store | Builder (all builder storefronts; the storefront name stays a tag) | Shopify's |
| `PA` | Piñatagrams Shopify store | AI / agent connector | Shopify's |
| `PG` | Piñatagrams Shopify store | Gifting platforms (Reachdesk, Sendoso, Goody, Postal) | Shopify's |
| `PM` | Piñatagrams Shopify store | Manual draft made by staff in Shopify admin | Shopify's |
| `CP` | Better Than A Letter corporate | Portal (my.betterthanaletter.com) | hosted |
| `CB` | Better Than A Letter corporate | Bulk entered or uploaded by staff, quote conversions | hosted |
| `SM` | internal | Samples | hosted |
| `AC` | Alpaca Card | Campaign order | hosted (when Alpaca needs a human number; not before) |
| `QT` | any | A quote, not an order | hosted |

Add a prefix only for a new store or a new way orders arrive. Do not add one per client, per storefront or
per product; those are tags.

**Two sequences only**

- **Shopify family (`P*`):** the number is Shopify's order number. Shopify owns it and it cannot be changed
  per channel, so the prefix is derived at ingest from tags and app name and stored beside it. Within this
  family the digits alone are unique, so a misheard prefix is harmless.
- **Hosted family (everything else):** **one counter for all hosted prefixes**, starting at **20001**.
  Digits alone are therefore unique here too, and a misheard `CP` / `CB` still finds the right order.
- **Length tells the family:** 4 digits = legacy `B-` / `S-`; 5 digits = hosted; 6 or more = Shopify.
  Hosted has room for about 80,000 orders before it reaches six digits; at that point continue at a value
  above Shopify's then-current number, or add a digit. Shopify is near 200,000 today.

So the rule staff learn is short: *the letters say where it came from; the digits find it.*

**Allocator.** One table in the hub, one internal endpoint:

```sql
create table order_refs (
  seq             bigint primary key,
  ref             text not null unique,          -- 'CP-20417'
  prefix          text not null,
  system          text not null,                 -- 'portal' | 'paper' | 'quote' | 'alpaca'
  idempotency_key text not null unique,          -- caller's own row id
  created_at      timestamptz not null default now()
);
create table order_ref_counter (id boolean primary key default true check (id), next bigint not null);
```

```ts
// POST /api/internal/order-ref { prefix, system, idempotencyKey }   (bearer token, like PAPER_SCHEDULE_TOKEN)
tx: existing = select ref from order_refs where idempotency_key = $key;  if (existing) return existing;
    n = update order_ref_counter set next = next + 1 returning next - 1;  // row lock: gapless, serial
    insert into order_refs (seq, ref, prefix, system, idempotency_key) values (n, `${prefix}-${n}`, …);
    return ref;
```

A counter row, not a Postgres sequence, for the reason paper-next already gives (`bulk/index.ts:104-110`):
sequences leave gaps and staff ask where the missing numbers went. The cost is that creating a hosted order
needs the hub to be up. The portal already needs the hub to price an order, so that is no new dependency
there; for paper-next it is new, and creating a sample would fail loudly if the hub is down. If that is
unacceptable, the fallback design is per-system counters with the prefix as part of the key, which gives up
"digits alone find it". I recommend the single counter.

**Why this meets each requirement**

| Requirement | How |
|-------------|-----|
| Source / store / type at a glance | two letters |
| Fits a 4×6 label and a printed graphic | ≤ 18 characters, capitals and digits; carrier reference fields take about 30 |
| Speakable | "C-P, two-zero-four-one-seven, unit twelve". Digits carry the identity; letters are a check. No letters inside the number, no `#`, no look-alike characters to spell |
| Sortable | fixed-width digits within a family; zero-padded unit; suffix last. Sort by family then number |
| Safe as an idempotency key | `[A-Z0-9-]` only, case-insensitive-safe, unique by a database constraint, never reused, no spaces or `#` to encode. `inv:CP-20417`, `cn:CP-20417:1`, `cancel:CP-20417-012`, `label:CP-20417-012-S1:a2` |
| Split shipments | units carry their own number; a box is `-Xnn`; a shipment is the set of units or the box |
| Reprints and replacements | `-R1` reprint of the same unit; `-S1` a second shipment of that unit. The original reference stays readable inside the new one |

Label attempts (void and rebuy) stay an internal counter appended to the key (`…:a2`), never printed.

### C4. Mapping from every existing format

| Today | Becomes | Rule |
|-------|---------|------|
| `#187142`, web checkout | `PW-187142` | strip `#`; prefix by channel. Default `PW` when no rule below matches |
| `#187143`, tag `builder` | `PB-187143` | tag `builder` (storefront stays in tag `variant-…`) |
| `#187144`, made by the connector | `PA-187144` | needs a marker: the connector should add tag `agent` (today it goes through the builder route and is tagged `builder` only) |
| `#187145`, app name contains reachdesk / sendoso / postal.io / goody | `PG-187145` | same test as `metrics-sync.ts:42-47`; platform stays a tag |
| `#187146`, tags `my-btal`, `corporate` (portal on the Shopify rail) | `CP-<hosted>` primary, `PW`-family Shopify number kept as secondary | portal allocates `CP-…` at invoice and writes it to the draft as a hidden attribute named `_ref` (**not** `corp_ref`, C2.8) |
| `#187147`, staff draft | `PM-187147` | Shopify `source_name` / app = draft orders |
| `#187142-2` (run position) | `PW-187142-002` | unit number = the unit's fixed index in the order (line order, then plan index), not its position in the run |
| `#1001.1` (fulfillment) | not a reference | store the order name; keep the fulfillment name in its own field |
| `B-1001` … existing | unchanged, valid forever | legacy family; parser accepts `B-\d{4}` |
| `S-1001` … existing | unchanged, valid forever | legacy family |
| `B-1001-3` | unchanged for old orders; new orders `CB-20418-003` | |
| `B-1001 box 2 of 5` | label text `CB-20418 BOX 2/5`; key `CB-20418-X02` | |
| new bulk order in paper-next | `CB-2xxxx` | from the hub allocator |
| new sample | `SM-2xxxx` | |
| portal order uuid | `CP-2xxxx` shown everywhere; uuid stays the primary key | allocated when the order leaves draft |
| `PG-Q-7K2MX` | unchanged for old quotes; new quotes `QT-2xxxx` | the retrieval token is still the secret; the number is only a name |
| Shopify draft gid, `#D123` | not customer-facing; keep as stored ids | |
| `pn-<hash>-<n>` label keys | new purchases `CB-20418-003:a1` (or `…-S1:a1`) | old keys stay as they are in `label_buys` |
| `<orderId>-<foId>` ShipStation import key | unchanged (ShipStation's own) | store beside the ref, as today (`ss_external_shipment_id`) |
| print run uuid | display name `RUN-261208-1` (day + ordinal that day); uuid stays the key | derived, no migration |
| `corp:{quoteNumber\|paperJobId}:{lineNo}` | `corp:{order_ref}:{unit_no}` | one namespace |
| QuickBooks `doc_number` | for portal orders, set the Stripe invoice custom field and the QuickBooks memo to the `CP-` ref | QuickBooks keeps its own numbering for manual invoices |
| Alpaca recipient uuid as vendor reference | unchanged until Alpaca needs phone support; then `AC-2xxxx-001` | |
| Stripe invoice number | Stripe's own; `metadata.order_ref` and a custom field carry ours | do not fight Stripe's numbering |

### C5. Rolling it out without renumbering history

1. **Write the grammar once.** A 40-line module: `parseRef`, `formatRef`, `unitRef`, `isLegacy`, plus the
   Shopify channel rule (tags and app name → prefix). There is no shared package across these repos, so it
   is copied into each with the same test file. Search boxes everywhere accept `#187142`, `187142`,
   `PW-187142`, `B-1001`, `b1001` and bare digits.
2. **Add columns, change no existing value.** paper-next `orders.ref` and `order_units.unit_no`; portal
   `corporate_orders.order_ref`; quote `quotes.ref`. `orders.number` stays exactly as it is.
3. **Backfill `ref` for history by rule,** not by renumbering: Shopify orders get their `P*` prefix from
   stored tags and app name; `B-` and `S-` orders get `ref = number`. A row whose channel cannot be
   determined gets `PW` and a flag for review.
4. **Fix the unstable suffix first** (C2.2): give every Shopify unit a fixed `unit_no` and print that. This
   is a correctness fix that stands on its own and should ship before any prefix work.
5. **Turn on the hub allocator.** From a chosen date, new hosted orders in paper-next take `CB-` / `SM-`
   from it; new portal orders take `CP-`; new quotes take `QT-`. The old `B` and `S` series stop growing.
   No old number changes.
6. **Print the new form.** Cards, box sheets and the label reference print `ref`. For Shopify orders the
   customer-facing emails still say `#187142` (Shopify's), and `PW-187142` contains it, so nobody has to
   learn a second number.
7. **Use it as the key for new money and label calls:** Stripe idempotency keys, the Paper intake and
   cancel endpoints, new label purchases. Existing `pn-…` label rows are left alone.
8. **Add the `agent` tag** in the connector and stop relying on app-name substrings where a tag can be set.
9. **Do not** change Shopify's order-number prefix in store settings. It applies to every channel at once,
   would change what customers see mid-stream, and would break every stored `#…` lookup.
10. **Write it down for staff in one paragraph** and put it on the wall by the label printer:
    letters = where it came from, digits = which order, `-012` = which piñata, `-S1` = sent again.

Order of work that gives value soonest: step 4 (stable unit numbers), then `CP-` numbers for the portal
(the uuid-on-the-phone problem and the Stripe idempotency keys both need it), then the rest.
