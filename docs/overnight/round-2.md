# Round 2 contracts: Stripe orders counted in Hub, tax in Hub, refunds from Paper

Status: agreed shape for the branch `claude/affectionate-volta-0ef7yg` in every repo.
Everything here ships **switched off** and changes nothing live until a person turns it on.
The owner of each contract publishes the final wording in its own repo; this page is the
starting point all four sessions build against.

## A. Paper → Hub stock events, version 2 (owner: Hub receives, Paper sends)

Same door, same token, same retries as v1 (`POST {HUB_URL}/api/ingest/paper-units`,
`Authorization: Bearer <HUB_PAPER_UNITS_TOKEN>`, Paper's `docs/hub-paper-units.md`).
Version 2 only **adds** keys and two events. Hub accepts v1 bodies forever.

### A1. `unit.accepted`: new optional keys, after `paidCents`

| Key | Type | Meaning |
|---|---|---|
| `priceCents` `shippingCents` `taxCents` `discountCents` | integer ≥ 0 | This piñata's amounts exactly as the channel sent them. `paidCents` stays `price + shipping + tax − discount`. |
| `currency` | `"usd"` | Always `usd` today. |
| `carrier` | `"fedex"` \| `"usps"` \| `null` | The carrier Paper planned when it took the piñata in. |
| `shipTo` | `{ "state": "TX", "zip": "78701", "country": "US" }` | Two-letter state, five-digit ZIP, two-letter country. Nothing else of the address. |
| `buyer` | `{ "email": "...", "marketingOptIn": true \| false \| null }` | The payer, lower-cased. `marketingOptIn` as the channel sent it; `null` if it did not say. |
| `paidAt` | ISO 8601 UTC | When the channel took the payment. |

### A2. New event `unit.shipped`

Sent once when the piñata's label is printed or the piñata is marked shipped, whichever
Paper treats as "shipped" for the channel's own shipped notice. Same identity keys as v1
(`eventId`, `channel`, `reference`, `unitRef`, `paperOrderNumber`, `paperUnitNumber`, `sku`,
`bodyStyle`), then:

| Key | Type | Meaning |
|---|---|---|
| `occurredAt` | ISO 8601 UTC | When it shipped. |
| `carrier` | `"fedex"` \| `"usps"` | The carrier on the label. |
| `service` | string ≤ 80 | The service on the label, e.g. `FedEx 2Day`, `USPS Priority Mail`. |
| `trackingNumber` | string ≤ 64 or `null` | |

A shipped piñata is never sent `unit.cancelled` afterwards (unchanged from v1).

### A3. New event `unit.refunded`

Sent once per refund that touches the piñata, after the channel confirms the money went
back. Same identity keys, then `occurredAt` (when refunded), `refundCents` (integer > 0,
this piñata's share), `refundId` (the channel's id for the refund, ≤ 100). A refund before
shipping is sent **as well as** `unit.cancelled` (one moves stock, the other money).
Hub dedupes on `eventId` and also on `(channel, refundId, unitRef)`.

### A4. What Hub does with them

- Stock: unchanged from v1 (accepted −1, cancelled +1, shipped and refunded move nothing).
- Revenue and orders: a Hub channel per Paper channel (e.g. `paper:builder-multi`) in the
  same daily table Shopify channels use, counted the way Hub counts Shopify revenue today.
  Refunds reduce the day they happened.
- Costs: `unit.shipped` counts one FedEx or USPS shipment for that day, as Shopify
  shipments are counted, so COGS charges postage the same way.
- Review requests: `unit.shipped` schedules one request per order (`channel:reference`) to
  `buyer.email`, on the same delay, suppression list and unsubscribe rules as Shopify's.
- Tax thresholds: sales per ship-to state (section B).

## B. Sales tax lives in Hub (owner: Hub)

Hub holds the list of states the company collects in, and tracks each state's sales against
its economic-nexus threshold. Portal and Builder read from Hub.

- Hub page `/tax`: the Portal's current model moves here unchanged (state, which address
  decides, shipping taxed, start and end day, registration number, note, full change
  history, nothing deleted), plus thresholds per state (sales dollars, transaction count,
  the measuring period, source link and "confirm with the accountant" flag).
