# Handoff brief — read this first

This folder is the brief for a set of build sessions started on 2026-12-08, one per
repository. Each session works alone in its own repository. This file is the same in every
repository; your own task is in the message that started your session.

## What is in this folder

- `PLAN.md` — the owner-facing plan (cutover, labels, floor, deals, numbering, pricing,
  Stripe, tax, multi-address cart, connector, Alpaca, strategy). It is the design you build
  from. Where this file disagrees with it, this file wins (it is newer).
- `R1`–`R9` and the first-round files (`P*`, `A*`, `B*`, `C*`, `M1`) — reviewer reports with
  file:line references and known bugs. Only the ones relevant to your repository are present.
- `patches/` (paper-next only) — two cut-off lines of work saved as `git am` mailboxes.
- `intake-planned.md` (portal only) — the contract Paper Next exposes for planned orders.

## The owner's rules for this run (his words, condensed)

1. Commit and push ONLY to the branch `claude/affectionate-volta-0ef7yg` of your repository.
   Never touch `main`. No pull requests. Deploy nothing. Change no production setting,
   database, webhook, Shopify/ShipStation/Stripe/GoHighLevel record. Read-only towards every
   live service; build and test against fakes, fixtures and local databases.
2. Everything new ships switched OFF behind a setting or environment flag, so merging the
   branch changes nothing until the owner turns it on. Say exactly what the switch is.
3. "Be meticulous about explaining what you did and how it changes the functionality of
   what is currently there." Deliver `docs/overnight/REPORT.md` in your repository:
   - what you built, per feature, in plain words a non-engineer owner can follow;
   - for each feature: what the app does TODAY, what it will do after merge with the switch
     off, and what it will do with the switch on;
   - every database migration, new environment variable, new external account or key needed;
   - honest check results: typecheck, lint, tests (counts, and any failure verbatim);
   - what was NOT built or not finished, and why;
   - a numbered "before you turn this on" list: what needs a live test and how to do it.
4. "When you think you're done, do a full critical review of all elements and refine."
   After the build, run a separate hypercritical review pass over your whole diff (fresh
   reviewers who did not write the code; correctness, money math, races, auth, time zones,
   PII). Fix what they confirm. Record findings and fixes in `REPORT.md`.
5. He does not want flattery, and he does not want build time used as a reason to skip
   something. He does want simplicity: fewer concepts, plain words on screen.
6. Never copy a secret value into code, docs, commits or messages. Never commit `.env`.
   Recipient names, addresses and messages are private: keep them out of docs and tests
   (use made-up data).
7. Push early and often. A previous run lost time because work sat unpushed. Commit each
   finished unit with tests and push it before starting the next.
8. Each repository has an `AGENTS.md`/`CLAUDE.md`; follow it (several say the Next.js
   version differs from what you know — read the docs in `node_modules/next/dist/docs/`).

## Corrections to PLAN.md (learned after it was written)

