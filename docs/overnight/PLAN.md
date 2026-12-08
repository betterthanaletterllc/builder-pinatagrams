# Better Than A Letter — overnight plan: cutover, floor, money, strategy

Dec 8, 2026 · @Nathan Butorac

Old Paper must stay on for now, daily labels can start moving into Paper tomorrow one at a time, and the largest risk in the business is building new systems before the last one is switched on. This plan follows the [platform audit](https://claude.ai/artifact/RvCSd5biTVrCv7gwHqe9DQ); the eight detailed reviews behind it, with file and line references and draft code, are in the [findings appendix](https://claude.ai/artifact/YKL6DPheudUCMgKWE7nkT1). Nothing was changed in any repository or production system.

## Summary

| Topic | Finding | Next step |
| --- | --- | --- |
| Old Paper | Still sets every ship-by date and split within seconds. Paper Next is set to leave those jobs to it, and its own versions have never run on the real store | Fix webhooks and three split bugs, then run the shutdown steps |
| Ship-day rules | Paper Next uses different date rules and ignores the per-line carrier the storefront still writes | Decide on mixed-carrier carts before handover |
| Daily labels | Built, never used. Whole batch tomorrow: no. First supervised labels tomorrow: yes. Full switch on day 4 or 5 | Day-0 checks, then one USPS and one FedEx label |
| Fulfillment Calendar | December 1 failed on typed counts and loose PDFs. About 11.5 build days replace it | Jobs per graphic, floor view, print checks |
| Deals | 838 opportunities, 38 open, every open value $0, 18% win rate, six stages that are email steps | Deal board in the portal; tentative jobs with readiness flags on Paper's calendar |
| Order numbers | 31 formats in use; the unit suffix printed on cards is not stable | `PP-NNNNN-UUU`, starting with fixed unit numbers |
| Pricing | Cost has one home; prices do not. The portal sells guaranteed delivery at the standard price | Fix that fault; one price rule table per outlet |
| Stripe | No Stripe code exists. The current plan would count revenue twice | Stripe Invoices in the portal; per-unit rows make partial refunds one action |
| Ordering connector | Live from a stale branch with no sign-in | Keep ordering off until it shares the builder's code |
| Alpaca Card | The rewrite cannot open a printed card. Live has a bug that mails the preview card | 3-week minimum port, after the stop list clears |
| Printers | Printhead may be discontinued; shipping labels wear the heads | Buy a spare head; move shipping labels to a thermal printer |

### Decisions needed

- [ ] Approve the order of work and the stop list in the strategy section.
- [ ] Pick the date for the first supervised labels in Paper.
- [ ] Confirm `MCP_ORDERING_ENABLED` is off, or accept the connector's pricing differences.
- [ ] Decide whether mixed-carrier carts are handled in code or by hand at handover.
- [ ] Confirm whether GoHighLevel's SMS, inbox or calls are in daily use.

### Build time is not the constraint

The day counts in this plan are one developer's time. The whole review behind it took under an hour of agent work, and the code for most slices can be written at similar speed. What cannot be compressed is proof on live orders: the first real label, the first real split on the store, the first job the warehouse prints from the floor view. The order of work is set by which of those proofs each later step depends on, not by how long the code takes.

## Turning old Paper off

Old Paper should stay on until four fixes land in Paper Next. Paper Next is not splitting orders because it is set not to: printing and Shopify jobs are separate switches, and only printing has been moved.

### Why Paper Next is not splitting

- The setting `shopifyJobs` defaults to `live-paper` (`paper-next/src/lib/settings.ts:217`). While it holds that value, Paper Next records every split, deadline and digital close as "Not sent: live Paper does this job".
- Confirm it at Settings → Sending to Shopify → "Live Paper's jobs". The chip reads "Live Paper" with a count of splits recorded only.
- Shopify on the night of December 7 shows a ship-by deadline written 3 to 4 seconds after every new order, on every order checked. Paper Next's webhooks have been refused since November 3 and its fallback runs every 10 minutes, so that writer is old Paper.

Two different dates are in play, and both statements about them are true:

| Date | Who computes it | Evidence |
| --- | --- | --- |
| The ship day on Paper Next's board and print runs, which the team works from | Paper Next, with its own rules since November 17 | `src/lib/schedule/operations.ts:145-176` |
| The split and the ship-by deadline stored on the Shopify order, which ShipStation sees | Old Paper | Order #201732's Shopify timeline reads "Piñatagrams: Paper split the fulfillment for 1 item" four seconds after the order. Paper Next's Shopify app is named `paper-next` (`SETUP.md:70`) |

Shopify's timeline does not record who sets a deadline, so the deadline writer is inferred from the same four-second timing and from old Paper's code doing both in one step. Three checks settle it for certain: the chip at Settings → Sending to Shopify; whether Paper Next's outbox rows for deadlines read "sent" or "not sent"; and whether Upstash shows `birth-order` runs for today's orders.

### What old Paper does today

The live system is the GitLab group `better-than-a-letter/pinatagrams-monorepo`: a Bun/Hono `backend` and a static `paper` staff app, both on Render, last commit November 18.

| Job | How it runs | Paper Next replacement |
| --- | --- | --- |
| Split a multi-piñata fulfillment order into one per piñata | Shopify webhooks `ORDERS_CREATE` and `ORDERS_UPDATED` | Built, off, never sent to the real store |
| Set each ship-by date (6 am Central) | Same webhooks | Built, off, uses different date rules |
| Close digital-only fulfillment orders | Same webhooks | Built, off |
| Weekday catch-up pass | QStash schedule `shopify-update-collections`, 12:00 UTC Monday to Friday | Hourly reconcile plus 10-minute sweep |
| Switch the ShipStation service for a line whose carrier differs from the order | Reads the `_carrier` line attribute | None. Paper Next never reads `_carrier` |
| Hold hand-entered corporate collections | Upstash Redis only | No migration path |

Old Paper sends no customer emails, writes no tags, buys no labels and serves nothing to the storefront. Suspending it breaks no customer-facing page. The burst of fulfillment closes around 15:15 UTC each ship day is ShipStation, by elimination.

### What changes for customers at handover

Paper Next has computed ship days with new rules since November 17. Orders dated after the switch follow them; orders already dated keep their dates.

| Case | Old Paper | Paper Next |
| --- | --- | --- |
| FedEx with a requested date | Arrives by the date, can be early | Arrives exactly on the date, so some ship days are later |
| Saturday request | Arrives Friday or earlier | Ships Thursday for Saturday delivery; the ShipStation label needs Saturday ticked by hand |
| Earliest ship day | Next Monday to Friday | Next day the shop is open, which can be Saturday |
| USPS and holiday weeks | Compiled holiday list | Hub ship-day table; results differ around holidays |
| Mixed-carrier order | Each line follows its own `_carrier` | Every piñata follows the order-level carrier |

The storefront still writes `_carrier` on every line (seen on orders #201731 to #201742). A cart mixing a FedEx piñata and a USPS piñata would get the wrong ship day and label service after handover.

### Fix before the switch

1. **Webhooks.** Two client secrets are active on Shopify app 442858602497 and Shopify signs with the older one. Revoke the November 2 secret (ends `8b26`), wait up to an hour, then run `bun run webhooks:register -- --move`. Revoking the other secret cuts Paper Next off Shopify.
2. **A refused split is never retried** (`src/lib/shopify/writer.ts:278-296`). One bad token or missing permission at handover leaves orders unsplit with no retry button.
3. **A fulfillment order is split once, ever** (`writer.ts:271-277`). A piñata added to an already-split order is never split.
4. **Orders over 50 lines stay partly split** (`src/lib/shopify/mutations.ts:163`).
5. **Read `_carrier` per line**, or decide that mixed-carrier carts are handled by hand.

### Pre-flight

- [ ] A real order produces an inbox row whose webhook id does not start `synthetic-`.
- [ ] Settings → Sending to Shopify → "Test connection" passes, and `SHOPIFY_WRITES_KILL` is not set in Vercel.
- [ ] Staff have printed real runs from Paper Next ("Where cards print from" = paper-next).
- [ ] `bun run art:backfill -- --production` shows nothing uncopied.
- [ ] The latest parity run is read, and every conflict is one of the rule differences above.
- [ ] Open hand-entered collections in Redis are re-entered in Paper Next or exported.
- [ ] Written down: every Render service built from the monorepo (including preview and staging), the QStash schedule id, and the old Shopify app's name and its three webhooks.
- [ ] A named person can resume Render and run `bootstrap:webhooks` for a rollback.

### Steps

Run on a weekday after 12:45 UTC, before the day's labels are bought.

1. Render → `backend` and `paper` → turn Auto-Deploy off. Check: the setting shows off.
2. Upstash → QStash → Schedules → `shopify-update-collections` → Pause. Check: no next-run time, and no second schedule points at the same host.
3. Wait until no `birth-order` or `update-collection` run is active in Upstash.
4. Render → `backend` → Suspend, plus any preview or staging backend. Check: the API's `/health` no longer answers.
5. Within five minutes: Paper Next → Settings → Sending to Shopify → "Take over". Check: the chip no longer reads "Live Paper".
6. Board → "Check Shopify now".
7. On the first three real multi-piñata orders, check Shopify (one fulfillment order per piñata, each with a ship-by date, one app in the timeline), Paper Next (sent, not refused) and ShipStation (one shipment per piñata).
8. Watch one full ship day: nothing ran at old Paper at 12:00 UTC, and Paper Next's 12:20 parity and hourly reconcile ran.
9. After two quiet weeks, uninstall the old custom app in Shopify. This removes its three webhooks and ends rollback.
10. Weeks later: delete the paused schedule and export Redis. Keep the GCS bucket; it is the only copy of art for older custom orders.

Never take over while the Render backend is running. Two writers produce two apps in the order timeline, refused splits, and ship-by dates flipping between two days.

### Rollback

1. Paper Next → Settings → "Give them back to live Paper". Emergency stop: set `SHOPIFY_WRITES_KILL` in Vercel and redeploy.
2. Render → resume `backend` and `paper`.
3. If Shopify removed the old app's webhooks, run `bun run bootstrap:webhooks -- --all` in `apps/backend` with production settings.
4. Upstash → resume the schedule.

Rollback is trustworthy for a day or two. After that Shopify drops the old app's webhook subscriptions for repeated failures.

### Loose ends in GitLab

- `GET /v1/collections*` on old Paper returns recipient names, addresses and messages with no sign-in, and `POST /v1/workflow/trigger/:name` is also open.
- The dormant `paperv2` project has a committed `.env` in its repo root. Rotate whatever it holds.
- `GO_LIVE.md` names buttons that do not exist and omits preview services, in-flight workflows, Redis collections and the `_carrier` gap.

## Buying daily labels in Paper

The whole daily batch cannot move to Paper tomorrow; the first supervised labels can. No real Shopify-order label has ever been bought through this path (`paper-next/TODO.md:81-83`: "BUILT, NOT YET USED"), so the first one is the test.

### What exists

- One label per Shopify piñata, bought through the ShipStation API on the shipment ShipStation imported, as a 4×6 PDF (`src/lib/labels/v2/shopify-buy.ts:449-585`).
- Price ceilings per label kind ($15 USPS First Class, $25 Priority, $25 FedEx 2Day, $60 XL) and a $0.50 drift check between quote and buy.
- A double-buy guard inside Paper: one live purchase row per unit, and a timeout blocks retries until someone presses "Look again".
- A merged labels PDF in print-run order, with a "NO LABEL" slip in the position of every unit not bought in Paper.
- Void, and reprint by re-download.

### What is missing

- Batch buying. The batch tables are never written; there is no batch total, daily cap or stop rule.
- Multi-piñata orders sharing a fulfillment order are refused by design, as are multi-package shipments. They stay in ShipStation.
- No end-of-day manifest or USPS SCAN form, no address pre-check, no comparison of the charged cost with the quote, no scheduled check that Shopify was told.
- Four behaviours are unproven until a real order: ShipStation keeps the Shopify link after Paper's update, the customer gets exactly one email, the API quote equals the ShipStation screen price, and what a void does to the Shopify fulfillment.

### Rollout

| Day | What | Pass condition |
| --- | --- | --- |
| 0 | Confirm ShipStation's own shipment emails are off for the Shopify store; review ceilings; tell Kelsey which orders are held back | Emails off |
| 1 morning | One USPS First Class order, alone on its fulfillment order: price, compare with ShipStation, buy, print on the Afinia, check ShipStation and Shopify | Price within cents; label scans; Shopify fulfilled with this tracking; one customer email |
| 1 | One FedEx 2Day order, same checks; then void one cheap USPS label on purpose | Void behaviour written down |
| 1 | Up to 5 more, one at a time; Kelsey buys the rest in ShipStation afterwards | 5 of 5 handed off |
| 2 | Deploy the batch panel (about 8 to 9 hours of code, drafted, not compiled or tested); supervised batch of the first 10 to 15 single-piñata orders | No unknowns; total charged equals total quoted |
| 3 | Full run through Paper; ShipStation for refused ones only | Leftovers are only the expected kinds |
| 4 to 5 | Switch; the ShipStation batch stops | A week of label checks with no eligible label bought in ShipStation |

The rule for every stage: Paper first, ShipStation after, never the same orders in both at once. Paper checks "already labelled in ShipStation?" before the quote and does not check again before the buy (`shopify-buy.ts:220-231`), a window of up to 90 seconds.

### Before the first label

- [ ] ShipStation's own shipment emails are off for the Shopify store.
- [ ] `LABEL_BUYING_KILL` is not set, and someone who can set it in Vercel is reachable.
- [ ] Settings → Buying labels: real labels allowed, Shopify labels on, ceilings reviewed.
- [ ] The FedEx account Paper will use is confirmed. ShipStation has two connected: `fedex` and `fedex_walleted`.
- [ ] Standard and Chonky weights in Settings match what staff use in ShipStation.
- [ ] Kelsey knows which orders are bought in Paper and does not select them in ShipStation.

### Stop conditions

Switch Shopify labels off if any of these appears: two tracking numbers on one order, two customer emails, a label whose service differs from the plan, an unknown that "Look again" cannot settle, or a quote that differs from ShipStation's price by more than cents.

### Bugs to fix before batches

| Severity | Problem | Where |
| --- | --- | --- |
| Medium | No time budget: three 45-second writes sit under a 60-second page limit, so a slow ShipStation can kill the function after the purchase is claimed | `shopify-buy.ts` buy path |
| Medium | The merged PDF makes two unspaced ShipStation requests per label against a shared 200-per-minute limit; a rate-limit reply prints a false "NO LABEL" slip | `collate.ts` |
| Medium | "Look again" adopts any label under ShipStation's key, including one staff bought there, and records it as bought in Paper | `shopify-buy.ts` |
| Medium | The hand-off check to Shopify is a manual button, so a missed fulfillment goes unnoticed | `shopify-buy.ts:630-679` |
| Low to medium | A FedEx-tier order to a PO box is planned as FedEx 2Day | label planning |

### Multi-piñata orders

About 5 to 10% of dailies hold more than one piñata, and that share will rise once one cart can ship to several addresses. Paper refuses a label only while two piñatas share one fulfillment order. Once the order is split to one fulfillment order per piñata, each is eligible. So multi-piñata label buying depends on the split job working, which is the old-Paper handover.

### USPS SCAN form

The SCAN form is in daily use and Paper produces none. Labels bought through Paper are bought on the ShipStation account, so they appear in ShipStation and can go on its end-of-day form.

- **During rollout:** keep creating the SCAN form in ShipStation at end of day, and check on day 1 that the labels bought in Paper are listed on it. This is a pass condition before any batch.
- **Before the full switch:** add a "Close the day" button in Paper that asks ShipStation's manifest API for the form covering that day's USPS labels and stores the PDF with the run. About one day of work. ShipStation's API exposes manifests; the exact call needs checking against its documentation.

## Replacing the Fulfillment Calendar

Moving bulk jobs from the calendar into Paper takes about 11.5 build days, and one rule from it would have stopped the December 1 mistake. The calendar fails because counts, titles and file pairings are typed by hand into a free-text event.

### What happened on December 1

- One event was titled "BULK ORDER: Artificial Ice - 102 Reindeer".
- Its description named two clients: Perfect Parties 73 and Artificial Ice 30. That is 103, not 102.
- It held four loose PDFs: two label files and two graphics files, with nothing tying a graphic to an address list.
- Both jobs were re-created on December 8 as separate events, as "30 BLUE" and "73 Googly".
- Because every unit in each job carried the same graphic, no order-details pages were printed, so nothing on the bench identified which stack was which.

### The rule set

A print job is one order, one graphic variant (front art, inside art or none, body style) and one ship group. Everything else follows from that.

| Failure | Rule that prevents it |
| --- | --- |
| Wrong count | The count is the number of rows in the job. Nobody types it. Every PDF starts with a header card and ends with a trailer card stating the count |
| Two clients in one job | A job belongs to one order and an order has one client |
| Graphic paired with the wrong address list | Graphics and labels download from the same job screen, both named with one short job code that is printed on both |
| Label file has the wrong number of pages | An uploaded labels PDF must have pages equal to units (or boxes for one-box jobs), or the upload is refused. This check alone would have caught December 1 |
| Front and inside mismatched | Sides are a field on the order. Front-only jobs have no inside file |
| Wrong body style | Body style is part of the variant, so it splits jobs and prints large on the header card |
| One-box job packed as individual | Ship mode is on the order; the floor screen shows "ONE BOX: 40 units, 1 box, 1 label" |
| Art changed after printing started | Art is frozen when the job is cut. A change after the first check voids the job code and an admin chooses reprint or keep |
| Rush add after the cut | Added rows become an add-on job with its own files and count |
| Reprint after a jam | Reprint is an action: side, range, reason. Paper produces only those pages |
| Two reps tap the same step | Checks are an append-only ledger with one id per tap; the second tap shows "already done by Dana 10:42" |
| Job closed by a mis-tap | A job closes only when fronts, insides, labels and packed all equal the expected count, or an admin overrides with a typed reason |

### What Paper has and lacks

Paper already has bulk orders with B-numbers, a one-box ship mode, front and inside art per row, frozen print runs, a restricted `fulfillment` role, a per-unit code on the details card, and an action log. It holds no prices.

It lacks a job below the order, any printed or packed state, a labels file for bulk orders, a notes field, a front-only flag, a replacement order type, a floor view and a phone layout. Two smaller defects need fixing first:

- `cutPrintRun` is not atomic and allows two cuts at once (`src/lib/runs.ts:90-108`).
- Cards render at 8×4 inches while the roll is 8×3.9 (`label-cards.css:295`). This needs a physical check.

### Build order

| Slice | Days | What VMA gets |
| --- | --- | --- |
| Harden runs | 1 | Nothing visible; stops double cuts |
| Order fields | 1.5 | Notes, front-only, replacement type, quantity entry |
| Jobs | 3 | Every different graphic becomes its own print job with a code and computed count |
| Floor view with labels upload | 3 | A phone-first page of today's jobs with the files for each, and the page-count check |
| Print checks and ledger | 3 | Tap when fronts, insides and labels are printed and when units are packed; live progress per rep |
| TV board | 1 | A read-only wall view of today's jobs and progress |
| Reprint, art lock, add-on jobs | 2.5 | The exception paths |
| Detail slip on the label roll | 1.5 | Order details printed as a 4×6 slip before each label |

The first five slices replace the calendar. Left out on purpose: offline mode, QR scanning, per-unit taps on uniform jobs, and batch label buying for bulk orders (4 to 6 days, later).

### The TV and the detail pages

A TV replaces the calendar event; it does not replace detail pages where units differ. The identifier has to travel with the unit, and a screen cannot do that.

The cheaper answer is to print each unit's details as a 4×6 matte slip immediately before its shipping label. The pairing becomes physical, the gloss roll carries only art, and uniform jobs need no detail page at all, only the job code on the header card.

### VMA access

Paper signs in with Google only. VMA reps need Google accounts and the sign-in app must allow outside users (`GO_LIVE.md:42-45`). The `fulfillment` role already limits them to the features switched on for it.

### Tentative jobs and readiness flags

Kelsey sometimes puts a job on the calendar before it is confirmed, so the warehouse and stock can prepare. Paper needs the same thing as a first-class state.

- A deal with a likely ship date pushes a **planned** bulk order to Paper: client, product, quantity, ship mode, target date. It shows on Paper's calendar with a dashed outline and the deal stage.
- The planned order updates itself as the deal moves. If the deal is lost, it disappears and the action log records why.
- The hub counts planned quantities in its stock forecast, marked as unconfirmed.

| Flag | Set by | Meaning |
| --- | --- | --- |
| Paid | Stripe, through the portal | Invoice paid, or the organization has terms |
| Art locked | Portal, on proof approval | Front and inside art are final |
| List locked | Portal | Addresses are final and validated |
| Stock | Hub | Enough bodies, filling and media for the quantity |

A planned order can be seen and scheduled with any flags missing. It cannot be cut into print jobs until all four are green, unless an admin overrides with a typed reason. That turns "is this ready to go?" into something the floor screen and the TV show, not something Kelsey has to remember.

## Corporate deals and the GoHighLevel pipeline

Build the deal board inside my.betterthanaletter.com as a staff area, with about ten stages, most of them moved by events. Better Than A Letter becomes the portal's first client: its own leads sit in the same lists, and sending a piñata to a prospect uses the same send feature clients get. Do not rebuild email sequences, SMS or a shared inbox.

### The pipeline today

The Sales Pipeline holds 838 opportunities in about 20 stages. Two stage names were cut off in the screenshots.

| Group | Stage | Open |
| --- | --- | --- |
| Email sequence | Lead Captured | 1 |
| Email sequence | Initial Email | 6 |
| Email sequence | Follow up #1 | 9 |
| Email sequence | Follow up #2 | 3 |
| Email sequence | Follow up #3 | 1 |
| Email sequence | Final Email | 4 |
| Email sequence | Manual Follow up (500+) | 0 |
| Selling | In Communication | 5 |
| Selling | Needs Custom Sample | 0 |
| Order handling | Needs Invoice | 3 |
| Order handling | Need Assets | 0 |
| Order handling | Scheduled for Fulfillment | 3 |
| Order handling | Needs Review | 0 |
| Order handling | Order Fulfilled, Need Payment | 0 |
| Closed | Closed: Won | 132 ($190,726) |
| Closed | Closed: Lost | 597 ($41,036) |
| Closed | Closed: Interested | 71 |
| Closed | Quick Send Client | 3 |

### What is wrong with it

- **Six stages are email steps.** "Initial Email" to "Final Email" record which message was last sent. That is a sequence, and it belongs in one stage with the emails sent automatically.
- **Every open deal is worth $0.** The quote tool knows quantity band and style (the card title reads "15-49 Reindeer") and never writes a dollar value, so there is no forecast and no way to rank leads.
- **The win rate is 18%** (132 won, 597 lost) and no lost reason is recorded. The $41,036 in Closed: Lost marks deals that were quoted or invoiced and then died.
- **"Closed: Interested" holds 71 warm leads as closed.** They need a re-contact date, not a closed stage.
- **Order-handling stages duplicate the Fulfillment Calendar.** Randstad, Correll, Pixel Leadership and Brigham appear in both and are moved by hand in two places.
- **Every source reads "Bulk Order Submission".** Nothing shows which channel produces deals that close.
- **In code, nothing ever moves a stage.** The quote tool creates the opportunity in "Lead Captured" and stops (`quote-pinatagrams/src/lib/ghl.ts:21-33`).

### Recommended stages

| Stage | Moved by | Required before leaving |
| --- | --- | --- |
| New lead | Quote form | Company, contact, quantity, quoted value |
| Nurturing | Automatic on create; emails sent on a timer | A reply, a booked call, or the final email sent |
| Talking | A reply or call | Need-by date, ship mode (one box or individual) |
| Quote sent | Quote issued | Quote number and price version |
| Art and proof | Quote accepted | Approved front and inside art, address list |
| Awaiting payment | Proof approved; invoice created | Invoice number |
| In production | Invoice paid; order created in Paper | Paper order number |
| Shipped | Paper marks shipped | Tracking |
| Follow-up and reorder | Timer after delivery | Next contact date |
| Lost | Final email with no reply, or by hand | Lost reason |

Three steps stay manual: talking to the customer, approving the proof, and recording a lost reason.

### Where it lives

The board belongs in the portal, as a staff-only area. The hub stays inventory, cost and analytics; Paper stays fulfillment.

- **Why the portal.** It already has organizations, contacts, recipient lists and the order flow. A prospect list is a recipient list, and sending a sample to a lead is a portal send. Building the CRM there means every lead-generation feature built for the company is a feature clients can buy.
- **Lead sources.** The quote form, Meta lead ads, the portal's own lead finder and list uploads all land as contacts in the company's own organization, each tagged with its source.
- **What the hub gets.** It reads open deals with their tentative dates and quantities, for stock forecasting and for revenue reports.
- **What Paper gets.** A tentative job on its calendar from the moment a deal has a likely ship date, with readiness flags (see the calendar section).

Three conditions make this safe:

1. **Staff and client data are strictly separated.** Staff screens need their own role, and every query must be scoped to an organization. A staff board inside a multi-client app is where one missed filter shows a client another client's leads.
2. **The portal's database gets transactions first.** It has none today, and a deal that creates an invoice and an order needs them.
3. **Messaging is not rebuilt.** Timed follow-up emails can go through Resend, which the portal already uses. SMS, a shared inbox and call tracking stay in GoHighLevel until there is a reason to replace them.

| Piece | Days |
| --- | --- |
| Staff role and organization scoping check across the portal | 2 |
| Deal board with links to quote, invoice and Paper order | 4 to 6 |
| Lead intake from the quote form and Meta lead ads into the company's own lists | 2 to 3 |
| Timed follow-up emails through Resend, stopped by a reply | 2 |
| Tentative job push to Paper with readiness flags | 2 |
| One-way push of stage to GoHighLevel while it is still in use | 1 |

One answer decides how long GoHighLevel stays: whether its SMS, inbox or call features are in daily use. If only the board and the email sequence are used, the portal replaces both and the subscription can end.

## Order numbering

Use one format, `PP-NNNNN[-UUU][-Xn]`: two letters say where the order came from and the digits find it. No existing number changes.

### Problems today

The review found 31 identifier formats across the repos. The ones that cause real trouble:

- `#187142` says nothing about source, and at least eight channels share that series.
- `#187142-2` on a printed card is the unit's position in that print run, not a stable unit number (`paper-next/src/app/runs/[id]/page.tsx:57-68`). The label reference carries no unit at all.
- `B-1002` is a sample. `B` means "entered in Paper", not a channel.
- The portal shows customers a long random id as their order reference.
- Quote numbers are random, and a collision returns a server error.
- A Shopify note attribute named `corp_ref` makes the hub skip stock deduction, so no new reference may use that name.

### The format

| Part | Meaning | Example |
| --- | --- | --- |
| `PP` | Store, then channel | `CP` |
| `NNNNN` | Order sequence | `20417` |
| `-UUU` | Unit within the order, three digits | `-012` |
| `-Sn` | Shipped again (replacement) | `-S1` |
| `-Rn` | Reprinted, same shipment | `-R1` |
| `-Xnn` | Box number on a one-box order | `-X02` |

The longest form is 18 characters, capitals and digits only. It fits a 4×6 label and a carrier reference field, reads over the phone, and is safe as a duplicate-prevention key for Stripe and label purchases.

### Prefixes

| Prefix | Source | Sequence |
| --- | --- | --- |
| `PW` | Piñatagrams web checkout | Shopify's |
| `PB` | Builder | Shopify's |
| `PA` | AI ordering connector | Shopify's |
| `PG` | Gifting platforms (Reachdesk, Sendoso, Goody, Postal) | Shopify's |
| `PM` | Manual draft made by staff in Shopify | Shopify's |
| `CP` | Corporate portal | Hosted |
| `CB` | Corporate bulk entered by staff, and quote conversions | Hosted |
| `SM` | Samples | Hosted |
| `QT` | A quote, not an order | Hosted |
| `AC` | Alpaca Card campaign | Hosted |

Add a prefix only for a new store or a new way orders arrive. Clients, storefronts and products are tags.

### Two sequences

- Shopify orders keep Shopify's number. The prefix is worked out from tags and app name when the order arrives and stored beside it.
- Everything hosted shares one counter in the hub, starting at 20001.
- Digit length then tells the family: 4 digits is a legacy `B-` or `S-` number, 5 is hosted, 6 or more is Shopify. Digits alone find the order, so a misheard prefix is harmless.

The single counter means creating a hosted order in Paper depends on the hub being up. The fallback is a counter per system, which gives up "digits alone find it".

### Rollout

1. Give every Shopify unit a fixed unit number and print that. This is a correctness fix that stands alone and comes first.
2. Add a `ref` column in Paper, the portal and the quote tool. Fill history by rule: Shopify orders get their prefix from stored tags; `B-` and `S-` numbers stay valid forever.
3. Turn on the hub counter. New portal orders take `CP-`, new bulk orders `CB-`, samples `SM-`, quotes `QT-`.
4. Print the new form on cards, box sheets and label references. Customer emails for Shopify orders still say `#187142`, which `PW-187142` contains.
5. Use it as the key for Stripe calls, the Paper intake and cancel endpoints, and new label purchases.
6. Have the connector add an `agent` tag. Today its orders are tagged `builder` only.

Shopify's own order-number prefix in store settings stays untouched. It applies to every channel at once and would break every stored lookup.

## One cost book, one price rule per outlet

Cost of goods already has a single home in the hub; prices do not. The work is to delete the leftovers around the cost book and replace the scattered price settings with one rule table per outlet. Dollar figures below are seed and test values from the code, not live prices.

### Where each outlet gets its price today

| Outlet | Source of the price |
| --- | --- |
| Shopify store | The variant price in Shopify, typed by hand. Nothing compares it with the hub |
| Gifting platforms | The same Shopify variants or the platform's own catalog |
| Builder | Hub price call with a fixed query, plus the hub catalog; sent to Shopify as a price override |
| Ordering connector, single orders | A second copy of the builder's arithmetic |
| Ordering connector, bulk quotes | Hub quote engine (`quote-pricing.ts`) |
| Quote tool | Hub quote engine |
| Portal | Hub price engine (`engine.ts`), a different engine from the quote tool |

### Where they disagree

1. **The portal's guaranteed delivery costs nothing extra.** Under 500 units, "priority" prices at the same rate as standard, and from 500 to 999 it is cheaper (`admin.btal/src/lib/pricing/engine.ts:75-83`; the test fixture shows 350 cents for priority). The draft order's shipping line is titled "Guaranteed delivery by your need-by date", so Paper schedules it as FedEx 2-Day. The customer buys a 2-day guarantee at the ground price.
2. **A bulk quote and the portal can show two prices for one order.** The quote engine has a one-location floor, exact-date and sample fees, inserts, no-box and flat custom-shape pricing. The portal's engine has none of them.
3. **The checkout sum exists three times:** the builder's server route, the builder's screen, and the connector.
4. **Half the prices skip draft and publish.** Add-ons, fillings, storefront flat prices and guarantee prices change the moment they are saved, so an order cannot be stamped with one price version.
5. **The cost side has leftovers:** an old `cogs.*` mirror, an engine that reads the mirror, a 42% blended default, and hand-typed QuickBooks item costs.

### The model

- **Keep the cost book** (`cost_components`, `cost_prices`, `cost_recipe_lines`) as the only cost of goods.
- **`price_channels`:** one row per outlet (Shopify retail, builder, portal, gifting platform, a reseller).
- **`price_rules`:** channel, item, minimum quantity, and either a fixed price or a markup over cost. This one table carries both per-outlet pricing and volume tiers.
- **`price_versions`:** a frozen snapshot each time prices are published. Every quote and order stores the version it was priced on.
- **One pricing call** for every outlet, returning the lines, the version and a signed quote token the checkout can trust.
- **Shopify:** on publish, push retail prices to the mapped variants, and run a daily check for drift.

The three migration steps that matter most: fix the portal's shipping option, make the portal engine a view of the quote engine so one calculation remains, and stamp a price version on every quote and order.

### Tiers, not a subscription

Volume tiers are the pricing model. The product is made to order with a real unit cost (about $8.28 to $8.93 before postage in the seed data) that falls with batch size.

- **Cut six tiers to three or four.** The top three multipliers (2.85, 2.8, 2.75) differ by under 2% each, which no customer can feel.
- **Add an annual-volume tier per organization.** A client sending 20 a month pays the 1–24 price forever under per-order tiers. Choose the tier from the last 12 months of units instead.
- **Sell prepaid credit packs** for cash up front (pay $5,000, receive $5,500 of sends).
- **Skip a consumer membership.** People buy a piñata a few times a year; a membership adds churn, failed-payment handling and cancellations for little return.
- **One exception later:** a monthly program fee for scheduled roster sends (birthdays, anniversaries), once that flow works end to end.

## Stripe for the portal, and partial refunds

The portal should take its money through Stripe Invoices and stop creating Shopify orders for the same sale. A partial refund then becomes one action: pick units, preview the amount, confirm. Stripe behaviour described here is from memory and needs checking against current documentation; tax points need the accountant.

### The portal today

- There is no Stripe code in any repo. The only way to pay is a Shopify draft order and its invoice email.
- Paid status is discovered only when someone opens the order page (`my-betterthanaletter/src/app/(portal)/orders/[orderId]/page.tsx:101-121`). The Shopify order number is never saved.
- The portal's database driver has no transactions. That has to change before any money ledger is built.
- The Phase 3 plan (Stripe settles, then a paid Shopify order is generated) would count that revenue twice in the hub (`admin.btal/src/app/data/page.tsx:340`) and make every refund a two-system job.
- The plan documents have Shopify charging tax and Stripe invoices tax-free for the same kind of customer.

### Recommended design

| Piece | Choice |
| --- | --- |
| Customer | One Stripe Customer per client organization |
| Orders | Stripe Invoices with quantity-based lines; shipping as its own per-unit line |
| Card on file and credit top-ups | Stripe Checkout, for those two purposes only |
| Bank payments (ACH) | Production starts when the invoice is paid, unless the organization has terms |
| Prepaid credits | Stripe customer balance, mirrored in an append-only credit ledger; unspent credit is a liability |
| Sales tax | By the billing address, in nexus states only, through Stripe Tax registrations managed from the nexus tool below |
| Webhooks | Every event stored by its id before handling, so a repeat does nothing; outbound calls keyed on the order number; a daily sweep for anything missed |
| QuickBooks | One journal entry per Stripe payout, not one per invoice |
| Fulfillment | The portal sends the paid order straight to Paper, which already has `portal_order_id` and an origin of `my-hub` |
| Shopify | Keeps the storefront, builder, connector and gifting platforms |

Sending portal orders straight to Paper needs two things built: an intake endpoint on Paper, and a stock deduction in the hub for orders that never pass through Shopify.

### Sales tax and the nexus states tool

Stripe orders are taxed on the billing address, and only in states where the company has nexus. Stripe Tax already works this way: it collects only where a registration exists, and it uses the customer's billing address when the invoice carries no shipping address. The details of Stripe's API below are from memory and need checking.

**The tool** is a staff page in the portal, "States we collect tax in":

| Column | Meaning |
| --- | --- |
| State | Two-letter code |
| Collecting since | Date the registration took effect |
| Registration number | The state's permit number, for the record |
| Basis | Billing address (default) or delivery address |
| Shipping taxable | Whether the shipping line is taxed in that state |
| Status | Active, scheduled, ended |

- **Add a state:** creates a Stripe Tax registration for it and a row in the portal's own `tax_nexus_states` table. Takes effect from the chosen date.
- **Remove a state:** ends the registration from a date. It never deletes history; past invoices keep the tax they charged.
- **Check an address:** type a billing address and an amount and see the tax Stripe would charge, with the state, county, city and district breakdown. This is the same calculation the invoice uses, so the preview and the charge cannot disagree.
- **Every change is logged** with who made it.

**At invoice time**

1. The portal reads the organization's billing address. An order cannot be invoiced without one.
2. If the organization is marked tax-exempt, with a certificate on file, no tax is charged.
3. If the billing state is not in the active list, the invoice carries no tax.
4. Otherwise Stripe calculates tax on the product and, where the state taxes it, the shipping line.
5. The invoice stores the state, rate and amount, so refunds reverse the right share.

**The same list drives Shopify.** Shopify's registrations must match the tool's list. The tool shows a warning when they differ; a nightly check compares the two.

Rates are not kept in a table of the company's own. State rates are only part of the tax: counties, cities and districts add their own, and they change. Stripe's calculation covers them.

### Partial refunds

The design rests on one row per physical piñata. Each unit has the number Paper prints (`CP-20417-012`), a status (active, cancelled, refunded, reship owed, reshipped) and a fulfillment state reported by Paper.

Worked example: order `CP-20417`, 100 units at $23.60, shipping $3.50 a unit, paid by ACH. Two arrive crushed.

1. Staff open the order, tick units 012 and 047, and choose the reason "damaged".
2. The portal asks Paper for those units' state and asks Stripe for a preview. It shows product $47.20, shipping $7.00, the tax Stripe will reverse, and the total.
3. Staff choose cash back or portal credit, and whether to send replacements.
4. On confirm, the portal claims the units in its own database first, so the same unit cannot be refunded twice. Then it issues a Stripe credit note against those invoice lines by quantity.
5. Stripe reverses the matching share of tax and refunds the payment or adds to the balance.
6. Paper is told to cancel units not yet shipped, or to create a replacement job (`-S1`) for units being re-sent.
7. Every step is written to an order event log with who did it.

### Rules

| Question | Rule |
| --- | --- |
| Product amount | Unit price times units. Exact, because invoice lines are quantity-based |
| Shipping | Refund it if the unit never shipped or the fault is ours. Keep it if the customer changed their mind after shipping |
| One-box orders | Refund the per-unit shipping that was charged. Do not recompute the box |
| Tax | Never computed locally. The credit note makes Stripe reverse the right share |
| Volume tier after a refund | Our fault: no repricing. Customer cancels before production: reprice the remaining quantity and refund the difference |
| Minimum order | A customer cancellation cannot take an order below its minimum (15 for custom art). Cancel the whole order or nothing |
| Cash or credit | Default to the original payment method; offer credit as the instant option. Never return more cash than was paid in cash |
| ACH | No refund until the payment settles. Offer credit now or cash later |
| Unpaid invoice on terms | The credit note reduces the amount due |
| Stripe's fee | Not returned on a refund. Book it as a cost |
| Large refunds | Above a set limit, the owner approves |

### Build order

1. Transactions in the portal's database driver; order reference; order lines; per-unit rows.
2. Stripe test mode: a Customer per organization, an invoice with quantity lines, the webhook table, and paid status from `invoice.paid`.
3. Tax decision with the accountant.
4. Saved payment methods, ACH, terms per organization.
5. Paper intake and unit-cancel endpoints; hub stock deduction for hosted orders.
6. Credit notes and the refund screen.
7. Prepaid credits.
8. Retire the Shopify invoice route for the portal.

## Several addresses in one cart, and order emails

### Several addresses in one cart

A multi-address cart works on Shopify if the checkout is a draft order the builder creates, shipping is one line the builder computes, and tax follows the buyer's billing address. Shopify's checkout takes one shipping address per order; that behaviour is from memory and needs checking against its current documentation.

**Shipping**

- The cart goes through the builder's draft-order checkout, never the theme cart. The builder already sets prices and a custom shipping line on draft orders.
- Each piñata line carries its recipient's name, address, requested date and service as line attributes, validated before checkout.
- The draft order has one shipping line: the sum of each recipient's rate. A FedEx recipient and a USPS recipient in one cart are each charged their own rate.
- Paper reads the service and address from the line, not from the order. This is the same per-line carrier gap that must be closed for the old-Paper handover, so one fix serves both.
- After the split to one fulfillment order per piñata, Paper sets each line's address on its ShipStation shipment before the label is bought.

**Sales tax**

- The order-level shipping address on a multi-address draft is the buyer's billing address. Shopify then calculates tax at that address, once, for the whole order.
- Shopify collects only in states where the store is registered, so the nexus list is enforced by Shopify's tax settings.
- This matches the rule chosen for Stripe orders: tax by billing address, nexus states only. One rule, both payment routes.

**Emails**

- Shopify sends one shipping email per fulfillment to the buyer. A five-recipient order sends five. Turn those off for orders tagged multi-address and send one summary with every tracking link from Paper's shipped event.

**What this rule gets wrong**

Most states tax shipped goods by the delivery address, not the billing address. With billing-address tax, a recipient in a nexus state whose buyer is elsewhere goes untaxed, and a recipient elsewhere whose buyer is in a nexus state is taxed when it is not owed. The accountant should approve the rule. The nexus tool below carries a per-state switch so a state can be moved to delivery-address tax without code changes.

### Emails for portal orders

Portal orders that move to Stripe and go straight to Paper never touch Shopify, so nobody emails the customer unless the portal does. ShipStation's emails are the wrong tool: they go per shipment, carry ShipStation's layout, and a corporate buyer with 100 recipients wants one summary, not 100 messages.

The portal should send its own through Resend, which it already uses, triggered by events:

| Event | From | Email to the buyer |
| --- | --- | --- |
| Invoice issued | Stripe | Stripe's own invoice email, with the order number |
| Payment received | Stripe | Receipt and what happens next |
| Proof ready | Portal | Link to approve art |
| Order locked and scheduled | Paper | Ship date and count |
| Shipped | Paper | One summary with a tracking link per recipient, or a link to a tracking page |
| Delivered, or a delivery problem | Carrier tracking through ShipStation | Exceptions only, plus a final "all delivered" |

Recipients get no email by default; the gift is a surprise. A per-order option can send a "something is on its way" note for clients who want it.

## The ordering connector

The AI ordering connector appears to be live in production from an unmerged branch that copies the builder's checkout as it stood on October 2. Ordering on it should stay off until it runs the same code as the builder.

### What it is

- The source is the branch `feat/ordering-mcp` of `builder-pinatagrams`, last commit November 24. The nearest point on the main branch is October 2; main is about 40 commits ahead.
- Its README says a separate Vercel project, `pinatagrams-mcp`, serves that branch as production at mcp.pinatagrams.com. The connector text loaded in this review matches the branch's latest commit word for word.
- It has ten tools: open the designer, read the catalog and designs, check delivery dates, price an order, create, update, cancel and check a checkout, and quote a bulk order.
- Creating a checkout calls the builder's own checkout handler in-process, producing a Shopify draft order and a payment link.

### Problems

| Severity | Problem |
| --- | --- |
| High | No sign-in, key or session. Any script can call every tool. The only gate on creating draft orders is the setting `MCP_ORDERING_ENABLED` |
| High, if the hub's default profile uses a flat price | The branch has no flat-price handling. Chat charges price-book plus FedEx ($44.99 in test data) while the builder charges the flat price |
| High | Chonky and Checkered are listed, priced and previewed, but cannot be bought. Confirming fails with "try again in a minute" indefinitely |
| Medium to high | `CHONKY01`, the "no front graphic" placeholder, can be ordered on a regular piñata |
| Medium, if a guarantee fee is set | The guaranteed date is given free and promised in every tool description |
| Medium | The duplicate check lives in memory per server instance, so overlapping retries create two drafts |
| Medium | Read tools and previews have no rate limit and send uncached requests to the hub on every call |
| Medium to low | No nine-line cap on card messages, so an over-long message reaches Paper |
| Low | `get_checkout_status` answers for any draft in the store; a public image-generator test route is left on the production host |

Draft-order spam is possible at about six per minute per address per server instance with no global limit. Clean-up depends on the storefront's expiry job, which runs in dry-run mode by default.

### What to keep

The tool list, the validation style, the preview-then-confirm rule, the draft ownership check (a per-draft secret compared safely, paid drafts refused) and the contract file describing what Paper expects are all sound.

### What it takes to become the shared order layer

1. Pull validate, price and build-draft out of the builder's 1,400-line checkout route into plain functions. The route, the connector, the portal and Paper intake all call them. Delete the duplicate arithmetic.
2. Move those functions and the contract off a branch, into the hub or a shared package.
3. Add caller identity (sign-in or service tokens) and a database-backed duplicate check, rate limit and order record.
4. Extend the order shape to many recipients and bulk on one pricing engine. `quote_bulk` today returns a number and a portal link.
5. Add custom art: attach, render on the server, proof.
6. Enforce the Paper contract at run time and version it. The file is test-only, frozen on October 15, and already rejects what the builder now sends.

### Two checks that set the urgency

- [ ] Is `MCP_ORDERING_ENABLED` on in the `pinatagrams-mcp` Vercel project?
- [ ] Does the hub's default pricing profile use a flat price or a guarantee fee?

## Alpaca Card

The Next.js rewrite cannot replace live Alpaca Card and cannot open a single printed card. Folding Alpaca into the portal is a 7 to 9 week job for one developer, with a 3-week minimum that lets the old system be switched off.

### What live Alpaca is

- Two products in one deployment. Business campaigns: a logo, one video or a "Logo Jump" game, a recipient list, then one PostcardMania order per recipient. Older consumer cards: scan to record a video, scan to play it.
- The QR opens a hosted page with the video and one call-to-action button, or the game and a leaderboard. The card's owner is emailed on scan and on click.
- Built on Python (FastAPI), MongoDB, Auth0, Mux video, Amazon S3 and Gmail, hosted on Render, with a Svelte front end. No billing, no sign-up, no admin screens.
- Every printed QR is a full web address ending in the card's 24-character database id. Four address shapes are in circulation, and the only host named in the code is `www.alpacacard.com`.

### The sample print file

The uploaded PDF is a two-page preview at 7.0 × 10.25 inches with a fold line at 5.125 inches. Page 1 has the customer logo on the top half rotated 180° and the Alpaca logo at the bottom with a small QR inside it. Page 2 has a 2.44-inch QR in the lower half captioned "(Scan for video message)". The inside QR in this sample points at the home page, a placeholder.

### Bugs in live

| Severity | Problem | Where |
| --- | --- | --- |
| High | The preview card is stored among real cards, so submitting a campaign creates a paid print order addressed to "Preview Card, Test Address, City TX 12345" | `campaigns_router.py:696-712` |
| High | Older consumer cards have no sign-in on upload, replace or delete video, and "Change Video" shows to every viewer | `legacy/routes.py:80-227` |
| High | Card ids are sequential and guessable; public endpoints let anyone flood owners with emails or post any game score | card and game routes |
| High | Submitting to print blocks the whole server and cannot resume; a restart leaves the campaign stuck | campaign submit |
| High | Rollback clears print order ids even when the cancel failed, and the campaign can never be resubmitted | campaign rollback |
| Unknown | The old-card migration script does not keep ids and writes to a test database name. If it ran as written, older consumer cards stopped working | `migrate_old_cards_to_new.py:52-66` |
| Medium | The code falls back silently to PostcardMania test keys | settings |

### Live against the rewrite

| Capability | Live | Rewrite |
| --- | --- | --- |
| Opens existing printed cards | Yes | No route and no column for the old ids |
| Video, game, call-to-action page, owner emails | Yes | None |
| Consumer record-and-play cards | Yes | None |
| Card editor | Basic | Better |
| Scan protection | Weak | Better |
| Orders from Shopify | No | Yes |
| Print layout | Customer panel rotated on top; known to print correctly | Front rotated on the bottom; unproven |
| Safe resubmit and rollback | Wrong | Wrong |
| Billing | None | None |

### The port

- Nothing carries over as code.
- Import every card as a row in a general QR-links table keyed by its original id, and serve all four address shapes on the printed host forever. Do not re-encode printed cards to short codes.
- Keep the Mux account and its playback ids. Match users by email and drop Auth0. Summarize the per-second viewing events on import.
- The QR-links table is the start of the general QR platform, so this work is not wasted.

| Slice | Weeks |
| --- | --- |
| Address resolver, experience pages, data import, domain cutover | 3 |
| Campaign builder, print submission with safe resubmit, billing, to full parity | 4 to 6 more |

## Strategy: too many things started, too few finished

The company's problem is not a shortage of ideas or code. It is that new systems get built before the previous one is switched on. The fix is a stop list and a strict order of work.

### The evidence

| Built | State |
| --- | --- |
| Paper Next | Prints the dailies. Its Shopify jobs have never run on the real store, and its webhooks have been refused since November 3 |
| Label buying in Paper | Built, never used for one real Shopify label |
| AI ordering connector | Live from a stale branch with no sign-in |
| Alpaca Card rewrite | Cannot open one printed card |
| Client portal | One working order flow and no payment system of its own |
| Quote tool to CRM | Creates a deal and never moves it |
| QR platform | A scope document |

Around that sit 19 GitHub repositories and 30 GitLab projects, including four generations of Paper, two earlier QR attempts, an earlier Stripe project, an earlier HubSpot project, and unrelated ventures (roofing, parking, real estate). Each new start made sense on its day. Together they mean one person holds ten codebases in their head, and the warehouse still runs on a calendar with PDFs attached.

### The order of work

1. **Finish the Paper handover.** Webhooks, the three split bugs, then the shutdown runbook. Until this is done there are two fulfillment systems.
2. **Move label buying into Paper**, by the staged rollout.
3. **Replace the Fulfillment Calendar** with jobs, the floor view and print checks. This is where the December 1 mistake happened.
4. **Fix the two live pricing faults:** the portal's free guaranteed delivery, and the connector's stale checkout.
5. **Stripe in the portal**, then orders straight to Paper.
6. **The deal board in the portal**, with tentative jobs on Paper's calendar.
7. Only then: Alpaca's port, which starts the QR platform.

### The stop list

Nothing below starts until items 1 to 3 are live:

- New product formats, including tubes.
- The general QR platform beyond the card resolver.
- Subscriptions or memberships.
- A full CRM with messaging.
- An AI chat that builds orders in the portal. It needs the shared order functions first, and those do not exist.
- Any new repository.

### Product lines and SKUs

Shopify SKUs follow the pattern design, body, and sometimes filling: `CHRISTMAS11-REINDEER`, `HBD66-GOOGLY`, `SPORTS20-ORANGE + BASKETBALL`, `REALSY05-TROPICAL + DATES`. Every new design multiplies by every body and every filling.

The builder already uses the better model: `CUSTOM-GOOGLY` with the design as an attribute on the line. The body is the stock item; the design is a print file; the filling is an option.

- **Move the storefront to that model over time.** One product per body style, designs as data. Stock, cost and reorder points then follow bodies, which is how the hub already counts.
- **Hold fillings to three or four.** Each added filling is stock to buy, store, count and explain to the warehouse.
- **Retire body styles by sales.** The hub can rank styles by units and margin over the last 12 months; the bottom ones cost more in stock and photography than they earn. This ranking was not run for this review.
- **Treat the design library as the asset.** It is reusable across any product the printers can make, and it costs nothing to store.

### The printers

The two Afinia L801 Plus units are Memjet dye-ink label printers. The figures below come from reseller listings and manual excerpts; the manufacturer's pages could not be opened for this review.

| Fact | Value |
| --- | --- |
| Print width | 2 to 8.5 inches |
| Label length | 2 inches up to 40 or 48 inches (sources disagree) |
| Media thickness | About 5 to 10 thousandths of an inch including liner |
| Resolution and speed | 1600 dpi; 6 to 12 inches per second |
| Ink | Dye, five 250 ml cartridges at about $250 to $300 each |
| Ink per label | About 4 cents for a heavy 8×3.9; under 1 cent for a text shipping label |
| Printhead | About $693; one reseller lists it as discontinued |
| Job submission | Windows driver only. No programming interface or watched folder was found |

What follows from that:

- **Buy a spare printhead now** and confirm supply. Two printers with a possibly discontinued head is the company's largest single hardware risk.
- **Move shipping labels to a thermal 4×6 printer.** Printing narrow labels on a wide inkjet head wears the nozzles unevenly, per Memjet's own guidance, and can cause banding on the 8-inch graphics. Dye ink on matte paper can also smear when wet, which puts barcodes at risk. A direct-thermal label printer costs a few hundred dollars, uses no ink, and would also print the order-detail slips.
- **Automatic printing needs a Windows computer at the warehouse** that watches for print files. Paper cannot send a job to these printers directly. Until then, "print" means a person downloads a PDF, which is why the job code and count on every file matter.
- **Unique QR codes per label are practical:** a multi-page PDF, one page per label.
- **Dye ink fades in sunlight and is not for outdoor use.** Stickers and indoor labels are fine; anything handled wet or oily needs coated stock or lamination.

### Tubes

A printed wrap on a cardboard tube is physically within the printers' range. A tube 2.5 inches across has a circumference of 7.85 inches, so the stocked 8×3.9 gloss label wraps it once with a small overlap. The existing design library would need little rework for that size.

That is an argument for a cheap test, not a launch. A new vehicle means new packaging stock, a new shipping profile, new assembly steps at the warehouse, new photography and new pricing. If tested, test one tube size on the existing label, sold as one product, after the stop list clears.

### Alpaca Card's front

Keep the fixed, curious "Alpaca Card" front with the sender's logo, and do not build a front-design editor now.

- The card's job is to get opened and scanned. A consistent, odd front does that and builds one recognizable brand across every sender.
- A custom front turns Alpaca into a greeting-card printer competing on design and price with everyone else.
- The live system already records scans. Compare scan rates across campaigns before spending on an editor.
- A custom front can be sold later as a paid upgrade, once there is evidence senders will pay for it.

### What goes behind a QR code

One thing: a page with a video and one button. The live Alpaca code already does this and emails the sender on scan and on click. Games, galleries, coupons, surveys and gift redemption can wait until one experience sells.

The cheapest new revenue in the whole system is a video message on a piñatagram: a QR printed on the inside graphic the printers already produce, opening the same video page. It needs no new product, no new media and no new vendor, and it is the first real use of the QR links table.

### Simplicity

The products are simple and good: a piñata with a card, a card with a video. The business gets complicated when each sales channel, body style, filling and idea gets its own code, its own price logic and its own repository. The architecture answer is the same as the product answer: fewer things, each finished.

## Open questions

### Answered on December 8

- Multi-piñata orders are 5 to 10% of dailies and will rise with multi-address carts.
- A USPS SCAN form is used daily.
- ShipStation's customer emails are off; Shopify sends the only shipping email.
- The deal board should live in the portal, not the hub, and Paper needs tentative jobs with readiness flags.

### Still open

**Old Paper handover**

- [ ] Which Render services exist for the monorepo, including preview and staging?
- [ ] Are there open hand-entered collections in old Paper's Redis that need re-entering?
- [ ] Is `SHIPSTATION_V2_API_KEY` set on the old backend? It decides whether the per-line carrier switch is live today.
- [ ] Do customers ever buy a FedEx piñata and a USPS piñata in one cart?
- [ ] Is anything still hosted from the `paperv2` project?

**Labels**

- [ ] Which FedEx account should Paper use: `fedex` or `fedex_walleted`?
- [ ] Who can set the label kill switch in Vercel at short notice?

**Floor**

- [ ] Do VMA reps have Google accounts, and do they share phones or have one each?
- [ ] Is the 8×4 card scaled or clipped on the 8×3.9 roll today?
- [ ] Who may override a count mismatch on a job?
- [ ] Is there a Windows computer at the warehouse connected to both printers?

**Deals**

- [ ] Are GoHighLevel's SMS, inbox or call features in daily use?
- [ ] What are the two stages cut off in the screenshots (after Needs Custom Sample, and after Scheduled for Fulfillment)?

**Money**

- [ ] Is `MCP_ORDERING_ENABLED` on in the `pinatagrams-mcp` Vercel project?
- [ ] Does the hub's default pricing profile use a flat price or a guarantee fee?
- [ ] Has any portal order been sold with guaranteed delivery at the standard price?
- [ ] For orders shipping to recipients in several states, what does the accountant want on sales tax?

**Alpaca Card**

- [ ] Which web addresses are printed on cards in circulation, and who controls that domain?
- [ ] Has a "Preview Card" ever been mailed? PostcardMania's order history will show it.
- [ ] Do the oldest consumer cards still play when scanned?
- [ ] Is production PostcardMania on live keys?