- Sales per state: from Shopify orders (ship-to state) plus `unit.accepted` and
  `unit.refunded` above. A backfill script reads past Shopify orders, read-only.
- Stripe Tax registrations: Hub reads and compares. Writing to Stripe sits behind a
  switch that starts **off**, exactly as the Portal built it.
- Public read, no token (the list is what checkout shows anyway):
  `GET /api/public/tax-states` →
  `{ "asOf": ISO, "states": [ { "state": "TX", "basis": "delivery" | "billing", "taxShipping": bool, "startsOn": "YYYY-MM-DD", "endsOn": "YYYY-MM-DD" | null } ], "taxCodes": { "product": "txcd_…", "shipping": "txcd_…" } }`.
  No registration numbers, notes or history in it. Cached 5 minutes.
- Portal: reads this instead of its own table when its switch "Tax list comes from the Hub"
  is on; its `/staff/tax` then shows the Hub's list read-only with a link to Hub. A one-time
  script copies the Portal's list into Hub.
- Builder: Stripe Tax collects only where Stripe has a registration, so the builder's
  checkout needs no change; its staff page shows whether Hub's list and Stripe's
  registrations agree.

## C. Refunds start in Paper (owner: Paper defines, channels execute)

Staff refund a piñata from Paper's order page. Paper asks the channel that took the money;
the channel refunds through Stripe and answers. Paper never touches Stripe.

```
POST {channel notify address}        (the same address and signature as the shipped notices)
{ "event": "unit.refund_requested", "eventId", "reference", "unitRef", "paperOrderNumber",
  "paperUnitNumber", "amountCents", "includesShipping": bool, "reason": string ≤ 500,
  "requestedBy": staff email, "requestedAt": ISO }
```

The channel answers `200 { "result": "refunded", "refundId", "amountCents" }`,
`200 { "result": "already_refunded", "refundId", "amountCents" }`, or `422 { "error" }`
(more than was paid, disputed, too old). Paper shows the result, sends `unit.refunded` to
Hub (A3), and, if the piñata had not shipped and staff chose "cancel and refund", cancels it.
The channel emails the buyer its usual refund email. Paper's refund button starts off, per
channel. Large refunds keep the Portal's approval rule ($500, admins) on Paper's side.

**Builder, after the money review (2026-12-09):**
- `already_refunded` can answer a **new** eventId: when Paper asks for the whole of a piñata
  that staff already refunded in full on the builder's staff page, the builder answers
  `200 { "result": "already_refunded", "refundId", "amountCents" }` with that refund. Paper
  treats it as done and sends `unit.refunded`; the Hub drops a repeat of the same refund id.
  (A piñata refunded at another Paper request's asking is still refused: Paper already has
  that answer.)
- `422` also when money went back around the builder (a refund made in Stripe's dashboard,
  or a refund Stripe reported as failed): "check Stripe".
- A refund still pending at Stripe is answered `503` (not known yet; Ask again), never
  `refunded`.
- The builder's staff page applies the same $500 rule: once an order's refunds, the new one
  counted, pass $500, a second named person must approve.

## D. Builder, Stripe path only (owner: Builder)

- Marketing opt-in checkbox on the group checkout; unticked by default; sent to Paper as
  `buyer.marketingOptIn`.
- The buyer's email is asked on the builder before Shopify checkout too, so both paths
  capture it (Shopify still collects its own at checkout).
- Server-side purchase conversions for Stripe orders: Meta Conversions API and Google Ads
  conversion upload, each behind its own switch and keys, deduplicated with the browser
  pixel's event id. Off until keys are set.
