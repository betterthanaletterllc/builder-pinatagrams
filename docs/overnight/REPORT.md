# Overnight report — builder.pinatagrams.com

Branch: `claude/affectionate-volta-0ef7yg`. Nothing was merged, deployed, or changed in any
live system (Shopify, Stripe, Paper, the hub, Resend, the database). No pull request.

## 1. The short version

**What was built:** a cart for sending piñatas to **several people in one order**. Each
piñata has its own recipient, delivery date, carrier and message. The buyer sees the price,
any discount, and the sales tax **per recipient** and in total, pays **once** on Stripe's
payment page, and gets one confirmation page and one receipt. After payment the cart goes
**straight to Paper Next** as one order with one unit per piñata. Staff get a page to see
stuck orders, retry them, and refund one recipient's piñata.

**The switch:** the environment variable **`MULTI_ADDRESS_CHECKOUT`**. It is OFF unless it is
set to `on` (or `true` / `1`). Even when it is `on`, the feature stays hidden until every
required setting in section 6 is present; the staff page lists what is missing.

**With the switch off, the builder does what it does today.** An order for one recipient
always goes through Shopify checkout exactly as now, switch on or off. If a buyer on the new
group page ends up with only one piñata, the page sends it to the regular checkout; the group
checkout refuses a one-piñata cart.

**Round 2 (2026-12-09), section 14:** a marketing opt-in on the group checkout, the buyer's
email asked before the Shopify checkout too, server-side purchase conversions (Meta,
Google Ads) for group orders, and refunds started from Paper. All off until switched on;
set-up in 13.7.

**Phase 3 (2026-12-09), section 15:** a share of single-piñata carts can pay on Stripe
instead of Shopify (`SINGLE_STRIPE_SHARE`, sticky per visitor, a kill switch on the staff
page, a comparison of the two paths there); Stripe's page can save the card for changes the
buyer asks for (`SAVE_CARD_FOR_CHANGES`); and Paper can ask the builder to charge that card
(`PAPER_CHARGES`). All off. Section 13 was rehearsed end to end against stand-ins in this
container (15.5); the steps for phase 3 are in 15.4.

**To turn it on: section 13, the turn-on runbook**, one action per step, with the owner
decisions still needed at its top.

**Before anything else: the live tests in section 10.** Nothing in this work has run against
a real Stripe or a real Paper Next. Stripe, Paper, the hub and the mailer were replaced by
stand-ins in the tests. Do not switch this on for shoppers until every step of section 10 has
passed.

**Discount codes work on group orders once two settings hold the same secret**: the hub's
`HUB_DISCOUNT_TOKEN` and this builder's `HUB_DISCOUNT_TOKEN`. The hub then states every
restriction a code carries (hub commit `064866b`). The rule is to fail closed: without that
token the hub states none, and every code is refused on group orders (3.4).

## 2. The brief changed during the night

The task I was started with said: after payment, create **one Shopify order per recipient**.
Part-way through, `docs/overnight/HANDOFF.md` on this branch was updated (commit `61d0e3b`)
with a different decision, and that file is the one my instructions say overrides everything
else. The new decision:

- A cart with several addresses is paid through Stripe, **Shopify discount codes are still
  honoured**, and after payment the cart goes **straight to Paper Next** as a new channel
  called `builder-multi`. **No Shopify order is created.**
- One cart is one order with N recipients; each piñata gets its own label through Paper.
- **The builder sends the buyer's emails itself** (receipt, one "shipped" email per
  recipient, refund notice), because Shopify never sees these orders.

What I did about it:

1. I had already built and tested the Shopify-order version. I rebuilt the after-payment
   step around Paper and made Paper the only route the app can take.
2. The Shopify-order code is still in the repository as an **unused second implementation**
   (the handoff allowed that). It is clearly marked "NOT WIRED IN" in
   `src/lib/multi/deliver.ts`, no setting can select it, and its tests are kept in three
   files whose names start with `shopify-`. If you never want it, it can be deleted without
   touching anything else: `src/lib/multi/shopify-orders.ts`, the second half of
   `deliver.ts`, `frozenOrder` in `checkout.ts`, the Shopify branch in `refund.ts`, and
   those three test files.
3. My branch could not be pushed after the handoff file changed (the remote had a commit I
   lacked). I merged it (`git merge`, no force-push, no rebase). That is the merge commit
   `7f76eb0` in the history.

**And then Paper's real contract arrived.** Late in the run the Paper side finished its half
and put its contract in this repository: `docs/overnight/intake-orders.md`. Until then I had
only a one-paragraph sketch to build against. The real document differed in ways that would
have made Paper refuse paid orders (a phone number is required on every FedEx label; SKUs
may not contain spaces; address lines are limited to 100 characters; design files are
checked as Paper takes the order; a label bought early is "labelled", not "shipped"). I
brought the builder in line with it. Section 8.2 lists what changed.

**Then two more changes arrived (2026-12-08).** The owner decided three things, passed on
by the coordinating session:

1. A FedEx piñata to a PO box or military address switches to USPS Priority instead of
   being refused, and the buyer is told why (3.10).
2. Nobody is asked for a phone; FedEx labels carry the company number Paper holds (3.1).
   (An earlier version that evening asked the buyer only when Paper had no number of its
   own; the owner then said never to ask.)
3. Paper's list of bodies and the hub's must agree; a disagreement is refused before
   payment and staff are told (3.11).
4. The switch to Priority must really reach the buyer: a pop-up they must answer (3.10).

Paper's updated contract also landed on this branch (commit `3856f5d`, merged in
`384626a`). It adds a catalog, a dry run and the store's SKU spelling, and the builder now
uses all three (3.11). Everything below describes the code as it is now.

## 3. What was built, feature by feature

For each feature: what the app does **today**, what it does **after merge with the switch
off**, and what it does **with the switch on**.

### 3.1 A cart with recipients