- **Who sets ship dates.** Paper Next DOES write Shopify's ship-by date when staff move a
  ship day (Settings → Sending to Shopify → Ship days is ON in production; verified against
  Shopify for orders #201809–#201821). Old ("live") Paper still does three jobs: the FIRST
  ship-by date on a new order, splitting multi-piñata fulfillment orders, and closing
  digital-only ones. Paper Next computes those and records them only (`shopifyJobs` =
  `live-paper`): 367 dates, 16 splits, 178 closes recorded in the 7 days to Dec 8.
- **Date rules are the same.** Old Paper was updated 2026-11-17/18 to the hub delivery
  calendar, so it and Paper Next agree: 862 of 879 piñatas since Nov 17 (R9). The only real
  gap: old Paper reads the per-line `_carrier` attribute, Paper Next did not (3 orders).
  The per-line carrier fix is now merged on the paper-next branch.
- **Activity log bug.** `paper-next/src/lib/activity.ts:568` says "here only; Shopify was
  not changed" on every ship-day move, even when the move was sent to Shopify. Fix it to
  say what actually happened (sent / waiting / not sent and why).
- **Labels.** Production is in REAL label mode and single labels have been bought through
  Paper Next successfully. What is missing: buying a batch, and the USPS SCAN form, which
  the fulfillment team must be able to see and print.
- **Orders with no requested date** land on the next ship day (13 hand-keyed orders on Dec 7
  each had to be moved by hand). Planned/scheduled orders should absorb this case.

## Decisions the owner made on 2026-12-08

- **Deals / CRM**: owned by us, inside my.betterthanaletter (staff area), not in the hub
  and not left in GoHighLevel. Running in tandem with GoHighLevel for a while is fine, so
  build the whole thing; duplicate, do not integrate tightly. Leads can come from the bulk
  form, from Meta lead ads, and by hand. Staff put jobs on Paper's calendar BEFORE they are
  confirmed, so a deal can push a tentative ("in planning") job to Paper with four flags:
  paid, graphics locked, list locked, ready.
- **Order numbering**: keep ONE simple, searchable order number as the true reference
  (short; the PLAN's long `PP-NNNNN-UUU-Xn` form is too much — keep a short prefix and a
  number at most). Separately, the floor sees a plain-words label: the corporate order's
  full name and which piece it is ("Acme Holiday Gifts — 14 of 103"), which must match the
  order's detail page.
- **Pack station on the TV**: as a packer works an order, the TV shows that piñata's
  graphic and message label so they can match it by eye against the pre-printed one, and
  the shipping label prints at that same moment. Build it, and keep it adjustable (what is
  shown, when the label prints, scan vs tap to advance) through settings, not code.
- **Multi-address carts** (owner confirmed 2026-12-08, replacing the earlier "one Shopify
  order per recipient" wording): one-recipient orders stay on Shopify checkout exactly as
  today. A cart with several addresses is paid through Stripe, with sales tax worked out
  per delivery address for the states we have nexus in and Shopify discount codes still
  honoured (resolved through the hub's discount endpoint, never copied into Stripe). After
  payment the cart goes STRAIGHT TO PAPER NEXT as a new hosted channel, `builder-multi`,
  through `POST /api/intake/orders` — NO Shopify order is created. One cart is one order
  with N recipients; each piñata gets its own label through Paper. The builder sends the
  buyer's emails (receipt, shipped per recipient) itself.
- **Sales tax for portal (Stripe) orders**: charged only for states we have nexus in, from
  a "states we have nexus in" tool (add/remove states, look up the rate for an address).
  Per-state switch for which address decides (billing vs delivery); owner asked for billing.
- **QR platform**: a new standalone product in its own repository (`qr-platform`):
  create a QR code, choose what is behind it (link, video, page, file, digital product),
  change the destination later, custom domains, scan counts, and an API other apps call
  (Piñatagrams next; Alpaca Card; PostcardMania mail pieces).
- **Emails**: ShipStation customer emails are off; Shopify sends them for Shopify orders.
  Portal orders need their own order/shipping emails (Resend is already in the stack).

## Contracts between repositories (so parallel sessions meet in the middle)

- **Portal → Paper Next, planned orders**: `POST /api/intake/planned` on Paper Next,
  documented in `docs/intake-planned.md` in paper-next (copied into the portal's folder).
  The Paper Next session may refine it but must keep it backward compatible and update the
  document; the portal session codes to the document.
- **Builder → Paper Next, paid multi-recipient carts** (owner confirmed 2026-12-08): the
  paper-next session builds the receiving side and documents it in `docs/intake-orders.md`;
  the builder session codes the sending side to the same shape.
  `POST /api/intake/orders` — `Authorization: Bearer <intake secret>`, `Idempotency-Key: <cart id>`;
  body `{ channel: "builder-multi", reference, placedAt, buyer: { name, email, phone? },
  payment: { provider: "stripe", paymentIntentId, paidCents, currency }, discount: { code, cents } | null,
  units: [ { unitRef, sku, bodyStyle, fillings[], addOns[], art: { frontUrl, insideUrl?, hash },
  message, recipient: { name, company?, address1, address2?, city, state, zip, country, phone? },
  requestedDate (YYYY-MM-DD), carrier ("usps" | "fedex"), shippingTitle, priceCents,
  shippingCents, taxCents, discountCents } ] }` → `200 { orderId, reference, units: [ { unitRef,
  paperUnitId, shipDay } ] }`; a replay with the same key returns the same body and creates
  nothing; `4xx { error, field? }`; the whole request is rejected atomically on any bad unit.
  `GET /api/intake/orders/{reference}` → per unit `{ unitRef, status, shipDay, carrier,
  trackingNumber?, trackingUrl? }`.
  `POST /api/intake/orders/{reference}/units/{unitRef}/cancel` → cancels an unshipped unit;
  `409` once labelled or shipped.
  Shipped notice out (generic per channel; the portal will use it too): Paper POSTs to the
  channel's notify URL `{ event: "unit.shipped", eventId, reference, unitRef, carrier,
  trackingNumber, trackingUrl, shippedAt }` with `X-Paper-Signature: sha256=<HMAC of the raw
  body with the channel's secret>`, from a durable outbox with retries.
- **Anything → QR platform**: `POST /api/v1/codes` (create: destination, label, owner
  reference, optional domain) → `{ id, shortUrl, svgUrl, pngUrl }`; `PATCH /api/v1/codes/:id`
  (change destination); `GET /api/v1/codes/:id/stats`. Bearer API key per calling app.
  The QR session owns this and documents it in its README; callers code to this shape
  behind a flag and a `QR_API_URL` / `QR_API_KEY` pair.
- **Order reference**: until a shared counter exists, each app keeps its own numbers; do
  not invent a cross-app counter in more than one place. Paper Next shows whatever
  reference the source gives it, plus the plain-words floor label.