**Today.** One order goes to one address. Step 4 of the design journey ("Where is it
going?") has a small link, "Sending to several people?", that goes to the corporate order
page.

**After merge, switch off.** The same. The link still goes to the corporate page. The new
page `/send` answers "not found" (a real 404, the same response as any unknown address).

**Switch on.**

- That link becomes a button that moves what the shopper has designed into a new page,
  **`/send`** ("Send to several people").
- On `/send` every piñata is its own card with its own **recipient, address, carrier
  (FedEx or USPS where the store offers USPS), arrival date, message, filling and
  add-ons**. Each can be edited or removed.
- **"Send this design to someone else"** copies a piñata to a new recipient.
- **Paste or upload a list of addresses** (pasted from a spreadsheet, typed one address
  per line, or a CSV / text file up to 200 KB): the page shows what it read, row by row,
  with anything it could not read marked, before adding them. Each row becomes a copy of
  the chosen design, and a card that began with the first person's name begins with each
  new person's first name instead. The buyer is asked to check each message.
- Addresses are checked the same way as today (the same address form and look-up, the same
  rules on the server: 5-digit ZIP, a real state). A pasted list goes through the same
  server rules. **One difference, the owner's decision: a FedEx piñata to a PO box or a
  military address is not refused here.** It goes by USPS Priority instead (3.10).
- The price of each piñata comes from **the same price source** as the one-recipient
  checkout: the two share one file of rules (`src/lib/order-core.ts`), so they cannot drift.
- **Nobody is asked for a phone number** (the owner's decision). FedEx will not make a
  label without one, so the label carries the company number Paper holds (Paper's Settings →
  Buying labels → "Phone on a FedEx label when the recipient has none"). **FedEx is offered
  only while Paper's catalog says that number is set.** If the catalog says a FedEx piñata
  needs the recipient's phone (the number is not set), or the catalog can't be read at all,
  FedEx is refused before payment beside each FedEx piñata ("FedEx delivery isn't available
  just now — choose USPS for this piñata, or try again later."). The staff alert address
  gets one email a day saying which of the two it is. A phone a saved address already
  carries still goes on its label.
- A few things the workshop could not put a label on are stopped on this page with a plain
  sentence: an address line over 100 characters, and a Chonky piñata by USPS (the builder
  does not sell Chonky today, so that one cannot happen yet).
- Limit: **20 piñatas** per order. Larger orders are pointed to the corporate page.
- One piñata per recipient card. Two piñatas for the same person are two cards.

### 3.2 Sales tax per recipient

**Today.** Shopify works out tax at its checkout for the one delivery address.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).**

- Tax is worked out **for each piñata on its own delivery address** by **Stripe Tax**.
- Tax is collected **only in states where the business is registered in Stripe Tax**. The
  list of registrations in the Stripe dashboard *is* the nexus list. Nothing about states is
  written in the code. A recipient in a state with no registration is charged no tax.
- The buyer sees the tax **per recipient** and the **total tax** before paying.
- If Stripe cannot work out tax, **no payment is taken** ("We couldn't work out sales tax
  just now — nothing was charged"). The cart never charges without knowing the tax.

**Why it is built this way.** Stripe's payment page can only work out tax for **one**
address per payment. So the builder asks Stripe Tax separately for each piñata (one
"tax calculation" each), adds the results, and shows the sum on Stripe's payment page as
one line called "Sales tax". After payment it records one "tax transaction" per piñata in
Stripe Tax, so Stripe's tax reports hold every sale with its real destination. When a
piñata is refunded, its tax record is reversed.

**What the accountant should know.**

1. **Two tax ledgers.** One-recipient orders are taxed and reported by **Shopify**.
   Several-recipient orders are taxed and reported by **Stripe Tax**. A filing needs both.
   Shopify's tax reports will not contain these orders.
2. **Registrations must be entered in Stripe** (Dashboard → Tax → Registrations) for every
   state where tax should be collected, and they should match Shopify's. A state that is
   registered in Shopify but not in Stripe will be charged **no tax** on group orders.
3. **The ship-from ("origin") address** must be set in Stripe Tax settings. Some states tax
   by origin.
4. **The product tax code is a decision, not a fact.** The code sends Stripe's
   "general tangible goods" code (`txcd_99999999`) for the piñata and its add-ons, and
   Stripe's shipping code (`txcd_92010001`) for delivery. Whether a candy-filled piñata
   should be taxed as general goods, candy or food differs by state. Two settings change the
   codes without a code change: `MULTI_TAX_CODE_PRODUCT` and `MULTI_TAX_CODE_SHIPPING`.
5. **Whether delivery is taxed** is decided by Stripe, state by state, from the shipping
   code.
6. **Tax is worked out after the discount**, on what the buyer actually pays for each line.
7. **No tax-exempt buyers** on this path. There is nowhere to enter an exemption.
8. **Stripe charges for Stripe Tax use.** To keep the number of calls down, the cart page
   reuses a tax answer for the same address and amount for 24 hours. The amount actually
   charged is always worked out fresh at the moment of payment; if it differs from what the
   page showed, the buyer is shown the new total and nothing is charged until they agree.
9. **A refund made on the staff page reverses the whole tax record of that piñata.** A
   refund made directly in the Stripe dashboard does not (and the cart is flagged; see 3.7).

### 3.3 One payment

**Today.** The buyer pays on Shopify's checkout.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).** The buyer presses "Pay $X" and goes to
**Stripe Checkout**, Stripe's own hosted payment page. I chose it over a card form inside the
site because it is the option with the least card handling of our own: no card number ever
touches the builder.

- **One payment** for the whole cart. The payment page lists one line per piñata
  ("Piñata for Sam R. — Austin, TX") and one "Sales tax" line.
- **Pressing Pay twice, two tabs, or a retry after a timeout** makes one cart and one
  payment page, not two. The browser sends the same key each time and the database allows
  that key once. A repeat only ever gets the same page back for the same total.
- **The total the buyer saw is the total charged.** The page sends the total it is showing;
  the server prices everything again from scratch, and if its total differs by a cent it
  refuses and shows the new total.
- **A changed cart gets a new payment page, and the old page is closed first**, so the buyer
  cannot pay both. If the old page turns out to be paid already, no second page is opened.
- The payment page stays open for **60 minutes**.
- **Stripe tells the builder about the payment** by a signed message (a webhook). The
  signature is checked; an unsigned or altered message is refused. The amount and the "paid"
  status are then read from Stripe directly, never from the message.
- **If that message never arrives**, the buyer's own confirmation page notices the payment,
  and so does a once-a-day sweep.
- **If the amount Stripe took does not equal the cart's total**, the cart is marked paid,
  flagged for a person, and **nothing is sent to Paper** until staff have looked. The same
  happens if Stripe reports a slow payment method (such as a bank debit) clearing more than
  6 hours after checkout: the dates chosen may no longer be possible. A card payment that
  is merely *recorded* late (Stripe's message failed and the daily sweep found it) goes
  straight through.
- **An unpaid cart is never deleted while it could still be paid.** It is deleted a week
  later only if Stripe has said its payment page expired.
- **Nothing is created anywhere before payment succeeds.** No order at Paper, no email.

### 3.4 Discount codes

**Today.** The buyer types a Shopify discount code; the journey previews what it is worth
(asking the hub), and Shopify applies the real code at its checkout.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).** These carts never reach Shopify, so Shopify
cannot apply the code. Instead:

- The `/send` page has a discount-code box. The builder asks **the hub** what the code is
  worth (the same question the journey's preview asks today), and asks **again at the moment
  of payment**. The code is never copied into Stripe; Stripe is simply charged the lower
  total.
- The discount is applied **in whole cents, before tax**, and shown **per recipient** and in
  total: on the cart page, on Stripe's page (in each line's description), on the
  confirmation page, in the receipt, and to staff.
- A percentage or fixed amount comes off the piñatas (never off delivery or tax). It is
  rounded once for the whole cart, then split between the piñatas in proportion to their
  prices so the parts add up exactly.
- A free-delivery code makes **every** piñata's delivery free. If the code only covers
  "delivery under $X", each piñata's own delivery is compared with X.
- At most **one money-off code and one delivery code** per cart, as on Shopify.
- A code cannot make a piñata completely free here. If it would, the buyer is asked to
  remove it.
- If the hub cannot be reached, the code gives **no discount** and the page says so. It never
  guesses.
- The builder keeps **its own record of every use**: code, cart, buyer email, amount, time
  (table `builder_multi_redemptions`). An open payment page holds a use; paying makes it
  final; a payment page that closes unpaid gives it back.

**Codes fail closed on group orders.** A Shopify code can carry restrictions: a usage limit,
once per customer, start and end dates, only certain customers, only certain products. At
Shopify's checkout Shopify enforces them. On a group order nothing would, unless the hub says
what they are. So the builder honours a code on a group order **only if the hub's answer
states every restriction** (with "none" where there is none), and refuses it otherwise with:
"This code can't be used on a group order — use it when sending to one person."

**The hub now states all of these (hub commit `064866b`)**, but only to a server that sends
`Authorization: Bearer <HUB_DISCOUNT_TOKEN>`. The builder sends that header on every
discount look-up from its server (the cart page never calls the hub itself). Without the
token, or when the hub can't read Shopify, the fields are missing and every code is refused
on group orders. The single-recipient checkout is unaffected.

`customerEligibility` or `appliesTo` of `"restricted"` is refused with the same plain
sentence as every other refusal: "This code can't be used on a group order — use it when
sending to one person." A once-per-customer code for which the hub answers
`customerHasUsed: null` (it can't tell) is refused at Pay the same way. That includes codes
older than 59 days unless the hub's Shopify app has `read_all_orders`.

**What the hub returns.** `GET /api/public/discount?code=…` (and, at the moment of payment,
`&email=<the buyer's email>`) adds these fields to the `discount` object it already
returns:

| Field | Value | What the builder does with it |
|---|---|---|
| `usageLimit` | whole number, or `null` for no limit | With `timesUsed`, refuses the code once used up |
| `timesUsed` | whole number: uses so far **at Shopify** | Required whenever `usageLimit` is a number. Added to the builder's own count (paid group orders plus payment pages open now). |
| `oncePerCustomer` | `true` / `false` | When `true`, needs `customerHasUsed` |
| `customerHasUsed` | `true` / `false` / `null`: has the email in `&email=` used it at Shopify? (`null` = can't tell) | Refused if `true` or `null`, or if this buyer already used or holds it on a group order |
| `startsAt`, `endsAt` | ISO time, or `null` | Refused before the start and after the end |
| `customerEligibility` | `"all"` or `"restricted"` | `"restricted"` (a customer segment, specific customers), or anything else, is refused |
| `appliesTo` | `"all"` or `"restricted"` | `"restricted"` (products, collections), or anything else, is refused |

Anything else in the answer whose name looks like a restriction (combining, prerequisite,
quantity, …) also makes the builder refuse the code. With those fields in place:

| Restriction on the Shopify code | On a group order |
|---|---|
| The code exists and is switched on | Enforced (the hub decides) |
| Percentage or fixed amount; minimum purchase; free delivery under $X | Enforced (the minimum is measured on the whole cart's piñatas; the delivery limit per piñata) |
| One money-off code plus one delivery code | Enforced |
| Start and end dates | Enforced from the hub's dates |
| Total number of uses | Enforced: Shopify's count plus the builder's own, checked and held in one locked step so two buyers can't take the last use |
| Once per customer | Enforced **by email**: the hub says whether this email used it at Shopify; the builder adds this email's group orders, including payment pages still open |
| Only certain customers, or certain products or collections | Refused on group orders |
| "Combines with" rules | Not enforced beyond one code of each kind |
| Shopify automatic discounts (no code typed) | Not applied at all |
| Shopify's own use counter | Does not move: Shopify never hears about these uses. (The hub would need to add group uses to `timesUsed`, or the two counts stay separate.) |

**Not done:** "once per customer" is by email only. A buyer using another email address gets
the code again. Matching by card was asked for, but the card is only known after payment, when
the most the builder could do is flag the order. I did not build that.

**Privacy:** the cart page never sends the buyer's email to the hub, and the refusal at the
moment of payment is the same sentence whatever the reason, so neither page can be used to
find out whether an email has used a code.

Refunding a piñata does **not** give the code's use back. The record of uses is in the
database; there is no page for it.

### 3.5 After payment: straight to Paper Next

**Today.** A paid Shopify order reaches Paper through Shopify.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).** No Shopify order is made. The paid cart is
sent to Paper Next as **one order** in the channel `builder-multi`, with **one unit per
piñata**, by `POST /api/intake/orders`, as `docs/overnight/intake-orders.md` describes it. The cart's
reference looks like `MA-1001`; its piñatas are `MA-1001-1`, `MA-1001-2`, …

- **Everything Paper's document lets the builder check is checked before charging.** Paper
  refuses a whole cart on the first thing it will not take, and by then the buyer has paid.
  So Paper's rules are written out in the builder as well
  (`src/lib/multi/paper-contract.ts`, every rule of the contract document), and the whole
  order, exactly as it will be sent, is checked against them **before** the payment page is
  opened. It is checked again before every send. Then Paper itself is asked: see 3.11.
- **What is sent was fixed at the moment of payment.** Each piñata's unit (design file,
  message, recipient, date, carrier, price, delivery, tax, discount) is saved when the buyer
  presses Pay. If Paper is reached days later, after prices or the catalog changed, it still
  gets what was paid for, byte for byte.
- **A piñata is never sent twice.** Every try carries the same key (the cart's id), and the
  contract says Paper answers a repeat with the order it already made.
- **If Paper is down after a payment, nothing is lost.** The cart stays "paid, not
  delivered". It is tried again each time Stripe repeats its message (Stripe repeats for up
  to three days), when the buyer's confirmation page is open, and by the daily sweep, with at
  least three minutes between tries and up to 30 tries before it is left for staff. It shows
  at the top of the staff page in those words. If you set `MULTI_ALERT_EMAIL`, that address
  gets one email a day listing such carts.
- **If Paper refuses the order** (it read it and said no), automatic tries stop at once,
  because sending the same thing again cannot help. Staff see Paper's own reason, including
  which field it objected to, and can press "Try again" once the cause is fixed. The alert
  address is emailed straight away, not at the next daily sweep.
- **A Stripe test payment on the live site is never sent to Paper.** It is flagged instead.
- **A piñata refunded before its cart reached Paper** is still part of the order when it is
  sent (the order must be identical on every try) and is cancelled at Paper immediately
  afterwards. If Paper does not answer, the cancel is tried again on every pass; staff are
  asked only after five failed tries, or sooner if its ship day is two days away. If Paper
  says it is already labelled, staff are told at once.
- **The buyer already has the receipt** in all of these cases. The receipt does not wait for
  Paper.
- **Design files.** Paper copies each design file into its own storage as it takes the
  order, and refuses the cart if a file is missing, not a picture, over 12 MB, or (for
  designs made in the editor) not the file that was saved with the design. So before
  payment the builder fetches each file itself, once, checks the same things, and works out
  its fingerprint from the file. If a file fails, no payment is taken, and the buyer is told
  what to do (for an editor design: save it again).

### 3.6 The buyer's confirmation page and emails

**Today.** Shopify shows the order-status page and sends the order confirmation and shipping
emails.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).** Shopify sends nothing for these orders, so the
builder sends everything, through Resend:

- **One confirmation page** (`/send/thanks`, reached with a private link): every recipient,
  what each is getting, each price, discount and tax, the total paid, and later each piñata's
  tracking link once it ships. The same link is in the receipt.
- **One receipt email** for the whole cart, sent as soon as the payment is recorded.
- **One "shipped" email per piñata**, with tracking, when Paper says that unit shipped.
  Paper may buy a label a day or two ahead; that is "labelled", not "shipped", and the buyer
  is not told until Paper counts it shipped (the label is bought and its ship day has come).
  A piñata that a person in Paper marks shipped without a tracking number still gets its
  email, without a tracking line.
  Paper's message is signed and the signature is checked. Paper only announces a label being
  bought, never one being cancelled, so the message is treated as a hint: the builder asks
  Paper what that unit's tracking is **now**, and that is what the buyer is told. No label
  now means no email.
- **Once a day the builder asks Paper about every piñata that has not shipped**, so a
  message that never arrived is caught up.
- **If a label is replaced after the buyer was emailed**, they get one more email with the
  new tracking number, saying the old one no longer works.
- **One refund email** when staff refund a piñata.
- No email is sent twice: each carries a key that the mailer will not send again.

The confirmation page and staff pages are kept out of analytics and session recording, and
send no referrer, because their address contains the private link.

### 3.7 Staff page: stuck orders, retry, refund one piñata

**Today.** Nothing like it. Refunds are made in Shopify.

**After merge, switch off.** `/staff/multi` answers "not found", like any unknown address.
(If the feature was on and is switched off again while the database and Stripe key are
still set, the page stays, says "Switched off", and still shows orders that were paid while
it was on, so they can be finished or refunded.)

**Switch on.** `/staff/multi`, behind a shared passphrase (`MULTI_STAFF_KEY`):

- A list of group orders, the ones needing a person first, each with a plain reason, for
  example "PAID, NOT DELIVERED — the workshop (Paper) doesn't have this order yet",
  "receipt not sent", "1 refund not finished".
- Per order: every piñata, where it stands at Paper, its ship day, tracking once shipped,
  money, and a log of who did what and when.
- **"Try again"** finishes whatever is missing. It never sends a piñata to Paper twice.
- **What Paper says** about each piñata (scheduled, being made, label bought, shipped,
  held, cancelled). "Cancelled in Paper but not refunded" and "held" are flagged, with the
  refund button beside them.
- **"Send the shipped email again"**, for an email held because nobody can be sure the
  first one went.
- **"Refund this piñata"** refunds **one recipient's piñata in full**: the piñata, its
  add-ons, its delivery and its tax, less its share of any discount. It needs the staff
  member's name and a reason, both kept on the log. In order:
  1. Paper is told to cancel that unit. If Paper has already labelled or shipped it, Paper
     says no and **nothing is refunded**, unless staff tick "Refund even if it has already
     shipped". In that case the page, the log and the confirmation all say the piñata was
     refunded **and will still arrive**.
  2. Stripe refunds the money to the buyer's card.
  3. That piñata's tax record in Stripe Tax is reversed.
  4. The buyer gets a short email.
  If it stops part-way (Paper or Stripe down), the page says how far it got and the same
  button carries on from there. No step is done twice, and only one person's click works on
  a piñata at a time.
- There is **no partial refund** of a piñata (for example "refund just the delivery"). That
  would be done in Stripe's dashboard, and the cart is then flagged, because Paper and the
  tax record know nothing of it.
- A refund made directly in Stripe's dashboard, a failed refund, and a chargeback each put
  the cart in front of staff with a sentence saying what happened.

**All money is whole cents everywhere**: in the database (integer columns, with rules that
the parts must add up to the total), in what is sent to Stripe and Paper, and in the code.

### 3.8 Analytics

**Today.** When a Shopify order from the builder is paid, the builder reports an
`order_paid` event to PostHog (`/api/webhooks/orders-paid`).

**After merge, switch off.** The same.

**Switch on.** A paid group order reports the same `order_paid` event, once, with
`channel: "builder-multi"` and the number of recipients, so it can be told apart from
Shopify-paid orders. It is sent only for real payments on the production site. It carries
counts and money only: no names, addresses, emails or messages.

### 3.9 One change to existing code: the shared order rules

To make the several-recipient cart price a piñata exactly as the existing checkout does, the
pricing and validation rules were **moved out of** `src/app/api/checkout/route.ts` **into**
`src/lib/order-core.ts`, and both now use them. This is the one place where existing,
working code was touched.

How I know it behaves the same: **before** moving anything I recorded what the untouched
checkout answers for 13 different orders (prices, line details, tags, error messages) as
"golden" snapshots (`tests/checkout-golden.test.ts`). After the move, the checkout still
gives the same 13 answers, character for character. A reviewer then compared the old file
with the new pair line by line and found only plumbing: the same messages, status codes,
order of fields, rounding and order of checks. The one difference found: for a broken
catalog from the hub, one check now runs slightly earlier, which could turn a "400" error
into a "500" error for that already-broken case.

The golden snapshots do **not** cover everything the checkout can do. Not covered: the
rate limit, sending the invoice email, replacing an older draft order, the "store can't be
reached" errors, capped free shipping, and the production-only branches. Those paths were
compared by reading, not by test.

Two other existing files changed, both only by adding: the site's middleware (it now
answers 404 for the new pages while the feature is off, and tells browsers not to frame the
staff pages), and the analytics set-up (it now skips the staff and confirmation pages,
which did not exist before).

**A second change to shared code, by the owner's decision (one catalog).** The body's
custom-order SKU (`CUSTOM-PINK UNICORN`) used to be spelled by hand in the builder, in two
places: `customSkuFor` in `src/lib/order-core.ts` (used by **both** checkouts) and
`embedBodyToken` in `src/lib/embed.ts` (the embed's sample). Both now read it from the hub's
catalog (`bodyStyles[].sku`, added by the hub branch `d876f0e`, where a test pins it to the
store's real CUSTOM- variants). **This touches the one-person checkout.** Until the hub
branch is deployed, the hub sends no `sku`, and the old hand-written rule is used as a
fallback, so the one-person checkout behaves exactly as today (the 13 golden snapshots still
pass unchanged). After the hub deploys, its SKU is used. A SKU that does not match a store
variant is refused loudly by checkout, as before. **The fallback is marked "DELETE once the
live hub sends bodyStyles[].sku"** in both files; that deletion is item 26 of section 10.

### 3.10 PO boxes and military addresses: USPS Priority instead of FedEx

The owner's decision (passed on 2026-12-08): "if PO boxes are used for it to automatically
go instead of FedEx by USPS Priority and to alert the sender of the change and why."

**Today.** The one-person checkout refuses a PO box by FedEx ("use a street address or
choose USPS"). Unchanged: this rule is only in the group-order cart.

**After merge, switch off.** The same as today.

**Switch on.**

- In the group-order cart, a FedEx piñata whose address is a PO box, or a military address
  (an APO/FPO/DPO city or a military ZIP), **is not refused**. It switches to USPS Priority
  Mail by itself.
- **A pop-up the buyer must answer.** As soon as such an address is entered (typed, or in a
  pasted list), and again whenever that address or name changes, a pop-up opens. It names
  the recipient and their address, gives the notice below, and says the price stays the
  same. It has two buttons, "OK, ship by USPS Priority" and "Change the address". Esc and a
  tap outside do nothing. Pay waits while any switch is unconfirmed. The server also refuses
  a Priority piñata the buyer did not confirm ("Sam's piñata will ship by USPS Priority Mail
  — confirm that, then pay."), so an old page cannot skip it.
- The notice also stays beside that recipient:
  "FedEx can't deliver to PO boxes, so this piñata will ship by USPS Priority Mail.
  Priority isn't a guaranteed delivery date." (For a military address it says "military
  addresses".) The shipping line reads "USPS Priority Mail".
- **The price stays what FedEx costs.** No charge changes. **This is the owner's to
  revisit**: Priority usually costs the business more than First Class and may cost more
  or less than FedEx.
- **One price does change: the paid guaranteed date is not charged on a piñata that goes
  by Priority**, because Priority has no guaranteed date. Selling a guarantee that cannot
  be kept seemed worse than dropping the fee. If you would rather refuse the cart in that
  case, it is one line in `src/lib/multi/quote.ts`.
- Paper receives that piñata with `carrier: "usps"` and the shipping title "USPS Priority
  Mail — not a guaranteed delivery date" (with " — free shipping" added when a code made
  its shipping free). The title starts with "USPS", which Paper's table matches.
- The receipt, the confirmation page and the staff page say "USPS Priority Mail" for that
  piñata. The receipt and the confirmation page repeat the notice.
- The guaranteed-date box is not offered on a piñata that goes by Priority.
- **The builder's check is the same as Paper's** ("FedEx to a PO box or a military address"
  in Paper's contract, paper-next `7ad7c8d`). Military comes first: an `AA`/`AE`/`AP` state,
  an `APO`/`FPO`/`DPO` city, or a military ZIP (`090`–`098`, `340`, `962`–`966`). Then a PO
  box in address line 1 **or** 2, including `PO Box`, `P.O. Box` and `POB`. So every piñata
  Paper would switch is already sent as USPS. Paper's own switch only matters if one slips
  through.
- **When Paper makes the switch itself** (Paper's setting "FedEx to a PO box or a military
  address goes USPS Priority", shown in its catalog as `fedexPoBoxBecomesPriority`, off by
  default), Paper says so in its answer to the order (`carrierChanged`, an object with
  `toCarrier`, `reason` and `reasonText`, which the builder reads) and in a signed
  `unit.carrier_changed` notice (body agreed
  by Paper and the portal: `toCarrier` — `carrier` accepted for it — `reason` such as
  `po_box` or `military`, and `reasonText`; tested with that exact body). For a reason code
  the builder has no words for, Paper's own sentence is shown to the buyer. While
  Paper's switch is off, Paper refuses such a piñata instead, and the dry run catches that
  before payment (3.11). The builder checks the notice's signature, ignores the same notice
  twice (by its `eventId`), records the switch (the confirmation and staff pages then say
  Priority), and emails the buyer **once per recipient** with the same explanation ("FedEx
  can't deliver to this address, …"). If the email fails, Paper is asked to send the notice
  again. If no notice ever arrives, the daily check sees Paper's status say USPS and does
  the same. No email goes about a piñata being refunded or cancelled. A notice about a
  piñata the cart had already switched sends nothing (the buyer was told before paying). A
  switch to anything other than USPS sends the buyer nothing and emails the staff alert
  address. **Back to FedEx** (`reason: "address_corrected"`, after a person in Paper corrected
  the address): the record says FedEx again and the Priority notice is dropped from the
  confirmation page. No email goes, because FedEx is what the buyer chose and paid for.
- **If such a piñata had a paid guaranteed date**, staff get an email to refund that fee in
  Stripe (Priority can't keep it). The builder refunds whole piñatas only, so this is a
  person's job.
- Database: four new columns on the piñata table (`carrier_changed_at`, `carrier_mail`,
  `carrier_mail_at`, `carrier_mail_first_at`), in the same migration file.

Known limits: the address form's state list has no military state codes (AA, AE, AP). This
is the same in the one-person checkout. So a military address reaches the cart as an
APO/FPO city with a state from the list. The notice's exact shape (`carrier` field) is my
reading; Paper's updated contract document had not arrived when this was written.

### 3.11 Paper's catalog and dry run, before the payment page

Paper's updated contract (`docs/overnight/intake-orders.md`, merged into this branch during
the night) added two read-only calls. The builder uses both.

**Today / after merge, switch off.** Nothing calls them.

**Switch on.**

- **Paper's catalog** (`GET /api/intake/catalog`) is read when the cart is priced and when
  the buyer presses Pay, and kept for as long as Paper says (at most five minutes). Two
  things in it are used:
  - `fedexNeedsRecipientPhone`: `true` means Paper's company number for FedEx labels is not
    set, so FedEx is refused before payment and staff are told (3.1).
  - `bodies`: the bodies Paper knows. **A body the hub sells that Paper does not list is
    refused before payment.** The cart page shows "This piñata can't be ordered just now —
    remove it or choose another body style." beside it, Pay stays closed, and the staff alert
    address gets one email a day per body ("the hub sells a body Paper doesn't know").
    Bodies are compared on letters and digits only, as Paper compares them. Only piñatas
    that priced are compared, so a made-up style sent to the price check raises no alert.
  - If the catalog can't be read, both checks are left to the dry run. A dry-run refusal over
    a phone reads to the buyer as "FedEx delivery isn't available just now — choose USPS, or
    try again later. Nothing was charged."
  - After any dry-run refusal, the kept copy of the catalog is dropped, so the next check
    asks Paper afresh.
- **Paper's dry run** (`POST /api/intake/orders?dryRun=1`) is the last step before the
  Stripe page opens. It is sent the order exactly as it will be sent after payment, under
  the cart's real number (`MA-1001`) and piñata refs. Paper runs every check of the real
  call that needs nothing downloaded, and stores nothing.
  - "ok": the payment page opens.
  - Refused: nothing is charged. The buyer sees the same plain sentence as for any other
    refusal, and staff get an alert with the field and status only (Paper refused something
    the builder's copy of its rules let through, so the two disagree).
  - **No answer, or Paper switched off: nothing is charged.** The buyer is told "We couldn't
    confirm your order with our workshop just now — nothing was charged. Please try again in
    a minute." **This makes Paper's availability a condition of group checkout.** I chose
    that over taking money for an order Paper may refuse. The one-person checkout is not
    affected.
  - What the dry run cannot check: the design files' bytes (only the real call downloads
    them). Those are fetched and fingerprinted by the builder itself before payment (3.5).
- **The store's own SKU** (`CUSTOM-PINK UNICORN`, with its space) is sent now. Paper's
  updated contract takes it and files the piñata exactly as a Shopify order for the same
  body.
- **The body is the SKU's body.** `bodyStyle` is the hub catalog's `bodyStyles[].sku` with
  "CUSTOM-" removed ("PINK UNICORN", "GRAD"); where the hub has no `sku` yet, the old
  spelling's body. Paper builds its list of bodies the same way from the same field (the
  agreed fix, on Paper's side), so the SKU and `bodyStyle` always name the same body, as
  Paper's rule 1 requires. The hub's `name` ("Pink Uni") is for display only and is not sent,
  so a name that differs from its SKU no longer matters.
- The builder still checks both of Paper's body rules before payment: the SKU must name the
  body sent, and Paper's list (from its catalog) must hold it. Either failing refuses that
  piñata on the cart page and at Pay, and the staff alert address is told which. Paper's
  side is in its contract (paper-next `288e028`, merged here). **Until that Paper change is
  deployed, or for a hub style that has no `sku` yet, Paper matches the hub's display
  name.** A body whose name differs from its SKU (e.g. "Pink Uni" / `CUSTOM-PINK UNICORN`)
  is then refused before payment with "the hub sells a body Paper doesn't know". That is
  why the runbook (13.5) has the hub and Paper deployed first. Tests run the dry run over four bodies in
  the hub's catalog shape, with display names that differ from their SKUs
  (`tests/multi/hub-bodies.test.ts`).
- Paper's catalog now says whether FedEx labels carry the company's number
  (`fedexPhoneWithoutRecipientPhone`). If it says none is set, FedEx still goes (Paper
  labels it as it does a Shopify order), and staff get one email a day to set it.
- The builder's copy of Paper's rules was updated to the new document: no control
  characters in any text (line breaks and tabs only in the message), a reference may not
  start with `B-`/`S-` or be four or more digits only, a phone extension is 1 to 6 digits,
  design files on Shopify's CDN must be this store's own folder, and the FedEx phone and
  body rules follow the catalog.
- **A cart number is now taken before payment** (the dry run needs it). A buyer who never
  pays leaves a gap in the `MA-` numbers. Nothing else depends on them having no gaps.

## 4. What the buyer loses by paying through Stripe instead of Shopify

Only carts with several recipients are affected.

1. **Shop Pay** (and Shop Pay Installments, and the saved Shop Pay address and card).
2. **Shopify gift cards.** They cannot be used. The cart page says so.
3. **Shopify's abandoned-checkout emails.** A buyer who leaves Stripe's page without paying
   gets no reminder. (Their cart stays in their browser. Unpaid carts are deleted from the
   database after 7 days.)
4. **Shopify automatic discounts**, and any discount restriction listed as not enforced in
   3.4.
5. **Shopify's order-status page and customer-account order history.** The builder's own
   confirmation page replaces the first; there is no account history.
6. **Shopify's order and shipping emails.** Replaced by the builder's own, which are plainer.
7. **Payment methods that exist only in Shopify's checkout** (for example PayPal, if it is
   enabled there). Stripe's page offers the methods enabled in the Stripe dashboard; cards,
   Apple Pay and Google Pay are normally among them, but that is a Stripe setting I could not
   look at.
8. **Purchase tracking for ads.** Shopify's checkout fires the Google and Meta purchase
   events. Stripe's page does not, and the builder's confirmation page is deliberately kept
   out of analytics. So these sales will not show up as conversions in the ad platforms.
9. **Anything that happens "when a Shopify order is created"**: Shopify Flow, apps, review
   requests. See the next section.

## 5. What else only counts Shopify orders

These carts are **not** Shopify orders, so anything that reads Shopify will not see them.
I could only read this repository. The hub file names below come from the review documents
in `docs/overnight/` (R4, B1, PLAN), not from reading the hub's code tonight, so treat the
line numbers as pointers to check.

**In this repository:**

- `src/app/api/webhooks/orders-paid` (Shopify "order paid" → PostHog `order_paid`):
  **replaced** for group orders by the builder's own event (3.8).
- `src/app/api/cron/ensure-webhooks`, `expire-drafts`, `src/app/api/order-status`: all about
  Shopify draft orders. Group orders have no draft order; these neither help nor hinder them.

**In the hub (admin.betterthanaletter.com), per the review documents:**

- **Revenue on the hub's data page** adds Shopify revenue and QuickBooks-paid revenue
  (`admin.btal/src/app/(hub)/data/page.tsx:340`). Stripe group-order revenue is in neither,
  so **it will be missing** from hub revenue until the hub reads it from Stripe or from Paper.
- **Channel split** classifies orders by the `builder` tag on Shopify orders
  (`admin.btal/src/lib/channel-stats.ts:115`, `src/lib/metrics-sync.ts:40`). Group orders
  have no Shopify tag, so **they appear in no channel**.
- **Stock deduction** runs when Shopify sends an order
  (`admin.btal/src/lib/shopify-process.ts`). **For group orders it is now handled
  outside this repository**: the hub takes Paper's units at `POST /api/ingest/paper-units`
  (hub commit `c333e6b`, off until `PAPER_HUB_TOKEN` is set), and Paper sends them for the
  `builder-multi` channel. Stock is counted once both are switched on (section 13.5).
- **COGS and margin** (`cogs_daily`) are built from those stock movements and Shopify
  revenue, so group orders are **missing from both sides**.
- **Review-request emails** are triggered by Shopify's fulfillment webhook
  (`shopify-process.ts:175`). **None are sent** for group orders.
- **The Tasks/COGS and Google Ads tools** read the hub's stored numbers, so they inherit the
  same gaps.

**Elsewhere:**

- **Shopify's own reports** (sales, tax, discounts, customers) do not include these orders.
- **QuickBooks**, if it is fed from Shopify, will not see them. Stripe payouts will arrive
  with no matching Shopify order.
- **ShipStation**, if it is fed from Shopify, will not see them. Labels come through Paper.
- **Customer records in Shopify and GoHighLevel** are not created for these buyers.

The simplest way to close most of these: the hub reads the `builder-multi` channel from
Paper (it has the money, discount and tax per unit) and treats it as a builder order.

## 6. What has to be set up

### 6.1 Database migration

One file: **`migrations/0001_multi_address.sql`**, applied with `npm run db:migrate` (it
reads `BUILDER_DATABASE_URL`). It only creates new things; it changes nothing that exists,
and it is safe to run twice. This repository had no database before.

It creates one sequence and six tables, all named `builder_multi_…`:

| Table | Holds |
|---|---|
| `builder_multi_carts` | One row per cart: buyer email, totals, discount, Stripe ids, payment state, receipt state |
| `builder_multi_gifts` | One row per piñata: recipient, date, carrier, money, tax detail, what was sent to Paper, ship day, tracking, refund state |
| `builder_multi_redemptions` | The record of discount-code uses |
| `builder_multi_events` | Which Stripe and Paper messages have been handled |
| `builder_multi_log` | Who did what and when (system, buyer, staff, Stripe, Paper) |
| `builder_multi_tax_cache` | Short-lived tax answers for the cart page, and design-file fingerprints |

**Private data.** `builder_multi_gifts` holds recipients' names, addresses and messages.
Unpaid carts are deleted after 7 days. **Paid carts are kept with no end date**; nobody
decided a retention period. That is a decision for you.

### 6.2 Environment variables

All are listed, with a sentence each, in `.env.example`. Names only here.

| Variable | Needed? | What it is |
|---|---|---|
| `MULTI_ADDRESS_CHECKOUT` | the switch | `on` to turn the feature on |
| `BUILDER_DATABASE_URL` | required | Postgres connection string |
| `STRIPE_SECRET_KEY` | required | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | required | Signing secret of the Stripe webhook endpoint |
| `PAPER_INTAKE_URL` | required | Paper Next's address (no path) |
| `PAPER_INTAKE_SECRET` | required | The token Paper accepts on its intake. Must equal Paper's `PAPER_INTAKE_ORDERS_TOKEN`. At least 32 characters. |
| `PAPER_NOTIFY_SECRET` | required | A different secret, which Paper signs "shipped" messages with. Must equal Paper's `PAPER_NOTIFY_SECRET_BUILDER_MULTI`. At least 32 characters. |
| `RESEND_API_KEY` | required | Resend key, for the buyer's emails |
| `MULTI_RECEIPT_FROM` | required | The "from" address, on a domain verified in Resend |
| `MULTI_STAFF_KEY` | required for the staff page | Shared passphrase, 12 characters or more |
| `MULTI_RECEIPT_REPLY_TO` | required | Where a buyer's reply goes (the receipt says "reply to fix a mistake") |
| `MULTI_BUSINESS_ADDRESS` | required | The business's postal address, for every email's footer |
| `MULTI_ALERT_EMAIL` | optional, recommended | Gets one email a day listing paid orders that need a person |
| `HUB_DISCOUNT_TOKEN` | required (32+ characters) | Equal to the hub's `HUB_DISCOUNT_TOKEN`. Lets the hub state each code's limits to this server. The hub ignores a token under 32 characters, so the builder treats one as not set: group orders stay off and the staff page names it (16.6) |
| `PAPER_MARKETING_OPT_IN` | switch (round 2) | `on`: send the buyer's marketing opt-in to Paper as `buyer.marketingOptIn`. Only once Paper's intake takes the field (14.1) |
| `ASK_EMAIL_BEFORE_CHECKOUT` | switch (round 2) | `on`: one optional email field on the one-person journey's last step (14.2) |
| `META_CAPI`, `META_CAPI_TOKEN` | switch + secret (round 2) | Meta Conversions API for paid group orders (14.3). Optional with it: `META_CAPI_PIXEL_ID`, `META_GRAPH_VERSION`, `META_TEST_EVENT_CODE` |
| `GOOGLE_ADS_CONVERSIONS` and `GOOGLE_ADS_*` | switch + ids + secrets (round 2) | Google Ads conversion upload for paid group orders (14.3). The developer token, client secret and refresh token are secrets |
| `CONVERSIONS_EMAIL` | optional (round 2) | `all`: send the hashed email of every buyer with a conversion. Unset: only buyers who ticked the opt-in |
| `MULTI_TAX_CODE_PRODUCT`, `MULTI_TAX_CODE_SHIPPING` | optional | Stripe Tax product codes (see 3.2) |
| `STRIPE_API_VERSION` | optional | Overrides the Stripe API version the code was written for |
| `MULTI_REF_PREFIX` | optional, **needed on a second site** | The letters order references start with (default `MA`). Every database starts counting at 1001, and Paper and Stripe Tax refuse a reference they have seen. A preview site that talks to the same Paper or the same Stripe account must use other letters, for example `MT`. |
| `MULTI_TAX_PREVIEWS_PER_HOUR` | optional | Site-wide ceiling on new tax look-ups from the cart page per hour (default 3,000). Each is a paid Stripe call. Only visitors who have already made many look-ups are stopped by it. |
| `MULTI_ART_CDN_PREFIX` | optional, normally not needed | The store's own folder on Shopify's file host. Worked out automatically from the Classic design's file. |
| `CRON_SECRET` | already in use | The daily sweep checks it like the existing scheduled jobs do |

The feature shows to shoppers only when the switch is on **and** every "required" row is
present. Shopify credentials are **not** needed by this feature.

**One thing to know about the switch.** It controls what shoppers can reach. Once
`BUILDER_DATABASE_URL` and `STRIPE_SECRET_KEY` are set, the background parts (Stripe's and
Paper's messages, the daily sweep, confirmation links, the staff page) keep working with the
switch off. That is deliberate: an order paid before a switch-off must still be finished,
shipped and refundable. To switch everything off, remove those two settings as well.

### 6.3 External accounts and keys

1. **Postgres database** (new for this app). Any Postgres will do.
2. **Stripe account** with:
   - **Stripe Tax switched on**, the origin address set, and a registration added for each
     state where tax is collected;
   - a **webhook endpoint** at `https://builder.pinatagrams.com/api/webhooks/stripe`
     listening for: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
     `checkout.session.expired`, `charge.refunded`, `refund.updated`, `refund.failed`,
     `charge.dispute.created`.
   If this Stripe account is shared with another product, that is fine: messages about
   other payments are ignored.
   - **Turn off slow payment methods** (bank debits, bank transfers) for this checkout in
     Stripe's payment-method settings. The code copes with them (it waits, then flags the
     order for staff), but a piñata ordered for Friday and paid for the following Wednesday
     helps nobody.
3. **Paper Next**, set up as the last section of `docs/overnight/intake-orders.md` says: its
   migration applied, the two secrets set on both sides, the builder's notify address
   (`https://builder.pinatagrams.com/api/webhooks/paper`) saved in Paper's Settings → Orders
   from other apps, and that feature switched on in Paper. Buying real labels must also be
   allowed in Paper, or a person makes each label by hand.
4. **Resend account** with a verified sending domain.
5. **A scheduled job**: `vercel.json` gains one entry that calls
   `/api/cron/multi-sweep` once a day (10:15 UTC). With the switch off and nothing
   configured it does nothing.

Two new code libraries were added: `pg` (talks to Postgres) and, for tests only, `vitest`
and an in-process Postgres.

## 7. Check results

Run on the final commit of this branch, after the review fixes.

| Check | Result |
|---|---|
| Typecheck (`npm run typecheck`: the app, then the tests) | **Passes**, 0 errors, also on a fresh clone without the build-generated `next-env.d.ts` |
| Tests (`npm test`) | **Pass**: 58 of 58 source checks (`node --test`), 472 of 472 in 36 files (`vitest`). 0 failures. (Round 2 ended at 389 in 31; phase 3 and the night's reviews added the rest, 16.) |
| Production build (`next build`) | **Passes** |
| Switch off, on a running server | `/send`, `/send/thanks`, `/staff/multi` answer 404, identical to an unknown address; the new API routes answer 404; the two message endpoints answer 503 "Not configured". Checked by hand with `curl` against `next start`. |
| Lint | **Not run. This repository has no lint set up**: `next lint` opens a first-time set-up question instead of checking anything. I did not add a linter. |
| Live services | **None called.** Stripe, Paper, the hub, Shopify and the mailer are fakes in the tests. The database in tests is a real Postgres engine running inside the test process, loaded with the real migration file. |
| The pages in a real browser, switched on | **Not done by me.** The Priority pop-up is tested through its rules (`tests/multi/client-priority.test.ts`) and the server's refusal, not by clicking it in a browser. One reviewer drove `/send` in a headless browser against a stand-in server before the fixes. Nobody has clicked through the fixed pages against real services. That is the first part of section 10. |

Failures along the way, for honesty: one commit early in the night went in with one source
check failing, because a filter hid the test command's result. It was fixed in the next
commit, and results have been checked by exit code since.

What the tests cover, in plain words: pricing equals the existing checkout; tax per address;
discount arithmetic including 500 random carts that must always add up; one cart and one
payment page however many times Pay is pressed; nothing sent before payment; the Stripe
message arriving twice, at the same moment as the buyer's page and the sweep, or never;
Paper down, Paper refusing, Paper's answer getting lost; a retry days later sending the
same bytes; refunds stopping part-way at every step and resuming; two refunds at once;
"shipped" messages forged, repeated, out of date, or never arriving; the real requests the
builder would send to Paper, checked against the contract; private data not appearing in
analytics, alert emails or the buyer's page data; and one test or more for each fix in 8.1.

One test builds a request from a real cart (three piñatas, two discount codes, a custom
design, an add-on, a ZIP+4, a USPS piñata) and checks it against every rule of Paper's
contract document, then breaks the request 50 different ways and checks that each break is
caught at the right field.

What the tests cannot show: that the real Stripe and the real Paper behave as their
documents say. The stand-in Paper applies the builder's own reading of Paper's document, so
it shares any misreading. That is what section 10 is for.

## 8. The review pass

After the build, five reviewers who had not written any of the code each went over the
whole change with one question:

1. Is every cent right (prices, discounts, tax, what Stripe is charged, refunds)?
2. Can anyone be charged twice, an order be lost or sent twice, or two things happen at once
   and go wrong?
3. Who can get in, and what private data can leak?
4. Does the switch being off really change nothing? Do the buyer's pages work?
5. Does what is sent to Paper match the written contract? Refunds, dates and time zones?

They were told to try to break it and to prove what they found by running it. **None found
an arithmetic error**: across several thousand generated carts every sum added up, the
single-recipient and several-recipient prices matched in all 128 combinations tried, and
the refactored checkout matched the original line for line. They did find real problems at
the edges. Everything they confirmed is listed here, with what was done.

### 8.1 Found and fixed

**Could have lost an order, shipped a refunded one, or charged twice**

| # | What was wrong | What was done |
|---|---|---|
| 1 | **A refunded order could still be made and shipped.** If Paper took an order but its answer was lost, the staff page said "not delivered". If staff then refunded every piñata, the builder marked them cancelled locally and never told Paper. (Found independently by three reviewers.) | If a send was ever tried, the order is sent again (the same key returns the same order) and every refunded unit is cancelled at Paper. Cancelling refunded units is now re-checked on every pass, so a server stopping at the wrong moment cannot skip it. |
| 2 | **A retried "Pay" could leave two payment pages open.** The page only told the server which earlier payment page to close on its first try. If that try failed, the retry opened a new page and left the old one payable: a double charge and a double order were possible. | The page now names the earlier payment page on every request, and the server closes it before opening another. |
| 3 | **The same payment page could be returned for a different total.** A second press of Pay with the same cart got the old page back without comparing the total on screen. A cart saved without a page could be reopened days later at old prices. | A repeat only ever returns the same page **for the same total**; anything else is priced afresh. A saved cart that never got its page is closed after 10 minutes. |
| 4 | **An unpaid cart could be deleted while its payment was still on its way.** Unpaid carts were deleted after 7 days on age alone. With a slow payment method (a bank debit), or if Stripe could not be asked for a week, the money could arrive for a cart that no longer existed. | A cart is deleted only when Stripe has said its page expired, or when no page was ever opened. A payment arriving more than 6 hours after checkout is marked paid and put in front of staff (the dates chosen may have passed) instead of being sent blindly. |
| 5 | **"Shipped" news could be silently dropped.** If Paper's status answer was empty, in an unexpected shape, or a moment behind, the message was acknowledged and the buyer never heard. Nothing checked again. | An answer that cannot be read is treated as "could not ask", and Paper is asked to send the message again. The daily sweep now asks Paper about every piñata that has not shipped, so a missed message is caught up within a day. |
| 6 | **A replaced shipping label left the buyer with a dead tracking number.** | A new label after the first email sends one more email, "New tracking number…", saying the old one no longer works. A failed shipped email is no longer re-sent later without asking Paper first. |
| 7 | **A Stripe test payment would have been sent to the real workshop.** | A test payment on the live site is flagged and never sent. (On a preview site it is still sent to whichever Paper that site is pointed at. See section 10.) |
| 8 | **Paper answering with numbers where text was expected** (order ids) was read as "not an order", so a delivered order showed as undelivered. | Numbers are accepted. |
| 9 | **A wrong token or wrong address for Paper counted as Paper refusing the order**, which stopped all retries for that cart. | Those are now "try again later"; only a real refusal of the order stops retries. |
| 10 | **Two staff refunding the same piñata at the same moment** could leave the database saying "not refunded" after the money had gone back. | One refund call works on a piñata at a time; a second is told to wait. |
| 11 | **A tax record could be left unreversed** after a refund, if Stripe had recorded the tax but its answer was lost. | The refund now asks Stripe for that record again and reverses it. If Stripe cannot be asked, the refund still completes and the order is flagged with what to check. |
| 12 | **A payment page could not be reopened after a lost answer** from Stripe, because the retry sent a slightly different request under the same key. | The retry now sends exactly the same request. |
| 13 | **A short outage could use up every automatic retry**, because the buyer's confirmation page asks again every few seconds. (Found during the build, before the review.) | A step that just failed waits three minutes before its next automatic try. |

**Money and discounts**

| # | What was wrong | What was done |
|---|---|---|
| 14 | A code that takes money off **and** frees delivery, used with a separate free-delivery code, showed and recorded the delivery saving twice (the charge itself was right). | Delivery is counted once; the second code says it was not needed. |
| 15 | A "free delivery under $X" code was compared with the whole cart's delivery, so two $10 deliveries were refused by a "under $15" code that Shopify would have honoured on each. | The limit is compared with each piñata's own delivery, as Shopify does per order. |
| 16 | A code with a usage limit could be used by two buyers paying at the same moment. | An open payment page now holds a use for as long as it can be paid. Completed later (#75): the check and the hold became one locked step. |
| 17 | The paid-order analytics event counted delivery inside "subtotal" and "discounts", unlike the Shopify event. | The numbers now mean the same as Shopify's. |
| 18 | After a tax rate changed, the cart page kept showing yesterday's total after every reload. | When payment finds the page's total out of date, the remembered answer is dropped. |
| 19 | The staff page could miss a refund made directly in Stripe's dashboard if a staff-page refund had been started but not finished. | Only refunds that actually moved money are counted. |

**Who can get in; private data; abuse**

No way was found to read an order, retry or refund without the staff key, or to forge a
message from Stripe or Paper. What was found:

| # | What was wrong | What was done |
|---|---|---|
| 20 | **Anyone could run up Stripe Tax costs** by asking the cart page for tax on endless made-up addresses (560 paid look-ups a minute from one address in the test). | Three limits (revised after the second review, 8.3): each visitor gets 120 new look-ups an hour; the whole site gets `MULTI_TAX_PREVIEWS_PER_HOUR` (default 3,000), but that ceiling only stops visitors who have already used 30 of their own, so an ordinary buyer is never turned away; reaching the ceiling emails the alert address. |
| 21 | **The server would download any file from Shopify's shared file host**, up to 20 files of 25 MB per request, including other stores' files, and send that file to Paper as the design. | Only files in this store's own folder are downloaded; anything else stops the checkout before payment. |
| 22 | **Guessing the staff key was barely slowed down.** | Wrong keys are counted in the database: 10 in 15 minutes from one address closes sign-in for that address; 300 in 15 minutes from everyone closes it for everyone (revised after the second review, 8.3). Wrong tries are logged. The advice in `.env.example` is now to use a long random key. |
| 23 | The private order link's token was sent in the address of background requests, where logs and session recording can pick it up. | It is sent in a header. |
| 24 | A recipient name could contain a line break and so break (or add to) the subject line of an email. | Names are reduced to one line wherever they go into a subject, Stripe's page, or Paper. |
| 25 | Reloading the confirmation page in a loop made a Stripe request each time. | Rationed like the page's own background checks. |
| 26 | The alert email could carry another system's raw error text. | Alert emails carry the order reference, a link, and at most the builder's own one-line reason. Never another system's text. |
| 27 | A generic `DATABASE_URL` setting could switch the background parts on by accident. | Only `BUILDER_DATABASE_URL` is read. |
| 28 | Staff pages could be framed by another site on the same domain; the sign-in origin check ignored http vs https. | Both tightened. |
| 29 | The record of handled messages and the design-file fingerprints were never cleaned up. | Deleted after 90 and 180 days. |

**The switch being off**

The reviewer confirmed the important things: the checkout refactor is word for word, the
golden snapshots were recorded from the untouched code, step 4 of the journey is unchanged,
nothing new runs in the browser, and the new scheduled job does nothing. Two things were
wrong:

| # | What was wrong | What was done |
|---|---|---|
| 30 | With the switch off, `/send`, `/send/thanks` and `/staff/multi` answered "200 OK" with the feature's page title (and then showed "not found"), and `/staff/multi` showed a page naming the setting to set. | All three now answer a real 404, identical to any unknown address. Checked on a running server with the switch off. |
| 31 | `.env.example` said nothing is read while the switch is off. That is not true once the database and Stripe key are set (on purpose: paid orders must still be finished). | The file now says exactly that, and how to switch everything off. |

**The buyer's pages**

| # | What was wrong | What was done |
|---|---|---|
| 32 | **A pasted address list put the first recipient's name on every card.** The journey writes cards as "Sam, … From: Alex", and copies kept "Sam,". | A copy's first line is changed to the new person's first name (or removed if there is none yet). The page says so and asks the buyer to check each message. |
| 33 | If the browser could not save the latest change, Pay charged for the older saved cart. | Pay sends what is on screen. |
| 34 | After any change, the old total and a working "Pay $old" stayed on screen until the new price arrived. | Pay is disabled and says "Working out your total…" until the price on screen is for the cart on screen. |
| 35 | A failed price or tax look-up left no way to retry. | "Try again" button. |
| 36 | Coming back from Stripe with the Back button could leave Pay stuck. | Fixed the way the existing pages do it. |
| 37 | A second browser tab could overwrite the cart. | The page follows changes made in another tab. |
| 38 | "Bring in the N piñatas" silently dropped the ones over the 20 limit. | The rest stay in the one-person order, and the page says how many. |
| 39 | Paste a list: the "only N more fit" number was wrong; rows over the limit vanished; a file that was too big was ignored without a word. | Counted correctly and said plainly. Also reads "State/Province" headers, a trailing "USA", and separate first-name and last-name columns. |
| 40 | Discount box: a code with a disallowed character showed a blank line; a third code silently replaced the oldest; removing the last piñata wiped the email and codes. | Each now says what happened; email and codes are kept. |
| 41 | The confirmation page said "on their way" straight after payment and for refunded orders, and never showed refund amounts. | The headline follows the real state; refunded amounts are shown; the planned ship day is shown. |
| 42 | The staff page said "cancelled in Paper" for a piñata Paper had refused to cancel, and nothing recorded that a refunded piñata would still ship. | The staff page says exactly which it is: cancelled in Paper, never sent, or "NOT cancelled: it will still arrive". It is also in the log and in the refund's confirmation message. |
| 43 | The staff list showed the newest 60 orders, so an old stuck order could fall off it; the sweep's daily batch could be filled by orders that can never finish. | Every unfinished paid order is always listed. The sweep takes orders in turn, the one checked longest ago first. |

### 8.2 After the review: Paper's real contract

`docs/overnight/intake-orders.md` arrived after the review pass. Checking the builder against
it, rule by rule, found these differences. All are fixed and tested. Without them, Paper
would have refused the paid order.

| # | What Paper's document requires | What the builder did before | Now |
|---|---|---|---|
| 44 | A phone number on every FedEx piñata | Sent none (the address form has no phone field) | The cart asked the buyer for one number. Since the owner's decision of 2026-12-08: nobody is asked; labels carry the company number Paper holds (3.1) |
| 45 | A SKU with no spaces | Sent the store's SKU, which has a space for two-word bodies ("CUSTOM-PINK UNICORN") | Sent with a hyphen until Paper's updated contract took the space; now the store's own SKU again (3.11) |
| 46 | A body style that names the same body as the SKU | Sent the builder's own short id ("pink-uni") | Sends the body's name ("pink unicorn") |
| 47 | Address lines of at most 100 characters | Allowed 120 | Stopped on the cart page |
| 48 | No FedEx to a military address; no Chonky by USPS | Not checked | Chonky by USPS stopped on the cart page. FedEx to a military address or PO box now switches to USPS Priority (the owner's later decision, 3.10) |
| 49 | ZIP+4 written `12345-6789` | Could send nine digits run together | Sent with the hyphen |
| 50 | One discount code field, 80 characters at most | Two long codes joined could exceed it | Cut to 80 |
| 51 | Design files: a real picture, 12 MB at most; an editor design must match its saved fingerprint, or the cart is refused | Trusted the fingerprint the browser sent; allowed 25 MB | Every file is fetched, checked and fingerprinted before payment |
| 52 | "Shipped" means the label is bought **and** the ship day has come; a label bought early is only "labelled" | Treated any tracking number as shipped, so the daily catch-up could have emailed "has shipped" a day or two early | Only Paper's "shipped" counts |
| 53 | A piñata can be marked shipped with no tracking number | No email was sent without one | The email is sent without a tracking line |
| 54 | Both secrets at least 32 characters | Any length accepted | Shorter ones count as "not set up" |

The same check now runs before every payment, so a future difference of this kind stops a
checkout with a message instead of stranding a paid order.

### 8.2a Paper's final contract (paper-next `a28f866`): the narrowed rules checked

Paper's final document (merged into this branch as `docs/overnight/intake-orders.md`)
lists five narrowings, marked ✱. Each was checked against what the builder sends:

| ✱ | Paper's rule | The builder |
|---|---|---|
| 4 | A body the hub doesn't list is refused | Sends the SKU's body (the hub's `sku` without "CUSTOM-"), which Paper's list is built from; refuses before payment any body Paper's catalog lacks (3.11) |
| 6 | A reference may not start `B-`/`S-`, nor be four or more digits only | `MA-1001` (preview `MT-…`): fine. Its copy of the rules checks both |
| 7 | No C0 control characters in any text; the message keeps line breaks and tabs | Names and addresses were already cleaned; the message is now cleaned too (control characters removed, line breaks and tabs kept). Its copy checks every field |
| 8 | Art on Shopify's CDN only under this store's own folder | Only this store's folder is fetched or sent; its copy checks it |
| 9 | FedEx to `POB 12` is a PO box too | Already caught by the builder's PO-box rule (on the cart page and in its copy). Such a piñata goes by USPS Priority |

Also from the final document: `fedexNeedsRecipientPhone` is now always false (the
builder's FedEx-off rule still applies when the catalog can't be read), and the catalog says
which body list is in use (`bodiesSource`); the builder does not need it. The document still
names `unit.shipped` as Paper's only notice. The `unit.carrier_changed` body was agreed
separately (section 11).

### 8.3 A second review pass

The fixes in 8.1 and 8.2 were themselves new code, so two more reviewers who had written
none of it went over everything changed since the first review: one the server side, one
the buyer's pages (driven in a real browser, and checked on a running server with the
switch off). Neither found a way to charge a wrong amount, send Paper a different order on
a retry, or deliver something unpaid. They confirmed that the copy of Paper's rules matches
Paper's document rule for rule. They found these, all now fixed:

| # | What was wrong | What was done |
|---|---|---|
| 55 | **One visitor could switch off group-order sales for everyone** by using up the site-wide tax look-up limit (fix #20) in about two minutes. | Limits per visitor; the site-wide ceiling never stops an ordinary buyer (see #20). |
| 56 | **Anyone could keep staff from signing in**, with one wrong key every 90 seconds (fix #22). | Lockout per address, plus a much higher ceiling for everyone (see #22). |
| 57 | A momentary Paper error while cancelling a refunded piñata flagged the order, which stopped all automatic retries, so the piñata could be made while waiting for a person. | Retried on every pass; a person is asked only after five failures or as its ship day nears. |
| 58 | A **card** payment found by the daily sweep (because Stripe's message failed) was flagged as a "slow payment" and not sent. | Only a payment Stripe reports as a slow method clearing late is flagged. |
| 59 | The daily shipping catch-up always took the same 60 orders first; orders that can never finish could crowd out new ones for good. | Orders take turns, the one checked longest ago first. |
| 60 | A refund whose answer from Stripe was lost raised a false "refund made in Stripe directly" flag. | The check asks Stripe which refunds carry a piñata reference. |
| 61 | Running the migration on a database made from an earlier draft printed "ok" but left new columns missing. | The script now checks every column and says what to do. |
| 62 | A design file's fingerprint was remembered for 180 days, though custom design files are deleted after 90; a deleted file would be refused by Paper after payment. | Remembered 30 days, then fetched again before payment. |
| 63 | The builder gave Paper 15 seconds to take an order; Paper allows itself 25 to copy design files. | 30 seconds. |
| 64 | **The page accepted a phone number the server refused** ("512-555-0100 Ext 12"), and then pointed at the wrong field. Both also accepted a 7-digit number plus an extension. | One rule, in one file, used by both; the error is shown on the phone field. |
| 65 | Paper's 12 MB file limit was read as 12 MiB. | The smaller reading (12,000,000 bytes). |
| 66 | If Paper's status page failed for every order, nobody was told and no shipped emails went out. | An alert email (once a day). |
| 67 | A piñata marked shipped without a number and later given one got "the earlier one no longer works"; a rare race could send two "has shipped" emails. | Each email says what is new: "has shipped", "here is the tracking number", or "new tracking number". Never two of the first. |
| 68 | The cart could be edited while Pay was in progress, which could leave Pay stuck on "Working out your total…". | Editing is paused while paying. |
| 69 | **The paste-a-list greeting fix (#32) did not work in the usual case**: piñatas brought in from the design journey have no recipient yet, so "Sam," stayed on every copy. "Hi Sam," and nicknames were not handled either. | The greeting is read from the card itself. |
| 70 | "Rivera, Sam, 1 Main St, …" was read as name "Rivera", street "Sam", and looked right in the preview. | A street line with no number is marked for checking. |
| 71 | If the browser could not save, the earlier payment page was not named on the next Pay, so it stayed payable. | A second, session-only copy of that reference is kept. |
| 72 | A price request that never returned left "Working out your total…" for good. | Given up after 25 seconds, with "Try again". |
| 73 | The confirmation page could promise "every piñata will ship" when Paper had refused the order, and "none will ship" for a refunded piñata that was already on its way. | Neither promise is made. |
| 74 | Keyboard focus was lost after a failed Pay, after adding people, and after saving a piñata; the discount-code error was not announced to screen readers. | Fixed. |

Left as it is:

- With the switch off, the new pages answer exactly like an unknown address, except for one
  internal header (`x-middleware-rewrite`) that Next.js adds when it serves the "not found"
  page this way. Vercel's own hosting is believed to remove it; that was not checked.
- A retry to Paper after a piñata's requested date has passed is refused by Paper (the order
  must be identical on every try, and a past date is not allowed). Staff then refund it.
  This needs a long Paper outage or a late payment to happen.

### 8.4 An independent check of the whole branch

The coordinating session had the branch checked independently (at `20580fb`). It confirmed
the tests, the build, the golden snapshots, the switched-off behaviour, the signature checks,
that charges always use the server's total, and that money is whole cents. It asked for the
following, all done:

| # | What was asked | What was done |
|---|---|---|
| 75 | Discount codes: fail closed unless the hub states every restriction; once per customer also against the same buyer's unpaid carts; check and hold in one step; the cart page must not reveal whether an email used a code | All done (section 3.4). Matching "once per customer" by card was not done (section 3.4 says why). |
| 76 | Put the choice of SKU spelling for Paper behind one function, test both spellings, switch when Paper's update lands | `paperSkuFor()`; hyphenated until Paper's updated document arrived, the store's own spelling since (3.11) |
| 77 | Confirm the pinned Stripe API version is real | Confirmed in Stripe's changelog |
| 78 | One recipient must never go through Stripe | The group checkout refuses one piñata; the page offers the regular checkout instead |
| 79 | A piñata cancelled inside Paper looked like "not shipped": paid, not made, not refunded, nobody told | Paper's status is recorded per piñata. "Cancelled in Paper but not refunded" and "held at Paper" show on the staff page with an alert email, and the refund button is beside them. |
| 80 | A date that passed while Paper was down was sent anyway and refused | Checked before every send. If Paper doesn't already hold the order, it is not sent and staff are told what to do. |
| 81 | Only the piñatas were checked against Paper's rules before payment | The whole order is checked |
| 82 | Staff sign-in could be held closed by anyone | Already fixed (#56) |
| 83 | Paper timeout below Paper's 25 seconds | Already fixed (#63) |
| 84 | An email retried after Resend's 24-hour memory could be sent twice | After 23 hours it is left for a person instead |
| 85 | Typecheck failed on a fresh clone (a file Next.js generates during a build is not committed) | `src/types/static-images.d.ts` declares the image types; a fresh clone type-checks |
| 86 | A comment still described the old Shopify refund | Fixed |
| 87 | Report numbering, order, and overclaims | Fixed in this version |

A further short critical pass was run over just these changes; its findings are below.

That pass found one regression and two dead ends in these very changes. All are fixed:

| # | What was wrong | What was done |
|---|---|---|
| 88 | **A buyer who came back from Stripe and changed their cart lost their own once-per-customer or last-use code**, because the hold of the page they were replacing counted against them. (A regression from #75.) | The page being replaced is left out of the count; its hold is released when it is closed. |
| 89 | An order whose date passed while Paper was down was flagged "refund that piñata", but doing so did not unblock the rest: the refunded piñata was still part of what had to be sent. | When Paper has never taken the order, refunded piñatas are left out of it, so the rest goes. The flag now says exactly that. |
| 90 | A shipped email held after 23 hours (#84) stayed stuck for good, and the staff page had no button for it. | It is marked "not sent automatically" with the reason, and the staff page has "Send the shipped email again" (a new key, so it is really sent). |
| 91 | #84 covered emails cut off mid-send, but not ones whose send ended without a clear answer, which could still be retried a day later with a key the mailer had forgotten. | Any unclear send is retried with the same key only within 23 hours of its first try. After that it is held for a person. |
| 92 | Two buyers using the same two limited codes, typed in opposite orders, could make the database stop one of them (an error page; nothing charged). | Codes are always locked in the same order. |
| 93 | When a code's last use was taken in the moment between pricing and saving, the page was left with no total and no Pay button. | Pay answers plainly; pressing it again re-prices. |
| 94 | "Check out this piñata" left the Stripe page opened earlier (with both piñatas) payable for up to an hour. | That page is closed first, or, if it turns out to be paid, the buyer is taken to its confirmation. |

Known and left: a once-per-customer code shows as applied on the cart page (which never sends the
buyer's email) and is refused at Pay if this buyer has used it. Showing the answer earlier would
mean the cart page reveals whether an email has used a code.

### 8.4a A fourth pass: the Priority switch, Paper's catalog and dry run

A fresh reviewer read the commits from the evening of 2026-12-08 (Priority, catalog, dry
run). It reviewed them before the owner's last two decisions (no phone; the pop-up), so two
of its findings were already gone.

| # | What was wrong | What was done |
|---|---|---|
| 95 | **Anyone could make the price check send staff emails, with text they chose**: a cart of made-up styles named "Visit evil.example" sent one alert each. A saved cart with a retired style also raised a false "Paper doesn't know this body". | Only piñatas that priced (a body the hub offers today) are compared; the alert names the body only; at most one alert per request. |
| 96 | A kept copy of Paper's catalog could be out of date after Paper changed its settings; the buyer then met a refusal they could not act on. | Any dry-run refusal drops the kept copy. (The phone half of this is gone: nobody is asked for a phone.) |
| 97 | **A guaranteed FedEx piñata that Paper moved to Priority after payment kept its paid fee**, and its rows still said "FedEx delivery". | Staff are emailed to refund that fee; the rows say "USPS Priority Mail". |
| 98 | Two piñatas to the same person, both moved by Paper, sent two identical emails. | One email per recipient (the key is the cart plus the address). |
| 99 | The Priority email went to buyers of piñatas being refunded, or cancelled in Paper. | Skipped for those. |
| 100 | The dry-run alert carried Paper's own error text, which could repeat a recipient's details. | Field and status only; the text stays in the server log. |
| 101 | The guaranteed-date box was still offered on a piñata going by Priority (the fee was not charged, but the buyer thought it was guaranteed). | Not offered on a Priority piñata. |
| — | The page asked for a phone that the server did not need when every FedEx piñata went by Priority. | Gone with the phone box. |

Not verifiable from here: whether Paper's shipping options table has a row that buys a
Priority label for a title starting "USPS Priority Mail". Live test 21 covers it.

### 8.5 Found and not fixed

Each of these is a real limit. None can charge a buyer wrongly.

1. **A cart Paper keeps refusing has no repair screen.** The builder cannot edit a paid
   piñata. If Paper refuses an order, either the cause is fixed (in Paper, or in this code)
   and staff press "Try again", or the piñatas are refunded. Staff are alerted at once.
   Since section 8.2 this should be rare: most of what Paper would refuse is caught before payment.
   What can still be refused afterwards is what only Paper knows: a body style it has never
   seen, or a reference it already holds.
2. **A refund that cannot finish cannot be abandoned from the staff page.** If Stripe
   permanently refuses a refund, the piñata stays "refund not finished" and the order stays
   on the attention list. It has to be settled in Stripe's dashboard.
3. **The refund email is sent once and not retried** if the mailer is down at that moment.
4. **If a label is voided after the buyer was emailed and never replaced**, the buyer is
   not told, and the old tracking link stays on their page.
5. **The earliest-delivery rule has a one-day grace** at checkout (existing behaviour, shared
   with the normal checkout). A cart started just before midnight and paid just after can
   ask Paper for a date one day sooner than the calendar now offers.
6. **Minimum-purchase codes are measured on the whole cart** (3.4). That is a choice, and it
   is more generous than Shopify. Say if you want it per piñata.
7. **The staff key is one shared key**, also used to sign the sign-in cookie. There are no
   per-person accounts, the name typed on a refund is not verified, and the only way to sign
   everyone out is to change the key.
8. **The private order link never expires**, and it is stored by Stripe as the address to
   return to after payment. Anyone with the link can see the buyer's email, recipients'
   names and cities, prices and tracking. Not street addresses.
9. **The receipt goes to whatever email the buyer typed**, unverified, as on most shops.
10. **Rate limits are per server and per visitor address** (an existing design in this
    app). The two new site-wide limits (tax look-ups, staff sign-in) are counted in the
    database; the others can be dodged by a determined visitor changing address.
11. **`lead_time_days` in the analytics event can be a day short** for orders paid late in
    the evening in winter. The same is true of the existing Shopify event it was copied
    from; I left them equal.
12. **Buyer-page leftovers:** "Last, First" names in a pasted list are still mis-read; a
    code used in the one-person journey is not carried into the group order; keyboard focus
    is lost after closing a piñata's editor; cancelling a just-duplicated piñata leaves an
    empty one to remove by hand.
13. **Two unrelated packages moved by a patch version** (`nanoid`, `source-map-js`) because
    the test tools need the newer ones. They are shared with the site's CSS tooling.
14. **A pre-existing weakness this feature inherits:** the price tier of a library design is
    decided from what the browser sends, so a doctored request can name a custom file as a
    library design. It exists in today's checkout too (the review documents list it). On
    this path the file must now at least be in the store's own folder.

## 9. What was not built, or not finished, and why

1. **Nothing has been tried against the real Stripe or the real Paper Next.** I was not
   allowed to call live services. The Stripe requests were checked field by field against
   Stripe's published specification (a copy of the relevant part is in
   `tests/fixtures/stripe-request-params.json`), and the Paper requests against every rule
   of Paper's contract document. That is not the same as a real call. Expect at least one
   small mismatch on first contact with Paper. Paper's dry run before each payment now
   catches most of that before anyone is charged (3.11).
2. **Address lists are read simply.** Paste and file upload both work, but the reader only
   understands one address per line (or one per spreadsheet row). It does not understand
   "Last, First" names, and it does not accept Excel files, only CSV or text.
3. **The hub's side of group orders**: revenue, channel, stock, COGS, review requests
   (section 5). Not in this repository, so not built.
4. **Abandoned-cart reminders** for group orders. Not built. It needs a decision about
   emailing people who typed an email but did not pay.
5. **A screen for the discount-use record.** The record exists in the database; there is no
   page for it.
6. **Partial refunds** (part of one piñata). Not built; the staff page refunds a whole
   piñata.
7. **How long paid orders' private data is kept.** Unpaid carts are deleted after 7 days.
   Paid ones are kept until someone decides otherwise.
8. **Lint.** Not configured in this repository; not added.
9. **Ad-platform purchase events** for group orders. Not built; the confirmation page is
   deliberately private. If you want Google/Meta to count these sales, it should be done
   from the server (no private data), and it needs your ad account details.
10. **The unused Shopify-order implementation is still in the code** (section 2). It is
    tested but dead. Deleting it is a 10-minute job if you are sure you will never want it.
11. **The daily sweep runs once a day** (the hosting plan's limit for scheduled jobs, as I
    understood it from the existing jobs). Faster recovery relies on Stripe repeating its
    message and on the buyer's page. If the plan allows hourly jobs, change one line in
    `vercel.json`.
12. **Paper's status is checked once a day.** "Held" and "cancelled in Paper" now show on the
    staff page (#79), but only after the daily check; Paper sends no message for them.
13. **Editing a paid order.** There is no screen to change a paid piñata (address, message,
    date). See 8.5, point 1.
14. **Per-person staff sign-in.** One shared key (8.5, point 7).
15. **The leftovers listed in 8.5** are known and not fixed.

## 10. Before you turn this on

**These live tests come first.** Nothing in this work has run against a real Stripe or a
real Paper Next. Do them in order, and do not switch the feature on for shoppers until every
one has passed. Everything up to "Going live" uses **Stripe test mode** and costs nothing.

**Set-up**

1. **Create the database** and run `npm run db:migrate` with `BUILDER_DATABASE_URL` set.
   It must end with "schema check … ok". Run it a second time; it must do the same. (The
   migration file was rewritten while the feature was built. If the database was ever
   created from an earlier copy, the schema check says so and what to do.)
2. **In Stripe, in test mode:** switch on Stripe Tax, set the origin address, add a
   registration for at least one state you collect in (say Texas) and leave at least one
   state unregistered. Create the webhook endpoint from 6.3 pointing at a **preview
   deployment**, not production. Put the test secret key and the endpoint's signing secret
   in that deployment's settings.
3. **Confirm the Stripe API version.** The code is pinned to `2026-09-30.endive`, which
   Stripe's own changelog lists (docs.stripe.com/changelog/endive), and its request fields
   were checked against Stripe's published specification. No call has ever been made to
   Stripe. The first real call (the "Price and tax" step) is the test. If Stripe answers that the
   version is unknown, set `STRIPE_API_VERSION` to the account's current version and repeat
   the happy path.
4. **Paper Next (a test or staging copy):** set it up as the last section of
   `docs/overnight/intake-orders.md` says, set `PAPER_INTAKE_URL`, `PAPER_INTAKE_SECRET` and
   `PAPER_NOTIFY_SECRET` on the preview deployment, and give Paper the notify address of
   that deployment. **The two sides were built separately and have never talked. The "Pay"
   step below is the first time they meet.** Read section 11 with whoever built Paper's side
   before then.
5. **Keep the test site apart from the real one.** A test payment on a preview site IS sent
   to whichever Paper that site points at, and would be made. Point the preview site at a
   test copy of Paper. If it must share the real Paper or the real Stripe account, set
   `MULTI_REF_PREFIX=MT` on it so its references cannot collide with real ones, and cancel
   its orders in Paper afterwards.
6. **Resend:** set `RESEND_API_KEY` and `MULTI_RECEIPT_FROM`; set `MULTI_STAFF_KEY` and
   `MULTI_ALERT_EMAIL`; set `MULTI_ADDRESS_CHECKOUT=on` **on the preview deployment only**.
   Open `/staff/multi`, sign in, and check the green box says "Switched on" with nothing
   listed as missing.

**The happy path**

7. **Price and tax.** On the preview site design a piñata, press "Send to several people",
   add three recipients: one in a registered state, one in an unregistered state, and a
   second in the registered state with an add-on. Check each card shows its own tax (zero
   for the unregistered state), that the per-recipient numbers add up to the total, and
   that the same piñata to one address costs the same on the normal checkout (before tax).
8. **Pay** with Stripe's test card `4242 4242 4242 4242`. Check, in this order:
   - Stripe's page shows one line per piñata and one "Sales tax" line, and the total equals
     the cart page's total;
   - you land on the confirmation page and within a few seconds every piñata reads
     "Order received";
   - **in Paper**: one order `MA-…` in `builder-multi` with three units, each with the right
     recipient, date, carrier, design and message, and the right ship day;
   - **no order appeared in Shopify**;
   - one receipt email arrived, with the right names and numbers;
   - in Stripe → Tax → Transactions there are three transactions referenced `MA-…-1/2/3`;
   - `/staff/multi` shows the order with nothing needing attention.
9. **Shipping.** In Paper, buy (test) labels for two units. Check one "shipped" email per
   unit arrives with a working tracking link, and the confirmation page shows the links.
   Then void one label in Paper before its message is delivered if you can arrange it, and
   check no email is sent for it.
10. **Refund.** On the staff page refund the unit that has **not** shipped: check Paper
   shows it cancelled, Stripe shows a refund of exactly that piñata's total, Stripe Tax
   shows a reversal, and the refund email arrives. Then try to refund a **shipped** unit:
   it must refuse until "Refund even if it has already shipped" is ticked.

**The unhappy paths** (each takes a minute; they are the reason this is safe)

11. **Paper down.** Take the Paper test copy offline (or set a wrong `PAPER_INTAKE_URL`
    host), pay for a cart. Check: the buyer still gets the receipt; the staff page says
    "PAID, NOT DELIVERED"; bring Paper back and press "Try again"; the order appears in
    Paper **once**.
12. **Wrong token.** Give `PAPER_INTAKE_SECRET` a wrong value and pay. The staff page must say
    "PAID, NOT DELIVERED" with Paper's answer, and the builder keeps retrying (a wrong token
    is a set-up problem, not a refusal). Restore the value and press "Try again".
13. **No webhook.** Disable the Stripe webhook endpoint, pay, and stay on the confirmation
    page: it must still turn to "Order received" (the page asks Stripe itself). Re-enable.
14. **Double pay.** Press Pay, come back with the browser's Back button, change a message,
    press Pay again. In Stripe the first payment page must show as expired. Pay the second.
    Exactly one payment, one order in Paper.
15. **Discount codes.** With the hub as it is today, any real Shopify code must be refused
    on the group page with "This code can't be used on a group order — use it when sending
    to one person", and must still work on the one-person checkout. Once the hub returns the
    fields in section 3.4, repeat with: a percentage code, a fixed-amount code, a
    free-delivery code, a code with a minimum, an expired code, a single-use code already
    used at Shopify, and a customer-specific code, and compare each with the table in 3.4.
    Also try a 100%-off code and a free-delivery code on their own: they send Stripe Tax a
    line of $0.00, which the stand-in accepts and the real Stripe has not been asked.
16. **A forged message.** `curl -X POST` anything to `/api/webhooks/stripe` and
    `/api/webhooks/paper` on the preview site. Both must refuse (400 and 401).
17. **The switch off.** Set `MULTI_ADDRESS_CHECKOUT` to nothing on the preview deployment.
    Check `/send` is "not found", step 4 of the journey shows the old corporate link, the
    normal checkout still works, and the order paid earlier is still visible on its
    confirmation link and on the staff page.
18. **One piñata.** On the group page, remove all but one piñata. Pay must be replaced by
    "Check out this piñata", which moves it to the one-person order and the regular Shopify
    checkout.
19. **A two-word body, Paper's catalog and its dry run.** Include a Pink Unicorn in a test
    order. Check Paper files it as `CUSTOM-PINK UNICORN`, body `PINK UNICORN`. With Paper's
    "Phone on a FedEx label" setting filled in, a FedEx order must go through with no phone
    asked anywhere. Clear that setting and wait five minutes: FedEx piñatas must show "FedEx
    delivery isn't available just now", and the alert address must get one email. Fill it in
    again.
    Switch Paper's intake off: pressing Pay must say nothing was charged, and no Stripe page
    may open. Remove a body from Paper's list (or offer one on the hub that Paper lacks): the
    cart must refuse it and the alert address must get one email.
20. **Cancelled or held in Paper.** In Paper, cancel one unit of a paid test order by hand.
    After the next daily check (or call `/api/cron/multi-sweep` by hand with the cron
    secret), the staff page must say "CANCELLED in Paper but NOT refunded" and the alert
    address gets an email.

21. **A PO box by FedEx.** In a test order, give one FedEx piñata a PO box address. A pop-up
    must open naming that recipient; Esc and a tap outside must not close it. Press "OK, ship
    by USPS Priority": the notice must stay beside the recipient, the price must not change,
    the receipt must carry the notice, and Paper must take it as USPS Priority and buy a
    Priority label (check its shipping options table has a row for "USPS Priority Mail").
    Change the address to another PO box: the pop-up must open again. Then have Paper switch a FedEx piñata by hand (or send its
    `unit.carrier_changed` notice): the buyer must get one email for that recipient.

**Going live**

22. Ask the accountant to confirm the tax codes (3.2, point 4) and that Stripe's
    registrations match Shopify's.
23. Decide what to do about hub revenue, stock and review requests for these orders
    (section 5) **before** real orders arrive, or accept that they will be missing.
24. Repeat the set-up steps with **live** Stripe keys and the real Paper on production, with
    the switch still off. Then switch it on, place one real order to yourself at two addresses,
    watch it through to delivery, and refund one of the two.
25. Keep `MULTI_ALERT_EMAIL` set. A paid order that Paper does not have is the failure that
    matters, and that email is how you hear about it without opening the staff page.

26. **After the hub branch `d876f0e` is deployed** (its catalog sends `bodyStyles[].sku`):
    check that the one-person checkout and a group order both still find their variants
    (a Pink Unicorn too), then delete the two fallbacks marked "DELETE once the live hub
    sends bodyStyles[].sku" (`LEGACY_SKU_SUFFIX` in `src/lib/order-core.ts`,
    `LEGACY_BODY_TOKEN` in `src/lib/embed.ts`) and the check in `tests/embed.test.mjs` that
    compares them.

## 11. Questions for whoever builds the Paper side

Paper's contract (`docs/overnight/intake-orders.md`) answered most of what I had to guess
earlier in the night. What it settled, as the builder now does it:

- The order's `reference` is `MA-<number>` (from 1001); each piñata's `unitRef` is
  `MA-<number>-<position>`. The `Idempotency-Key` is the builder's internal cart id.
- `placedAt` is the moment the payment was recorded. `buyer.name` is the name on the card as
  Stripe reports it, or the buyer's email if Stripe gives none.
- `priceCents` is the piñata with its add-ons and design upcharge, before discount.
  `shippingCents` is delivery before discount. `discountCents` is that piñata's share of the
  discount. Paper stores these for the record and does not add them up.
- `fillings` is a one-item list with the filling's name; `addOns` is a list of add-on names.
- Paper copies design files as it takes the order, so the builder's 90-day clean-up of
  custom design files is not a risk.
- Paper does not refuse a date it cannot meet; it ships on the first day it can. The builder
  offers only dates its own calendar allows.
- Cancelling a piñata twice is safe. After a refusal, a corrected order may be sent again
  under the same key.

**Three things still need a yes from the Paper side.** I have sent them to the session
coordinating this work.

1. **SKUs with a space.** The store's SKUs for two-word bodies contain a space
   (`CUSTOM-PINK UNICORN`). Paper's rule for `sku` does not allow a space. The builder sends
   a hyphen instead (`CUSTOM-PINK-UNICORN`) with `bodyStyle` "pink unicorn", relying on
   Paper's "compared ignoring case and punctuation". **If Paper does not read that as the
   Pink Unicorn it knows from Shopify orders, every two-word body in a group order will be
   refused after payment.** One-word bodies are not affected.
2. **Whose phone goes on a FedEx label.** The builder sends the buyer's. Paper may want the
   recipient's, which the cart does not collect.
3. **Which body styles Paper knows.** Paper refuses a body it has never seen. The builder
   cannot check that before payment. A list it could read would close the gap.

**What the Paper side said back** (relayed by the coordinating session; not yet in Paper's
document, so not yet built here):

- On 1: Paper will accept the store's real SKU with its space, and treats space, hyphen and
  capitals as the same when matching a body. What the builder sends today stays accepted.
- On 2: sending the buyer's number stays allowed. Paper will make the phone optional when it
  has a fallback number of its own, and will say which applies.
- On 3: Paper is adding a read-only list of the bodies and shipping titles it knows, and a
  "dry run" of the order call that stores nothing. The plan is for the builder to make that
  dry run just before charging, and refuse the cart with a plain message if Paper would
  refuse it.

**Paper's updated document then landed, and all three are built** (3.11): the store's real
SKU is sent, nobody is asked for a phone (Paper puts the company number on FedEx labels), and Paper's
catalog and dry run are checked before the payment page opens.

**One thing the document in this repository does not cover yet:** the `unit.carrier_changed`
notice for a FedEx piñata Paper moves to USPS Priority (3.10). The copy here still says
`unit.shipped` is Paper's only notice. Its body has since been agreed (relayed by the
coordinating session; Paper is documenting it): `event`, `eventId`, `reference`, `unitRef`
(may be null), `paperOrderNumber`, `paperUnitNumber`, `fromCarrier`, `toCarrier`,
`service`, `reason`, `reasonText`, `changedAt`. The builder reads exactly that and is tested
with it. It also catches the switch from Paper's status page each day. When Paper's final
document lands, check it against `handleCarrierChanged` in `src/lib/multi/paper-notice.ts`.

**Smaller things to know.**

4. Not sent, because the contract has no place for them: the library design code, the link
   to an editable design file, the "guaranteed date" flag as its own field (it is in the
   shipping title), the USPS arrival window, the storefront and A/B variant, analytics ids,
   a company name, and an inside image.
5. **FedEx on Saturdays.** Paper says it does not ask FedEx whether it delivers on a
   Saturday at that address for these orders (it does for Shopify orders). The builder
   offers the same dates as the normal checkout.
6. **A voided label after the buyer was emailed** is not announced by Paper, and the builder
   only notices at its daily check. If no new label follows, the buyer is not told.
7. **There is no way to tell Paper "this piñata was refunded but ships anyway"**, and no
   test flag on an order.
8. **The builder answers Paper's "shipped" message** with 200 when it has dealt with it and
   500 when Paper should send it again (it could not confirm the shipment with Paper).

## 12. Where things are

| What | Where |
|---|---|
| The rules shared with the existing checkout | `src/lib/order-core.ts` |
| Pricing a cart, tax, discounts | `src/lib/multi/quote.ts`, `tax.ts`, `discount.ts` |
| "Pay": saving the cart and opening Stripe's page | `src/lib/multi/checkout.ts` |
| Everything Stripe is asked | `src/lib/multi/stripe.ts` |
| Handling Stripe's messages | `src/lib/multi/webhook.ts`, `src/app/api/webhooks/stripe` |
| Finishing a paid cart | `src/lib/multi/settle.ts` |
| Handing it to Paper (and the unwired Shopify route) | `src/lib/multi/deliver.ts`, `paper.ts` |
| "Shipped" messages from Paper | `src/lib/multi/paper-notice.ts`, `src/app/api/webhooks/paper` |
| Refunds | `src/lib/multi/refund.ts` |
| Emails | `src/lib/multi/receipt.ts` |
| The daily sweep | `src/lib/multi/sweep.ts`, `src/app/api/cron/multi-sweep` |
| Buyer pages | `src/app/send`, `src/app/send/thanks` |
| Staff pages | `src/app/staff/multi`, `src/app/api/staff/multi` |
| The switch and settings | `src/lib/multi/config.ts` |
| Database | `migrations/0001_multi_address.sql`, `scripts/migrate.mjs` |
| Tests | `tests/multi/`, fakes in `tests/helpers/multi.ts` |
| Phase 3: the share and its routing | `src/lib/multi/single-share.ts`, `single-checkout.ts`, `single-compare.ts`, `src/app/api/multi/single-back` |
| Phase 3: the saved card and Paper's charges | `src/lib/multi/saved-card.ts`, `charge.ts` |
| The runbook rehearsal | `scripts/rehearsal/` (its README says how) |

## 13. Turn-on runbook

Follow this from top to bottom. Each numbered line is one action. **Nothing here has been
done.** Nothing was deployed or merged, and no live service was touched. Group orders go live
**after** the hub and Paper. Section 10's checks are folded into the smoke tests below.

Words used below:
- **Builder project**: the Vercel project that serves builder.pinatagrams.com, in the team
  `better-than-a-letter`. Its settings page is
  `https://vercel.com/better-than-a-letter/<project>/settings/environment-variables`, where
  `<project>` is the project's name in Vercel (probably `builder-pinatagrams`; check the
  team's project list at `https://vercel.com/better-than-a-letter`).
- **Paper project**: Paper Next's Vercel project, same team.
- **Redeploy**: on the project's **Deployments** page, open the newest deployment of that
  environment, press **⋯ → Redeploy**. A changed setting only takes effect after this.

### 13.1 Owner decisions still needed

Each has my recommendation and what happens if nobody answers.

| # | Question | Recommended | If not answered |
|---|---|---|---|
| D1 | A FedEx piñata to a PO box goes by USPS Priority. Keep charging the FedEx price? (yes / charge the USPS price / charge a Priority price you set) | **Yes**, keep the FedEx price (no price change in the middle of a cart; revisit once real Priority label costs are known) | The FedEx price is charged |
| D2 | No guaranteed-date fee on a piñata that goes by Priority? (yes / no, refuse the cart instead) | **Yes** | The fee is not charged |
| D3 | While Paper can't be reached, group checkout is closed (nothing charged). Keep that? (yes / no, take payment and send later) | **Yes** | Group checkout stays closed while Paper is down |
| D4 | Discount codes on group orders: switch them on at launch by setting `HUB_DISCOUNT_TOKEN` on both the hub and the builder (13.5, steps 4c–4d)? (yes / launch without codes) | **Yes.** The hub now states each code's limits (3.4). Codes limited to some customers or products, and once-per-customer codes the hub can't check (older than 59 days, unless its Shopify app has `read_all_orders`), are refused on group orders with a plain message | **Settled (16.6):** the builder's token is now required for group orders, so it is yes |
| D5 | How long to keep paid group orders' recipient names, addresses and messages? (1 year / 2 years / keep) | **2 years**, then a person deletes them (no automatic deletion is built) | Kept with no end date |
| D6 | Turn off slow payment methods (bank debits, bank transfers) for this checkout? (yes / no) | **Yes** | They stay on; a late payment is flagged for staff |
| D7 | Go live while the hub's revenue, COGS and review emails don't count group orders (section 5)? Stock **is** counted once both the hub and Paper have their units link switched on (13.5, steps 4a–4b). (yes / wait for the hub) | **Yes for a soft launch**; the rest of the hub work follows | Nothing blocks launch; revenue, COGS and review emails for group orders are simply missing |
| D8 | Which email address gets the daily "needs a person" alerts? (pick one) | A shared inbox that someone reads daily | No alerts are sent (`MULTI_ALERT_EMAIL` empty) |
| D9 | Are the Stripe Tax product codes right for a candy-filled piñata (3.2)? (yes / accountant gives codes) | **Ask the accountant** before going live | Stripe's general goods code is used |

### 13.2 Accounts and services

1. **Vercel**: the builder project and the Paper project, team `better-than-a-letter`.
   Nothing new to create.
2. **Database (new)**: open `https://console.neon.tech/app/projects`, press **New project**,
   name it `builder` (region nearest the Vercel functions, usually US East). Its SQL editor is
   then `https://console.neon.tech/app/projects/<project-id>/sql-editor`.
3. **Database for previews**: in that Neon project open **Branches**, press **Create
   branch**, name it `preview`. Previews use this branch's connection string, never the main
   one.
4. **Stripe, Tax**: open `https://dashboard.stripe.com/settings/tax` (with **Test mode** on
   for the preview; again with it off at 13.5 step 18). Switch Stripe Tax on,
   set the origin address (the workshop), and add a registration for each state where
   Shopify collects tax today (copy Shopify's list: Shopify admin → **Settings → Taxes and
   duties**).
5. **Stripe, payment methods (D6)**: open `https://dashboard.stripe.com/settings/payment_methods`
   and switch off ACH Direct Debit and bank transfers.
6. **Stripe, test webhook**: open `https://dashboard.stripe.com/test/webhooks`, press **Add
   endpoint**, URL `https://<preview-address>/api/webhooks/stripe` (the preview deployment
   from 13.5, step 9), and select these events: `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `checkout.session.expired`, `charge.refunded`, `refund.updated`, `refund.failed`,
   `charge.dispute.created`. Press **Add endpoint**, then **Reveal** the signing secret
   (this is the preview's `STRIPE_WEBHOOK_SECRET`).
7. **Stripe, live webhook** (only at 13.5, step 19): open
   `https://dashboard.stripe.com/webhooks`, press **Add endpoint**, URL
   `https://builder.pinatagrams.com/api/webhooks/stripe`, same eight events, and reveal its
   signing secret (production's `STRIPE_WEBHOOK_SECRET`).
8. **Stripe, keys**: the test secret key at `https://dashboard.stripe.com/test/apikeys`, the
   live secret key at `https://dashboard.stripe.com/apikeys`.
9. **Resend**: open `https://resend.com/domains` and check `pinatagrams.com` (or the domain
   you send from) shows **Verified**. Then open `https://resend.com/api-keys` and create a key
   named `builder group orders` with **Sending access**.
10. **Shopify**: nothing to change. Check that the Custom Built product still has a variant
    for every body (SKUs `CUSTOM-…`): Shopify admin → **Products** → the Custom Built
    product → **Variants**. The hub's test pins the same list.
11. **The hub**: nothing to set in the builder. The hub must be deployed first (13.5).

### 13.3 Environment variables (builder project)

Set at `https://vercel.com/better-than-a-letter/<project>/settings/environment-variables`.
**No values are written here.** "Preview" means the Preview environment, used for the tests in
13.5. "Production" means builder.pinatagrams.com.

| Name | Preview | Production | Where the value comes from | Secret? |
|---|---|---|---|---|
| `BUILDER_DATABASE_URL` | yes | yes | Neon → the project (Preview: the `preview` branch) → **Connect** → the **pooled** connection string | **Secret** |
| `STRIPE_SECRET_KEY` | yes (test key) | yes (live key) | 13.2 step 8 | **Secret** |
| `STRIPE_WEBHOOK_SECRET` | yes (test endpoint's) | yes (live endpoint's) | 13.2 steps 6 and 7 | **Secret** |
| `PAPER_INTAKE_URL` | yes | yes | Paper's address, with no path (e.g. its production domain) | no |
| `PAPER_INTAKE_SECRET` | yes | yes | Make it once: run `openssl rand -hex 32` on any computer. The **same value** goes in Paper's `PAPER_INTAKE_ORDERS_TOKEN` | **Secret** |
| `PAPER_NOTIFY_SECRET` | yes | yes | Make a second one the same way. The same value goes in Paper's `PAPER_NOTIFY_SECRET_BUILDER_MULTI` | **Secret** |
| `RESEND_API_KEY` | yes | yes | 13.2 step 9 | **Secret** |
| `MULTI_RECEIPT_FROM` | yes | yes | An address on the verified domain, e.g. "Piñatagrams <orders@…>" | no |
| `MULTI_RECEIPT_REPLY_TO` | yes | yes | Where buyers' replies go: a mailbox a person reads (the receipt says "reply to fix a mistake") | no |
| `MULTI_BUSINESS_ADDRESS` | yes | yes | The business's postal address, as it should appear under "Better Than A Letter LLC" in every email's footer | no |
| `MULTI_STAFF_KEY` | yes | yes | A passphrase of 12+ characters for the staff page; make a different one per environment | **Secret** |
| `MULTI_ALERT_EMAIL` | yes | yes | D8 | no |
| `HUB_DISCOUNT_TOKEN` | yes | yes | The same value as the **hub's** `HUB_DISCOUNT_TOKEN` (made at 13.5, step 4c) | **Secret** |
| `PAPER_MARKETING_OPT_IN` | `on` once Paper takes the field | same | 13.7, step R1 | no |
| `ASK_EMAIL_BEFORE_CHECKOUT` | `on` to test | `on` at 13.7, step R3 | Owner decision D13 | no |
| `META_CAPI` / `META_CAPI_TOKEN` | not needed (only live payments are reported) | 13.7, steps R5–R6 | Meta Events Manager | token: **Secret** |
| `META_TEST_EVENT_CODE` | — | only during smoke test R | Meta Events Manager → Test events | no |
| `GOOGLE_ADS_CONVERSIONS`, `GOOGLE_ADS_CUSTOMER_ID`, `GOOGLE_ADS_LOGIN_CUSTOMER_ID` (if a manager account), `GOOGLE_ADS_CONVERSION_ACTION_ID`, `GOOGLE_ADS_DEVELOPER_TOKEN`, `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_REFRESH_TOKEN` | not needed | 13.7, steps R7–R12 | Google Ads and Google Cloud | developer token, client secret, refresh token: **Secret** |
| `CONVERSIONS_EMAIL` | — | `all` only if D10 says so | Owner decision D10 | no |
| `MULTI_REF_PREFIX` | **yes: `MT`** | leave unset (`MA`) | Preview must use other letters, or its order numbers collide with production's in Paper and Stripe Tax | no |
| `MULTI_TAX_CODE_PRODUCT`, `MULTI_TAX_CODE_SHIPPING` | only if D9 gave codes | same | The accountant | no |
| `CRON_SECRET` | already set | already set | Unchanged | **Secret** |
| `MULTI_ADDRESS_CHECKOUT` | **`on`** at 13.5 step 9 | **`on`** only at 13.5 step 24 | The switch | no |

Not needed: `STRIPE_API_VERSION`, `MULTI_TAX_PREVIEWS_PER_HOUR`, `MULTI_ART_CDN_PREFIX`
(leave unset). No Shopify credentials are needed by this feature.

**Paper project** (its own settings page, same form of link): `PAPER_INTAKE_ORDERS_TOKEN` and
`PAPER_NOTIFY_SECRET_BUILDER_MULTI`, the same two values as above, Production and Preview.
Both are secrets. Also `HUB_PAPER_UNITS_TOKEN` (secret), whose value equals the **hub**
project's `PAPER_HUB_TOKEN`: the link that lets the hub count stock for group orders
(13.5, steps 4a–4b). The builder itself needs neither.

### 13.4 Database changes

Builder: **one file, `migrations/0001_multi_address.sql`.** It does **not** run on deploy.
Run it by hand, once per database (the `preview` branch, then the main branch). Two ways:

- **Paste-ready**: open the file in GitHub, copy all of it, open
  `https://console.neon.tech/app/projects/<project-id>/sql-editor`, choose the branch at the
  top, paste and press **Run**. It only creates new tables and one sequence, and is safe to
  run twice.
- **Or** from a computer with this repository: `BUILDER_DATABASE_URL=<that branch's string>
  npm run db:migrate`. This also checks the columns afterwards and must end with
  "schema check … ok".

Paper: its own migration `drizzle/0030_intake_orders.sql` (the copy of Paper's contract in this repository still says `0032`; Paper's branch has `0030`), applied by the Paper side
(`docs/overnight/intake-orders.md`, "Setting it up"). The hub: whatever its branch says.

### 13.5 Order of operations

**Stage 1: the hub and Paper first (the builder is untouched)**

1. Deploy the hub branch that adds `sku` and `inventory` to the catalog (`d876f0e`), **and the
   discount look-up by POST (`f7c7375`)**. The builder now asks the hub about codes by POST;
   before the hub has it, every group-order code is refused (fails closed).
2. Open `<hub address>/api/public/catalog` (the hub's address is the builder's
   `NEXT_PUBLIC_HUB_URL` setting) and check every `bodyStyles` entry has a `sku` starting
   `CUSTOM-`.
3. Deploy Paper with the intake work and apply its migration (Paper's own steps).
4. Make the two secrets (13.3) and set them in the Paper project, Production and Preview.
   Redeploy Paper.
4a. Make a third secret the same way (`openssl rand -hex 32`). In the **hub's** Vercel
   project, set `PAPER_HUB_TOKEN` to it (Production). Redeploy the hub. (This switches on the
   hub's stock count for group orders.)
4b. In the **Paper** project, set `HUB_PAPER_UNITS_TOKEN` to the **same value** (Production).
   Redeploy Paper.
4c. (D4) Make a fourth secret the same way. In the **hub's** Vercel project, set
   `HUB_DISCOUNT_TOKEN` to it (Production and Preview). Redeploy the hub. (The hub's own
   runbook calls this its step 5.)
4d. Keep that value for the builder's `HUB_DISCOUNT_TOKEN` (13.3); it is set with the
   builder's other settings at step 9 (Preview) and step 15 (Production).
5. In Paper: **Settings → Buying labels → "Phone on a FedEx label when the recipient has
   none"**: enter the company's phone number. (Without it, FedEx labels carry no company
   number, and the staff alert address gets a daily reminder.)
6. In Paper: **Settings → Shipping options**: check there is a row whose title starts "USPS
   Priority Mail" that buys a Priority label. Add one if not.
7. Leave Paper's **Settings → Orders from other apps** switched **off** for now.

**Stage 2: the builder on a preview (Stripe test mode)**

8. Do 13.2 steps 2–4 (Stripe Tax in **test mode**), 8 (test key) and 9, and 13.4 for the
   `preview` branch.
9. Merge nothing yet. In the builder project, set every **Preview** row of 13.3, with
   `MULTI_ADDRESS_CHECKOUT` = `on` and `MULTI_REF_PREFIX` = `MT`. Push or redeploy this branch
   (`claude/affectionate-volta-0ef7yg`) so a preview deployment exists, and note its address.
10. Finish 13.2 step 6 with that address. Put the signing secret in the Preview
    `STRIPE_WEBHOOK_SECRET`. Redeploy the preview.
11. In Paper: **Settings → Orders from other apps**: save the notify address
    `https://<preview-address>/api/webhooks/paper`, then switch the feature **on**.
12. Smoke test A (13.6).

**Stage 3: production with the switch off**

13. Owner answers D1–D9.
14. Run 13.4 on the **main** Neon branch.
15. Set every **Production** row of 13.3 **except** `MULTI_ADDRESS_CHECKOUT` (leave it
    unset) and `STRIPE_WEBHOOK_SECRET` (next step).
16. Merge the branch into `main` (a person does this; the build deploys production).
17. Smoke test B (13.6): the switch is off, so nothing must have changed for shoppers.

**Stage 4: live**

18. Do 13.2 step 5 (D6) and check the live Stripe Tax registrations match Shopify's.
19. Do 13.2 step 7 and put the live signing secret in the Production
    `STRIPE_WEBHOOK_SECRET`.
20. In Paper: **Settings → Orders from other apps**: change the notify address to
    `https://builder.pinatagrams.com/api/webhooks/paper`.
21. In Paper: **Settings → Buying labels**: check real label buying is allowed.
22. Redeploy builder production.
23. Open `https://builder.pinatagrams.com/staff/multi`, sign in with the staff key. The page
    must list **no missing settings**.
24. Set Production `MULTI_ADDRESS_CHECKOUT` = `on`.
25. Redeploy builder production.
26. Smoke test C (13.6).
27. After a week with no surprises: delete the two old SKU fallbacks (section 10, item 26).

### 13.6 Smoke tests and rollback

**Smoke test A: preview, Stripe test mode (after step 12)**

1. On the preview address, design a piñata, and on the last step choose **"Sending to
   several people?"**.
2. On `/send`, add a second piñata, give it a PO box address, and check the pop-up opens and
   names that person. Press **OK, ship by USPS Priority**.
3. Type a current discount code that is for everyone and every product: it must show its
   saving. (A code limited to some customers or products must say it can't be used on a
   group order.)
3a. Pay with Stripe's test card `4242 4242 4242 4242`.
4. Check: the confirmation page shows both piñatas, the receipt email arrives (with the
   Priority line), and the staff page shows the order **sent to Paper** with order number
   starting `MT-`.
5. In Paper, find the `MT-` order: two piñatas, one FedEx and one USPS Priority.
6. On the staff page, refund **both** piñatas. Check the refund email arrives, Stripe (test)
   shows the refunds, and **Paper shows both piñatas cancelled**. (A preview is not
   production, so a test payment *is* sent to Paper. Cancel it straight away.)
7. Rollback for stage 2: in Paper, switch **Orders from other apps** off. Remove the Preview
   `MULTI_ADDRESS_CHECKOUT` and redeploy the preview.

**Smoke test B: production, switch off (after step 17)**

1. Open `https://builder.pinatagrams.com/send`: it must say "not found".
2. Place a normal one-person order through Shopify checkout as today (and cancel it in
   Shopify if you don't want it). It must behave exactly as before.
3. Rollback for stage 3: revert the merge on `main` (a person does this), or leave it
   merged. With the switch off, shoppers see nothing new.

**Smoke test C: production, live (after step 26), one real low-value order**

1. Order two of the cheapest piñatas to two of your own addresses (FedEx is fine for both),
   with a real card.
2. Check: Stripe (live) shows the payment with tax; the receipt arrives; the staff page shows
   **sent to Paper** with an `MA-` number; Paper shows the order, two piñatas, the right
   ship days.
3. Refund **one** piñata from the staff page. Check: the refund in Stripe, the refund email,
   and that piñata cancelled in Paper. The other must still be scheduled.
4. Let the other one ship. Check the "shipped" email arrives with its tracking number.
   Check the hub's stock for that body went down by one.
5. **Rollback for stage 4, in order of strength:**
   - Shoppers off, paid orders still finished: remove Production `MULTI_ADDRESS_CHECKOUT`,
     redeploy. `/send` becomes "not found"; orders already paid are still sent, shipped,
     emailed and refundable.
   - Stop sending to Paper as well: in Paper, switch **Orders from other apps** off. Paid
     orders then wait (the staff page shows them) and go when it is back on.
   - Everything off: also remove `BUILDER_DATABASE_URL` and `STRIPE_SECRET_KEY`, and
     redeploy. **Only once no paid order is still open**, or those orders stop being
     finished.

### 13.7 Round 2: set-up, smoke tests and rollback

Every round-2 feature is off until its switch is set. Do these after 13.5, in any order.
Each setting is in the builder project's settings
(`https://vercel.com/better-than-a-letter/<project>/settings/environment-variables`),
Production, followed by a redeploy.

**Marketing opt-in to Paper (14.1)**

- R1. Paper takes `buyer.marketingOptIn` from paper-next commit `f2a679c` on, which needs
  Paper's migration `0036` applied. **Only once Paper is deployed with both** (an older
  Paper refuses the field with a 400): set `PAPER_MARKETING_OPT_IN` = `on` and redeploy.
  Carts paid before that never carry the field (the choice is saved at Pay), so the moment
  you switch doesn't matter.
- Smoke test: place a group order with the box ticked; in Paper, its order shows the buyer
  opted in. Rollback: remove the setting and redeploy. Paper then gets no opt-in field; the
  box is still asked and saved.

**Email before the Shopify checkout (14.2)**

- R2. On a preview deployment, set `ASK_EMAIL_BEFORE_CHECKOUT` = `on`, design a piñata to
  the last step, type an email, press Checkout: Shopify's checkout must show it filled in.
  Leave it empty: checkout must still open.
- R3. Set it on Production and redeploy (owner decision D13). Rollback: remove it and
  redeploy; the field disappears.

**Meta Conversions API (14.3)**

- R4. Owner decision D10 (whose email goes, hashed).
- R5. Open Meta Events Manager (`https://business.facebook.com/events_manager2`), choose
  the site's pixel, open **Settings**, and under **Conversions API** press **Generate access
  token**. Copy it into Production `META_CAPI_TOKEN` (a secret).
- R6. In Events Manager open **Test events**, copy the test code into Production
  `META_TEST_EVENT_CODE`, set `META_CAPI` = `on`, redeploy.
- Smoke test (with 13.6, smoke test C's real order): within a few minutes the Purchase shows
  under **Test events**, with the order's value and reference. Then **remove**
  `META_TEST_EVENT_CODE` and redeploy, or real events keep going to the test view only.
  Rollback: remove `META_CAPI` and redeploy.

**Google Ads conversion upload (14.3)**

- R7. In Google Ads (`https://ads.google.com/aw/conversions`) press **+ New conversion
  action** → **Import** → **Other data sources or CRMs** → **Track conversions from clicks**.
  Name it "Builder group order", category **Purchase**, value **Use different values for each
  conversion**, count **Every**. Note its id (the `ctId=` number in the address when you
  open it) for `GOOGLE_ADS_CONVERSION_ACTION_ID`. The 10-digit account number at the top
  right is `GOOGLE_ADS_CUSTOMER_ID`.
- R8. In **Goals → Conversions → Settings**, switch on **Enhanced conversions for leads**
  (needed for the hashed email to be used).
- R9. The developer token: in a Google Ads **manager** account, open **Tools → API Center**
  (`https://ads.google.com/aw/apicenter`) and apply. "Basic access" approval can take a few
  days. Put it in `GOOGLE_ADS_DEVELOPER_TOKEN` (a secret). If the account is reached
  through that manager account, its number goes in `GOOGLE_ADS_LOGIN_CUSTOMER_ID`.
- R10. In Google Cloud, enable the Google Ads API
  (`https://console.cloud.google.com/apis/library/googleads.googleapis.com`) and create an
  **OAuth client ID** of type **Web application**
  (`https://console.cloud.google.com/apis/credentials`) with the redirect address
  `https://developers.google.com/oauthplayground`. Copy its id and secret into
  `GOOGLE_ADS_CLIENT_ID` and `GOOGLE_ADS_CLIENT_SECRET` (a secret).
- R11. Open the OAuth Playground (`https://developers.google.com/oauthplayground`), click
  the gear, tick **Use your own OAuth credentials**, paste the client id and secret, enter
  the scope `https://www.googleapis.com/auth/adwords`, sign in as a user of the Google Ads
  account, and exchange the code. Copy the **refresh token** into
  `GOOGLE_ADS_REFRESH_TOKEN` (a secret).
- R12. Check the Google Ads API's current version at
  `https://developers.google.com/google-ads/api/docs/release-notes`. If `v22` (the code's
  default) is no longer served, set `GOOGLE_ADS_API_VERSION` to a current one. Set
  `GOOGLE_ADS_CONVERSIONS` = `on`, redeploy.
- Smoke test (with 13.6, smoke test C): a few hours later, **Goals → Conversions →
  Uploads** lists the upload with no errors, and the order's reference as its order id. A
  buyer who arrived without an ad click and did not tick the opt-in is **skipped** (nothing
  to match). Rollback: remove `GOOGLE_ADS_CONVERSIONS` and redeploy.

**Refunds from Paper (14.4)**

- R13. Nothing to set in the builder: it answers on its existing Paper address. In Paper,
  switch on its refund button for the `builder-multi` channel (Paper's own setting).
- Smoke test (preview, Stripe test mode, during 13.6 smoke test A): on the test order's page
  in Paper, refund one piñata. Paper must show **refunded** with a Stripe refund id; Stripe
  (test) shows the refund; the buyer gets the refund email; the builder's staff page says
  "Refunded at Paper's request". Press it again: Paper must show **already refunded**, and
  Stripe must show no second refund. Rollback: switch Paper's refund button off.

## 14. Round 2 (2026-12-09)

The coordinating session's round 2, built against the agreed contracts
(`docs/overnight/round-2.md`, a copy of admin.btal `docs/contracts/round-2.md`). The builder
owns section D and the builder's side of section C. **Everything is off until its switch or
keys are set**, and with all of them off the builder does what it did before round 2.

### 14.1 Marketing opt-in on the group checkout

**Today / after merge.** Not asked.

**Switch on (the group checkout is on).** `/send` shows, under the email: "Email me
Piñatagrams news and offers. (You can unsubscribe at any time.)", **unticked**. The answer
is saved on the order (`marketing_opt_in`). A change makes a new payment page, like any
other change. It goes to Paper as `buyer.marketingOptIn` (`true` or `false`; left out for an
order from before it was asked, which Paper reads as "did not say") **only once
`PAPER_MARKETING_OPT_IN` = `on`**. Paper has confirmed its intake will take the field, but: Paper
refuses any field it doesn't know, so sending it early would make Paper refuse every
order. The builder's copy of Paper's rules accepts the field. Who then emails these buyers,
and from which list, is Paper's and the hub's (contract A, `buyer.marketingOptIn`).

### 14.2 The buyer's email before the Shopify checkout

**Today / after merge, switch off.** The one-person journey asks for no email (removed
2026-11-10); Shopify's payment page asks.

**`ASK_EMAIL_BEFORE_CHECKOUT` = `on`.** The journey's last step shows one optional field,
"Your email", under the order. It is kept with the order choices the journey already saves,
and sent to checkout, which already pre-fills Shopify's checkout with it. **It never stops
a checkout**: left empty, or mistyped (the field says so), it is simply not sent. With the
switch off, the page's data and markup are exactly as before (tested). Not covered: the
older v1 journey (`/cart`), which only the v1 flow still uses.

### 14.3 Server-side purchase conversions for group orders

**Today.** Shopify's checkout reports Shopify purchases to Meta and Google. **Group orders,
paid on Stripe, are reported to neither**: they never reach Shopify, and their confirmation
page deliberately loads no pixel.

**With the switches and keys set** (`src/lib/multi/conversions.ts`), each paid group order
is reported once per platform, after payment, from the server, for **real payments on the
production site only**:

- **Meta Conversions API**: a `Purchase` to the site's own pixel, with the value, the
  order's reference, the number of piñatas, Meta's own browser ids (`_fbp`, `_fbc`
  cookies), and the buyer's IP address and browser at Pay. Those last two are kept only
  while this switch is on, and Meta requires them unhashed. Its `event_id` is
  `purchase.<cart id>`. Meta drops a repeat with the same id, and any future browser
  Purchase for the same order must use the same id (`purchaseEventId`).
- **Google Ads**: a click conversion uploaded to one conversion action, with the value,
  the order's reference as its order id (Google drops a repeat), and the ad click id from
  Google's own `_gcl_aw` cookie. Google's consent field says `GRANTED` only for buyers who
  ticked the opt-in. With neither a click id nor an email it may use, the upload is
  **skipped**, since there is nothing to match.
- **The buyer's email** goes only SHA-256 hashed, as both platforms require, and **only for
  buyers who ticked the marketing opt-in**, unless `CONVERSIONS_EMAIL` = `all` (owner
  decision D10). Nothing about any recipient is sent.
- A platform that fails is marked `failed` and tried again on the next pass. The staff
  page's log shows `conversion_meta_sent` and the others.
- **Not done:** refunds are not reported back to either platform. Google's "conversion
  adjustments" could do it later.

**What I could not check:** the Meta Graph API version (`v24.0`) and the Google Ads API
version (`v22`) are my best knowledge, and both can be changed by a setting (13.7, R12).
Neither platform was called.

### 14.4 Refunds started in Paper (contract C)

Paper's staff refund a piñata from Paper's order page. Paper sends a signed
`unit.refund_requested` to the builder's existing Paper address (the same signature as its
shipped notices). The builder then:

- refunds that piñata through Stripe **with the staff page's own refund code**. It is
  resumable, and the same Stripe key per piñata means it can't refund twice. It also
  reverses the piñata's Stripe Tax record and sends the buyer the usual refund email;
- **does not cancel anything at Paper**. Paper cancels it itself if its staff chose "cancel
  and refund". The piñata is marked so the daily sweep doesn't cancel it either, and the
  staff page says "Refunded at Paper's request";
- answers:
  - `200 { "result": "refunded", "refundId", "amountCents" }`;
  - `200 { "result": "already_refunded", … }`, with the first answer's refund id and amount,
    when Paper sends the same `eventId` again (its "Ask again" button resends the same bytes).
    A repeated `eventId` never refunds twice;
  - `422 { "error" }` (one sentence of at most 300 characters, shown to Paper's staff): no
    such piñata; more than was paid, **counting an earlier refund** (from Paper or the
    builder's staff page); **part of a piñata** (whole piñatas only for now, owner decision
    D11); a payment the bank disputes; or one more than 180 days old;
  - `503 { "error" }`: it couldn't finish just now (someone else is refunding it, Stripe
    didn't answer), so ask again.

  If the money went back but a later step (the tax record) stopped, Paper hears `refunded`,
  and the staff page shows the rest to finish.

This follows Paper's final contract (paper-next `docs/channel-refunds.md`, commit
`3505cef`). Paper also sends `cancelsUnit`, which the builder ignores: Paper cancels the
piñata itself after the answer.

### 14.5 Owner decisions from round 2

| # | Question | Recommended | If not answered |
|---|---|---|---|
| D10 | Send each buyer's **hashed** email with purchase conversions, or only for buyers who ticked the opt-in? (all / opted-in only) | **Opted-in only** until your privacy policy says purchases are shared with ad platforms; then "all" improves matching | Opted-in only |
| D11 | Partial refunds from Paper (part of a piñata)? (later / now) | **Later** (the Paper session agrees; nothing changes on Paper's side if they are added): whole piñatas cover damaged or lost gifts; a part needs the tax record split, which isn't built | Paper's request for part of a piñata is refused with a plain message; staff refund in Stripe by hand |
| D12 | The opt-in wording: "Email me Piñatagrams news and offers. (You can unsubscribe at any time.)" (keep / give other words) | **Keep** | Kept |
| D13 | The email on the one-person journey: optional (as built) or required? | **Optional**: Shopify asks again at payment | Optional; and the field stays off until `ASK_EMAIL_BEFORE_CHECKOUT` is set |
| D14 | Refunds Paper asks for on payments older than 180 days: refuse (as built), or try anyway? | **Refuse**; staff refund old payments in Stripe by hand | Refused with a plain message |

### 14.6 Round 2 check results and review

Checks, after the fixes below: typecheck 0 errors; 58 of 58 source checks and 389 of 389
tests in 31 files pass; the production build passes. Nothing was called live: Meta,
Google, Stripe, Paper and the hub are stand-ins in the tests.

### 14.7 The round-2 review

A fresh reviewer read the round-2 diff against the contracts. It confirmed six findings.
Five are fixed; one is agreed with Paper as it is.

| # | What was wrong | What was done |
|---|---|---|
| 102 | **Two Paper refund requests for the same piñata at once could both be answered "refunded" for one Stripe refund.** The one that lost the claim kept its record and, on Ask again, counted as the owner (Paper would then report the refund to the hub twice). | The request that claims a refund is recorded on the piñata in the same database update as the claim (`refund_event_id`); only that request is ever told "refunded" / "already_refunded". Any other gets 422. |
| 103 | Paper's partial refunds (`includesShipping: false`, or any amount below the piñata's total) are always refused, which contract C's list of refusals doesn't name. | **Agreed with the Paper session as it is** ("whole piñatas only is fine for now"; its staff see the 422 sentence). Owner decision D11. |
| 104 | Switching `PAPER_MARKETING_OPT_IN` while a cart was waiting to go to Paper would change the bytes of its next try, and Paper would refuse the order. | Decided at Pay and saved on the cart (`send_opt_in`); every try sends the same bytes whatever the switch says later. |
| 105 | On a database made from an older copy of the migration, the two new conversion columns had no check rule; a comment sat on the wrong line. | The rules are added by the migration either way (tested on a fresh database; the rest of the migration is safe to run twice). |
| 106 | **The optional email could still stop the one-person checkout**: an address over 120 characters, or one with two dots in a row, would be refused by checkout. | Never sent: the field takes 120 characters at most, such an address is left out, and if checkout still won't take the email, the same checkout is tried once without it. |
| 107 | A purchase conversion that failed, or a send cut off part-way, was never tried again once the cart was otherwise finished; and Google answering "already counted" on a retry would have been marked failed. | The daily sweep tries failed or cut-off conversions again, within the week Meta still takes an event; Google's "already exists" counts as sent. |

Checked and found fine by the reviewer:
- **Signature:** checked before anything else; a repeated request is answered the same way.
- **No double refund:** a refund can't be paid twice (the claim and lease, Stripe's own key per piñata, the look-up of existing refunds).
- **Paper's cancelling:** `paper_decides` keeps the builder from ever cancelling at Paper.
- **Conversions:** only for live payments, once each; the email only hashed, and only with the opt-in.
- **Where the data goes:** the IP and browser go only to Meta, and only while its switch is on.
- **Existing carts:** the opt-in leaves old carts resumable.
- **The email switch off:** the journey is unchanged.

## 15. Phase 3 (2026-12-09): single piñatas on Stripe, gradually

The roadmap step the owner approved: "move single piñatas to Stripe gradually". Built
switched off. Three features, each with its own switch, and a rehearsal of the runbook.

### 15.1 What was built

**A share of single-piñata carts pays on Stripe** (`SINGLE_STRIPE_SHARE`). When a buyer
presses Checkout on a cart of exactly one piñata, a share of visitors goes through the group
order's Stripe path as an order of one, instead of Shopify's checkout: Stripe's payment page,
Paper's intake (`builder-multi` channel, `MA-` reference, one unit), the builder's receipt,
shipped and refund emails, discount codes (3.4 rules), refunds from the staff page and from
Paper, and the server-side conversions (14.3) when those are on.

- **Who goes:** each visitor draws a number from 0 to 9999 once, kept in a cookie
  (`pg_pay_draw`, 180 days). The visitor is on Stripe while the number is below the share
  (5% = below 500). So the assignment is sticky, and raising the share from 5% to 10% keeps
  everyone already on Stripe there and adds the next 5%.
- **Recorded:** on the cart (`kind = 'single'`, `pay_draw`), in analytics (`pay_path` on
  the browser's `checkout_succeeded` event and on the paid event; Shopify orders carry the
  order attributes `_payPath`, `_payAssigned`, `_payCheckout`, which the existing
  `orders/paid` → PostHog relay passes on as `pay_path`/`pay_assigned`), and one row per
  single-piñata checkout in a new table, `builder_pay_checkouts`, for the comparison (15.3).
- **Kill switch:** the staff page's **Send every single piñata to Shopify now** button
  (`https://builder.pinatagrams.com/staff/multi`) works from the next checkout, with no
  redeploy. `SINGLE_STRIPE_KILL=on` does the same with a redeploy. Either way the checkout
  is then exactly today's: no cookie, no attribute, no database read. If the database can't
  be read, everyone goes to Shopify.
- **What goes to Shopify instead**, whatever the draw says (recorded with the reason):
  a cart of more than one piñata or more than one of a piñata (not part of the test at all);
  a buyer who backed out of Stripe's page in the last day (Stripe's page says: "Paying with a
  gift card, Shop Pay or PayPal? Use the back arrow at the top of this page: your cart is
  kept, and your next checkout opens our usual payment page."); a discount code with no email
  yet ("once per customer" needs the email before payment); a code the Stripe path doesn't
  take (Shopify may: automatic discounts, restricted codes, 4.4); FedEx to a PO box or
  military address (the Stripe path would switch it to USPS Priority, which needs the
  buyer's OK in a pop-up the one-piñata page doesn't have); Paper's catalog or dry run, the
  sales-tax look-up or the design file not answering; replacing an unpaid Shopify checkout;
  an emailed-invoice request; any error on the Stripe path.
- **Shopify gift cards** can't be detected before payment (they are typed on Shopify's
  page). The back arrow is the way out, as above.
- **The buyer's email:** the one-piñata page doesn't ask for one (unless
  `ASK_EMAIL_BEFORE_CHECKOUT` is on, 14.2), so Stripe's page asks, and the builder takes it
  from the payment. A payment that somehow arrives with no email is held for a person.
- **The page's pending order** (the "waiting for payment" banner) works as for a Shopify
  draft: its id is `stripe:<the cart's private token>`, and `/api/order-status` answers
  open / paid / gone for it. Changing the order closes the earlier Stripe page first.

**The card saved for later changes** (`SAVE_CARD_FOR_CHANGES`). Stripe's page saves the card
for off-session use (a Stripe customer, `setup_future_usage = off_session`) and shows, under
the Pay button: "We may charge this card for changes you ask us to make to this order."
Stripe's own sentence about reusing the card stays too. Applies to every cart paid on
Stripe (group and single); decided when the buyer presses Pay, so flipping the switch never
changes a page already open. The staff order page says "Card saved for changes".

**Charges Paper asks for** (`PAPER_CHARGES`): the mirror of the refund receiver (14.4), to
Paper's final contract (paper-next `docs/channel-charges.md`, `a82d795`). Paper sends
`unit.charge_requested` (signed like its other notices, to the same address,
`/api/webhooks/paper`) with `amountCents` **before tax**, a `kind` (`shipping_upgrade`, or
anything else, read as `other`), a `description` meant for the buyer and a `reason` meant for
staff. The builder:

1. refuses a **new** eventId (422, one sentence ≤300 characters for Paper's staff): switched
   off, no eventId of its own (or one over 200 characters), no such paid piñata, an amount that isn't a whole
   number of cents above zero, a refunded piñata, a disputed payment (on the order, or on an
   earlier change's payment), an eventId already used for another piñata or amount. **No
   refusal for size**: Paper applies its $500 two-person rule before it asks;
2. adds sales tax as at checkout (Stripe Tax at the piñata's delivery address; a shipping
   upgrade is taxed as shipping, anything else as the piñata), charges the saved card
   off-session for amount + tax (cards only, no redirect; one Stripe key per request, so it
   can't charge twice), records the tax once in Stripe Tax, and answers
   `{ result: "charged", chargeId, amountCents, taxCents }`; the buyer gets a receipt with
   Paper's description ("Receipt for a change to your Piñatagrams order …"). Staff's reason
   never reaches the buyer;
3. with no saved card, a card decline, or a bank that wants the buyer: makes ONE Stripe
   payment page for the request (open until 23 hours after the request), emails it to the
   buyer ("Payment needed for a change …"), and answers
   `{ result: "needs_customer_action", amountCents, expiresAt }`. **The link never goes to
   Paper.** Paid → Stripe's webhook marks it charged and a receipt goes; closed unpaid → the
   request ends (422);
4. the same eventId again answers the charge's **current** state (Paper re-asks a waiting
   charge about hourly), looked up **before any other check, the switch included**:
   `already_charged` with the same ids and amounts, the same `needs_customer_action`, or the
   422 it ended with. Never a second charge, and a charge that went through is never refused
   (even if the repeat names another amount or piñata, or the switch is now off);
5. "not known" is 503: Stripe silent, the same eventId under way, a charge still processing
   (read back on the next ask, never made again), or any Stripe error that isn't a card
   decline. An attempt that was cut off is tried again with the same Stripe key, except when
   that could charge twice or charge the wrong thing: more than 23 hours on (Stripe forgets
   keys after 24), the piñata refunded or disputed since, or the switch now off. Then it
   stays 503 ("a person is checking it in Stripe") and staff get an alert; it is never
   refused, because the first try may have gone through. The daily sweep also reports charges
   stuck for hours. A payment page is ended only once Stripe says it is closed and unpaid.

The staff order page lists every change charged, with its status.

### 15.2 The switches

| Setting | Default | What it does | Rollback |
|---|---|---|---|
| `SINGLE_STRIPE_SHARE` | unset (off) | Percent of visitors (0–100, two decimals) whose single piñatas pay on Stripe. Needs every group-order setting of 13.3; `MULTI_ADDRESS_CHECKOUT` itself may stay off. | Staff page button (at once), or remove and redeploy |
| `SINGLE_STRIPE_KILL` | unset | `on` = everyone back to Shopify | remove and redeploy |
| `SAVE_CARD_FOR_CHANGES` | unset (off) | Stripe's page saves the card, with the consent line | remove and redeploy (new carts only) |
| `PAPER_CHARGES` | unset (off) | Paper's `unit.charge_requested` charges the saved card | remove and redeploy (Paper then hears 422) |

Database: the same file, `migrations/0001_multi_address.sql`, now also adds two cart columns
for the share, three for the saved card, and the tables `builder_pay_checkouts`,
`builder_settings` and `builder_multi_charges`. Run it again on each database (13.4); it is
safe to repeat and keeps every existing order (rehearsed, 15.5).

### 15.3 The comparison report

On the staff page (`https://builder.pinatagrams.com/staff/multi`), section **Single piñatas on
Stripe**, the last 30 days:

| Row | Visitors | Checkouts | Paid | Conversion | Average order | Refunded | Needs a person |
|---|---|---|---|---|---|---|---|
| Drawn for Stripe | different visitors (one random id per browser, kept with the draw), with the share of them who paid | every single-piñata checkout by a visitor drawn for Stripe, wherever it went | | paid ÷ checkouts | paid total ÷ paid, tax and delivery included | Stripe carts only | Stripe carts only |
| Drawn for Shopify | the same for the rest | | | | | not known here | not known here |
| Paid on Stripe's page | what Stripe's path did with the carts it got | | | | | | |
| Paid on Shopify's page | what Shopify's did | | | | | | |

Under it: how many carts drawn for Stripe went to Shopify, and why.

How to read it:
- **"Drawn for …" is the fair test.** A cart that fell back to Shopify stays on the Stripe
  side, so the Stripe side isn't flattered by sending its hard cases away. "Paid on …" says
  how each page did with what it got.
- **Read the visitors' column first.** "Paid" under Visitors is the share of different
  visitors who paid, so a buyer who presses Checkout three times counts once. Checkout
  conversion is there too, but a buyer who presses Checkout twice counts twice (on both
  sides alike), and one who backs out of Stripe's page and pays on Shopify counts as one
  unpaid and one paid checkout on the Stripe side. A Shopify checkout is counted once its
  draft exists (a checkout that failed before Shopify isn't).
- **Shopify-paid** comes from Shopify's `orders/paid` webhook (which the builder already
  receives). **Shopify refunds and problems are not in this table**: in Shopify admin, filter
  orders by the additional detail `_payPath: shopify`.
- **Analytics:** PostHog's `order_paid` events carry `pay_path` (and `pay_assigned` for
  Shopify), so the same split can be charted there with the site's other funnels.
- **Size:** with a 5% share and about N single-piñata checkouts a week, the Stripe side gets
  about N/20. A conversion difference of a few points needs a few hundred checkouts on each
  side to be told from noise. Raise the share before reading much into small numbers.

### 15.4 Turn-on steps

Do these after 13.5 (the group-order set-up and migration). Settings are in the builder
project's settings
(`https://vercel.com/better-than-a-letter/<project>/settings/environment-variables`),
followed by a redeploy.

- P1. Run the migration again on the `preview` branch, then the main branch (13.4).
- P2. Owner decisions D15–D22 (15.6).
- P3. Recommended first: switch on the server-side conversions (14.3, R4–R12). Shopify's
  checkout fires the ad platforms' purchase events and Stripe's page doesn't; without them,
  the ad platforms undercount the Stripe side and the test looks worse than it is.
- P4. Recommended: `ASK_EMAIL_BEFORE_CHECKOUT` = `on` (14.2, D13), so carts with a code
  aren't sent to Shopify for lack of an email.
- P5. **Preview, Stripe test mode:** set `SINGLE_STRIPE_SHARE` = `100` and
  `SAVE_CARD_FOR_CHANGES` = `on` on Preview, redeploy, and run smoke test D **steps 1, 2, 4
  and 5 only**, then refund the test piñata from the staff page and check Paper shows it
  cancelled. **Don't test charges on the preview.** Paper keeps one notify address per
  channel, and by now group orders are live: pointing `builder-multi`'s address at the preview
  would send real buyers' shipped and carrier-changed notices there (answered 200 "not ours",
  so Paper counts them delivered and the emails are lost) and refuse real refunds from Paper
  (422). Paper's notices keep going to production throughout.
- P6. In Paper, switch on its charge button for the `builder-multi` channel (Paper's own
  setting, once Paper ships it).
- P7. **Production:** set `SAVE_CARD_FOR_CHANGES` = `on` and `PAPER_CHARGES` = `on` (D17),
  then `SINGLE_STRIPE_SHARE` = the starting share (D15), and redeploy. The staff page must
  say "On: 5% of visitors …". Then run smoke test D **step 3 in production**, on the owner's
  own real order paid on Stripe (a group order, or a single piñata if the owner's browser is
  drawn for Stripe), and step 6 if the owner has such an order without a saved card.
- P8. Check the staff page's comparison daily for the first week. Raise the share in steps
  (D15), each a redeploy.

**Smoke test D** (steps 1, 2, 4, 5: preview, Stripe test mode, at P5; steps 3 and 6:
production, real money, at P7)

1. In a fresh browser window, design one piñata to the last step and press Checkout. Stripe's
   page must open (not Shopify's), with the gift-card sentence above the button and the
   consent sentence under it.
2. Pay with `4242 4242 4242 4242`. The confirmation page and the receipt arrive; the staff
   page lists the order with "single piñata (share setting)" and "Card saved for changes";
   Paper shows an `MT-` order with one piñata.
3. *(Production, at P7.)* On the owner's own real order paid on Stripe with the card saved,
   ask Paper for a $1 shipping upgrade. Paper must show **charged** with the tax it added;
   Stripe shows a payment of $1 plus that tax; the owner gets "Receipt for a change …" with
   Paper's description. Ask again: **already charged**, and no second payment in Stripe. (The
   first real check that Stripe accepts the off-session charge as sent: cards only, no
   redirect.) **Then give the money back in this order:** (a) if the piñata itself is to be
   refunded, ask Paper to refund it first: Paper's refund covers the piñata only, never the
   change (D22); (b) refund the $1 change in Stripe's dashboard (Payments, the payment
   described "Piñatagrams order MA-…: …", Refund); this flags the order for a person, which
   would make Paper's refund requests answer 422, which is why (a) comes first; (c) on the
   staff page, clear the flag with a note ("test charge refunded").
4. Design another piñata, press Checkout, and on Stripe's page use the back arrow. You land on
   the cart; press Checkout again: Shopify's page must open. (Delete that Shopify draft in
   Shopify admin, or leave it to expire.)
5. On the staff page press **Send every single piñata to Shopify now**; Checkout must open
   Shopify's page. Press **Let the share setting work again**.
6. *(Production, at P7, optional.)* The payment-page path, on an owner's real order with no
   saved card (one paid before `SAVE_CARD_FOR_CHANGES` was on): ask Paper for $1. Paper must
   show **needs the customer** (with when the link closes, and no link), and the owner gets
   "Payment needed for a change …" with the link. Pay it; Paper's next ask must show
   **already charged**. Give the money back as in step 3. Without such an order, this path
   rests on the rehearsal (15.5) and the tests; Stripe's test card that always needs the
   buyer can't be used with live keys.

**Rollback, in order of strength**

- The staff page button: every single piñata goes to Shopify from the next checkout; orders
  already paid on Stripe are still finished, shipped, refunded and charged as usual.
- Remove `SINGLE_STRIPE_SHARE` and redeploy: the same, permanently.
- Remove `PAPER_CHARGES`: Paper's new charge requests are refused (422) with a sentence its
  staff see; nothing new is charged. Requests already made still answer their state (a
  charge that went through stays `already_charged`; an open payment page can still be paid).
- Remove `SAVE_CARD_FOR_CHANGES`: new carts don't save the card. Cards already saved stay in
  Stripe (detach them there if the decision is to stop entirely).

### 15.5 What the rehearsal ran (section 13 against stand-ins)

Everything below ran in this container against stand-ins (`scripts/rehearsal/`, with its
README): a local Postgres 16, the migration pasted as written, the production build, and
stand-ins for the hub, Paper (intake, dry run, status, cancel, signed notices), Stripe (API,
a hosted payment page, signed webhooks), Resend, Shopify and the CDN. The four service names
were pointed at this machine, so nothing could reach a live service; the browser blocked
every other address (none was asked for).

| Runbook step | How | Result |
|---|---|---|
| 13.4 migration, paste-ready | the whole file sent as one block (like Neon's SQL editor), twice, on a new database | ran clean both times |
| 13.4 on an existing database | the round-2 file first, an order in it, then today's file | ran clean; the order kept, new columns filled with their defaults |
| 13.4 `npm run db:migrate` | on both | "schema check … ok" |
| Production build | `next build` with production settings | passes |
| Smoke test B (switch off) | `/send` and the new back address: 404. Seven one-person carts (FedEx, USPS, a code with an email, an add-on, two piñatas, two of one, a PO box) posted to **main's** build and to this branch's | Shopify received **byte-for-byte the same** draft orders, the same answers, no cookies |
| Smoke test A (switch on) | in a browser: two piñatas, one to a PO box; the Priority pop-up; a code; Stripe's page; the confirmation page; the receipt; the staff page; Paper's order; both refunded from the staff page | every check passed: Priority pop-up names the person, the code shows its saving, the receipt has the Priority line, Paper got one FedEx and one USPS Priority unit, both refunds went through Stripe and cancelled both units at Paper |
| Smoke test D (phase 3) | `smoke-single.mjs`: share 100%, the saved card, a charge, a declined charge paid through the link, the back arrow, Shopify's orders/paid, the comparison, the kill switch | every check passed |

**Found by the rehearsal and fixed:**
- The share's cookies were marked Secure even in `next dev` over plain http, so locally the
  draw was dropped and drawn again at every checkout. Now Secure in production builds only
  (like the staff cookie). In production (https) nothing changes.
- The new "back from Stripe" address answered any request with a redirect. Now it is the
  site's 404 unless it names a real single cart, so nothing new shows with the feature off.
- The staff page's refund message said "Refunded 44.92" without the dollar sign.

**Run again on the final code (`852a7fc`)**, after the night's fixes (section 16) and the
final charge contract: Smoke test A, Smoke test B (still byte for byte with main) and Smoke
test D all pass. Smoke test D now checks the tax added to a charge, that Paper's
`needs_customer_action` answer carries no link (the script takes the link from the buyer's
email, as a buyer would), and the visitors column. Two script fixes on the way, not product
bugs: the hub stand-in now answers discount look-ups by POST, as the hub does from
`f7c7375`; runs are spaced a minute apart for the checkout rate limit (6 a minute).

**Seen, not a bug:** a test database reset to 1001 while the Paper stand-in still held
`MT-1001`: the dry run refused the reused reference and nothing was charged. That is the
protection 13.3's `MULTI_REF_PREFIX` warning relies on.

**What the rehearsal can't show:** real Stripe (its hosted page, Stripe Tax, off-session
rules and 3-D Secure), real Paper, real Shopify, Resend's delivery, and Vercel itself. Smoke
tests A, C and D on a preview with Stripe test mode remain necessary.

### 15.6 Owner decisions for phase 3

| # | Question | Recommendation | As built |
|---|---|---|---|
| D15 | The starting share, and the steps up. | **5%** for two weeks, then 10%, 25%, 50%, each after a week whose comparison shows no new problem (refunds, "needs a person", fall-back reasons). | Off until set |
| D16 | Single piñatas lose what 4 lists (Shop Pay, Shopify gift cards except by backing out, Shopify's abandoned-checkout and order emails, automatic discounts, Shopify's order page). Acceptable for the share in the test? | **Yes for the test**; the comparison will show whether it costs sales. | As described |
| D17 | Save every Stripe buyer's card for later changes, with the consent line as written? | **Yes, together with `PAPER_CHARGES`**, after a lawyer reads the consent sentence and the refund/terms pages mention it. Saving a card nobody can charge serves no one. | Off until set; one sentence, under the Pay button |
| D18 | The most Paper may charge in one request. | **Settled by Paper's contract**: Paper's $500 rule (a second owner or admin approves) applies before it asks; the builder refuses nothing for size. | No limit in the builder |
| D19 | Sales tax on a change Paper charges. | **Settled by Paper's contract**: the amount is before tax; the builder adds tax as at checkout. Confirm with the accountant that a shipping upgrade is taxed as shipping (`MULTI_TAX_CODE_SHIPPING`). | Tax added, recorded once in Stripe Tax, answered as `taxCents` |
| D20 | A buyer who backs out of Stripe's page: Shopify's page next time (for a day). | **Keep**: it is the only way to a gift card or Shop Pay, and it is counted on the Stripe side of the comparison. | As described |
| D21 | Carts with a discount code and no email go to Shopify. | **Keep**, and switch on `ASK_EMAIL_BEFORE_CHECKOUT` (P4) so few carts are affected. | As described |
| D22 | Refunds of a change charge. | **Staff refund it in Stripe by hand** for now (the PaymentIntent id is on the staff page); the refund receiver refunds piñatas, not changes. | Not built |

### 15.7 Paper's charge contract

Final: paper-next `docs/channel-charges.md` (`a82d795`, with Paper's later notes), matched in
`852a7fc`; Paper's two no-double-charge rules (a repeated eventId answered from what is stored
before any other check; a charge that went through never answered 422) in the commit after
`8c20b73`. Request keys,
in order: `event`, `eventId`, `reference`, `unitRef`, `paperOrderNumber`, `paperUnitNumber`,
`amountCents` (before tax), `kind`, `description` (≤200, for the buyer), `reason` (≤500,
staff's words), `requestedBy`, `requestedAt`. Answers as in 15.1. Two notes for Paper's side:
the builder never answers `409 {retry:true}` (its "not known" is always 503), and it refuses
a request whose eventId is missing (Paper's other notices get a stand-in id; a charge never
does).

### 15.8 The phase-3 review

Two fresh reviewers read the phase-3 diff (`cfc694d..2ab6ac6`): one the share and its
routing, one the saved card and the charge receiver. Both confirmed the core holds: with the
share off the checkout is unchanged (no cookie, no database read), and no path charges the
same eventId twice. Their findings, all fixed in `852a7fc` unless marked:

| # | What was wrong | What was done |
|---|---|---|
| 108 | **Flipping the kill switch (or setting the share to 0) while a buyer had a Stripe page open, then checking out again, opened a Shopify draft and left the Stripe page payable**: two pages could take money for one piñata. | A Stripe page a checkout replaces is closed first, whatever the switches say now; if it can't be closed for sure, no Shopify draft either. |
| 109 | A Stripe page paid in another tab locked that browser out of every later checkout with a 409 (for up to 30 days). | The paid order stands and the new checkout goes on, as on Shopify's path. |
| 110 | With the share on, a hung database held every checkout until the platform killed it. | The pool has connect and query time limits; the kill switch is read with a 3-second limit (slow counts as killed: Shopify). |
| 111 | Falling back to Shopify could take longer than the browser waits (Paper or Stripe Tax slow). | The Stripe attempt gets 20 seconds; past that the cart goes to Shopify, and a page the attempt opens late is closed. |
| 112 | The comparison counted checkouts, not visitors, and counted Shopify checkouts that made no draft. | A random visitor id is kept with the draw; the page shows visitors and the share of visitors who paid first. Shopify checkouts are counted once their draft exists. |
| 113 | A Stripe cart saved before a later failure stayed "awaiting payment" with its codes held. | Closed when the attempt fails. |
| 114 | **The off-session charge would probably be refused by real Stripe every time** (no return address, no "no redirects"), sending every buyer a payment page. | Cards only, with `automatic_payment_methods.allow_redirects = never`. **Not provable here**: smoke test D step 3 is the first real check. |
| 115 | A lost answer from Stripe left a request stuck for 23 hours (the payment page's key was reused with a different closing time). | One page per request: the same key and the same closing time on every try. |
| 116 | Two simultaneous asks after a link closed could email two pages; paying the "wrong" one went unrecorded. | No second page at all (a closed page ends the request); any paid page for the request counts, with a staff alert if it isn't the expected one and a flag if the change was paid twice. |
| 117 | Disputes and dashboard refunds on a change's payment were ignored. | They flag the order; a dispute also stops later charges and Paper refunds. |
| 118 | A charge that came back "processing" was replayed for 24 hours and never recorded. | The payment is remembered and read back on the next ask. |
| 119 | Every Stripe error that wasn't a 5xx was treated as a decline (a rate limit or a key in use would email the buyer a page). | Only a card decline does; anything else is 503. |
| 120 | A request with no eventId got a stand-in id (`unit:` + nothing), so two different changes could collide. | Refused (422). |
| 121 | Refund and dispute checks ran only on a new eventId. | Also on repeats: a waiting page is closed and the request ends. |
| 122 | The link email said "we couldn't charge your saved card" when no card was saved; long eventIds broke Stripe's metadata; stuck charges had no alarm. | Wording follows whether a card was saved; eventIds over 200 characters are refused; the sweep reports charges stuck for hours. |
| 123 | A failed bank payment on a change's page would leave it stuck. | Moot: every page is cards only (16.4). |
| 124 | The ordering connector (branch `feat/ordering-mcp`, not merged, not touched) calls `POST /api/checkout` in-process with no cookies. If it merged with the share on, its one-piñata orders would be drawn afresh each time and could get `stripe:` ids its own tools don't know. | Fixed on this branch: a **"Shopify only"** flag (`shopifyOnly()` in `src/lib/multi/single-checkout.ts`). A checkout whose body says `source: "mcp"` or `payPath: "shopify"` is never drawn: no cookie, no `_pay*` attributes, no comparison row, Shopify's draft as today (a Stripe page it replaces is still closed first). See the note below. |

**When `feat/ordering-mcp` merges:** nothing to add. Its `createViaRoute` (`src/lib/mcp-tools/checkout.ts`) already sends
`source: "mcp"` in the body it posts to the checkout route, which the flag honours. Keep that
line; if it is ever removed, add `payPath: "shopify"` to the same body instead. A dry merge
(`git merge-tree`, nothing written) shows conflicts in `package.json`, `package-lock.json`,
`vitest.config.mts` and two hunks of `src/app/api/checkout/route.ts` (the branch's new
helper functions next to `cleanSupersedes`, and the draft's `tags`/comment block): in the
route, take the branch's side of both hunks; neither touches this branch's `routeSingle`
call. After the merge, a check worth running: with `SINGLE_STRIPE_SHARE=100`, the connector's
own checkout tests (`src/lib/mcp-tools/checkout.test.ts`) must still pass, all on Shopify.
The flag only opts out, so a browser that sends it just gets Shopify; nothing has to trust it.

## 16. The night's reviews of rounds 1–2 (2026-12-09)

The parent session ran three more reviewers over the whole branch (money, security, a
cross-app contract check) and a design review of `/send` and the emails, and sent their
findings. All fixed and pushed; each change has tests.

### 16.1 Money (`9452225`)

1. **The same piñata could be refunded twice** when money had already gone back in Stripe's
   dashboard. Now every refund first adds up the refunds Stripe shows on the payment; money
   not accounted for by a piñata's refund (or a flag about an outside or failed refund) stops
   it: the staff page says "check Stripe", Paper hears 422. One judgment call: other flags
   (for example "a date passed: refund that piñata") don't block a staff refund, because the
   refund is their fix; Paper's requests are blocked by any flag.
2. **Big refunds need a second person**: once an order's refunds, the new one counted, pass
   $500, the staff page needs a second name under "Approved by" (not the same person). Paper's
   requests are exempt (Paper applies the same rule before asking).
3. **Staff-page refunds reach the hub**: when Paper asks for the whole of a piñata already
   refunded in full on the staff page, the answer is `already_refunded` with that refund, so
   Paper records it and tells the hub. Written into `docs/overnight/round-2.md`; the Paper
   session was told.
4. **A refund still pending at Stripe isn't "refunded"**: Paper hears 503 until Stripe says
   succeeded. A refund Stripe later reports as failed puts the piñata back to "not refunded"
   (and flags the order); the next try uses a new Stripe key.

### 16.2 Security (`ed5c5e7`)

- **No telling who used a code**: at Pay, codes are priced without the buyer's email; only
  once the total matches is "once per customer" checked, and any refusal is one neutral
  sentence with no per-code notes. (Someone who gets the total right from the cart page can
  still learn, by whether a payment page opens, if an address has used a "once per customer"
  code; Shopify's own checkout tells them the same. The rate limit stands.)
- **A refused checkout doesn't pay for Stripe Tax**: Pay prices first with the cart page's
  remembered answers (under the page's limits), compares the total, and only then asks
  Stripe Tax afresh, counted against the same limits.
- Discount look-ups are POSTed to the hub (email in the body, not the address); only a plain
  email goes to the hub; Paper's notices need a secret of 32+ characters; the cron secret is
  compared in constant time; Paper's token goes only over https and never follows a redirect.
- **Order of deploys**: the hub's POST door is hub commit `f7c7375`. Deploy the hub before
  this builder; until then the builder's look-ups fail and every group-order code is refused
  (fail closed), nothing worse.

### 16.3 Carrier changes (`948ce76`)

Paper's `service` on `unit.carrier_changed` (and in its intake answer) now names the label,
the summary row, the notice and the email: "USPS First Class Mail" when staff switch a piñata;
plain "USPS" if no service is named; "USPS Priority Mail" for PO boxes and military addresses,
as before.

### 16.4 Cards only (`948ce76`)

Every Stripe page the builder opens, and the off-session charge, takes cards only
(`allowed_payment_method_types: ["card"]`, the pinned API version's name; Apple Pay and Google
Pay are cards). A bank payment can no longer settle after a code's 70-minute hold.
**No account-wide Stripe change is needed**: the Portal's ACH and bank transfer stay on.

### 16.5 Design (`67e52e1`)

Before/after screenshots at 390px: `docs/overnight/design-shots/`.
- **Military addresses** (the blocker): the group cart offers AA, AE and AP and accepts them,
  in the browser and on the server; such a FedEx piñata ships by Priority after the pop-up.
  The one-person journey's list is unchanged. (To check in Stripe test mode: that Stripe Tax
  accepts AE/AP addresses; if it refuses, those piñatas show "check the address".)
- The Priority pop-up says what happens to the price and what to expect; Priority piñatas say
  "Aiming for … (not guaranteed)" everywhere.
- The receipt: "Order confirmed: MA-1001 (2 piñatas)", each card's message, "Spotted a
  mistake … reply to this email before <date>", and a footer with the business name and postal
  address. **Two settings become required**: `MULTI_RECEIPT_REPLY_TO` and the new
  `MULTI_BUSINESS_ADDRESS` (13.3). The "before" date is estimated, because the receipt goes
  before Paper has given ship days: the earliest delivery date less 4 days (FedEx, Priority)
  or 7 days (USPS First Class); "reply right away" once that has passed.
- The refund email says whether the piñata was cancelled or will still arrive.
- `/send`: unfinished piñatas get a nudge, not red; totals show "—" until every piñata is
  priced; no email field for a lone piñata; a sticky total and "Review & pay" on phones;
  pasted PO-box and military rows are marked and confirmed together.

### 16.6 The contract check's last two points (after `f706491`)

- **`HUB_DISCOUNT_TOKEN` under 32 characters counts as not set**, as on the hub (which
  answers 503 to a shorter one). It is now one of the settings group orders need
  (`multiMissing`): without it every code would come back unchecked and be refused with no
  reason shown, so instead group orders (and the single-piñata share) stay off and the staff
  page names the setting. This changes D4: launching group orders "without codes" is no longer
  a choice; set the token on both sides (13.5 steps 4c–4d).
- **Paper waits 15 seconds for a charge's answer.** The builder answers after the tax
  calculation, the charge, the Stripe Tax record and the email (normally a few seconds; each
  Stripe call may take up to 15 seconds and the email up to 10 in the worst case). Left as is,
  because sending the email after answering could lose it on the platform, and a slow answer is
  safe: Paper shows "not known", its Ask again gets "under way" (503) while the first try is
  still running, then `already_charged` with the same charge. Nothing is charged twice.

### 16.7 Checks

Typecheck 0 errors; 58 of 58 source checks and 472 of 472 tests in 36 files pass; the
production build passes. Against the stand-ins: Smoke test A, Smoke test B (main vs branch,
byte for byte) and the phase-3 rehearsal pass on the final code (`852a7fc`).
