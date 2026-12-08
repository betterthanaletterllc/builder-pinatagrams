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

**With the switch off, the builder does what it does today.** One-recipient orders are not
touched by the switch either way: they keep going through Shopify checkout exactly as now.

**Nothing in this work has run against a real service.** Stripe, Paper Next, the hub and the
mailer were replaced by fakes in the tests. Section 10 is the list of live tests to do before
turning it on. Read it before you do.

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
  rules on the server: 5-digit ZIP, a real state, no PO boxes by FedEx). A pasted list goes
  through the same server rules.
- The price of each piñata comes from **the same price source** as the one-recipient
  checkout: the two share one file of rules (`src/lib/order-core.ts`), so they cannot drift.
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
  happens if a payment arrives more than 6 hours after checkout (only possible with a slow
  payment method such as a bank debit): the dates chosen may no longer be possible.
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
  (table `builder_multi_redemptions`). A use is counted when the cart is paid.

**Which Shopify restrictions are enforced, and which are not.** This is the part to read
carefully.

| Restriction on the Shopify code | On a several-recipient cart |
|---|---|
| The code exists and is switched on | **Enforced** (the hub decides what it tells the builder) |
| Percentage or fixed amount | **Enforced** |
| Minimum purchase | **Enforced, but measured on the whole cart's piñatas.** Three piñatas to three addresses count together. On Shopify today they would be three orders, each measured alone. |
| Free delivery, with or without a "delivery under $X" limit | **Enforced** (the limit is compared with each piñata's own delivery, as Shopify compares it with one order's) |
| One money-off code plus one delivery code | **Enforced** |
| Start and end dates | **Only if the hub sends them.** As far as this repository knows, the hub's answer has no dates today. If the hub already hides expired codes, they are refused; if not, they work. |
| Total number of uses | **Partly.** Only if the hub sends the limit, and then counted against **the builder's own record only** (paid group orders, plus payment pages open right now). Uses at Shopify's checkout and uses on group orders are two separate counts. |
| One use per customer | **Partly**, in the same way: only if the hub sends the flag, and only against group-order uses by the same email. |
| Only for certain customers or customer groups | **Not enforced.** If the hub sends such a rule, the code is **refused** with: "That code has a rule we can't check on an order for several people — use it on a one-person order." If the hub does not send it, the builder cannot know and the code works for everyone. |
| Only for certain products or collections | Same: refused if the hub says so; otherwise not known. |
| "Combines with" rules | **Not enforced** beyond one code of each kind. |
| Shopify **automatic** discounts (no code typed) | **Not applied at all.** They only exist inside Shopify's checkout. |
| Shopify's own use counter | **Does not move.** Shopify never hears about these uses. |

**What to do about single-use and limited codes.** Today the hub's answer (as this
repository reads it) carries only: the code, its kind, percent or fixed, the value, the
minimum, and the free-delivery fields. So **every code the hub recognises is, in practice,
unlimited on group orders**, and a "single-use" code can be used once at Shopify and again on
any number of group orders. Until that changes:

1. Do not rely on a code being single-use on group orders.
2. The clean fix is in the hub, not here: have `GET /api/public/discount` also return
   `usageLimit`, `oncePerCustomer`, `startsAt`, `endsAt` (the builder already enforces these
   four when present), or return nothing for codes that must not be used on group orders.
3. Anything else the hub adds whose name looks like a restriction (customer, product,
   collection, eligibility, combining, …) makes the builder **refuse** the code rather than
   guess. That is deliberate.
4. The record of uses is in the database table, not on a screen. Nobody built a page for it.
5. Refunding a piñata does **not** give the code's use back.

### 3.5 After payment: straight to Paper Next

**Today.** A paid Shopify order reaches Paper through Shopify.

**After merge, switch off.** The same.

**Switch on (several-recipient carts only).** No Shopify order is made. The paid cart is
sent to Paper Next as **one order** in the channel `builder-multi`, with **one unit per
piñata**, by `POST /api/intake/orders`, exactly as the handoff file describes it. The cart's
reference looks like `MA-1001`; its piñatas are `MA-1001-1`, `MA-1001-2`, …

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
  afterwards. If Paper cannot cancel it, staff are told.
- **The buyer already has the receipt** in all of these cases. The receipt does not wait for
  Paper.
- **Design files.** Paper takes each front design with a fingerprint (sha256) of the file.
  Designs made in the editor already have one. Library designs did not, so the builder
  downloads the print file once from the store's CDN, fingerprints it, and remembers it. If a
  design cannot be fingerprinted, no payment is taken.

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
  (`admin.btal/src/lib/shopify-process.ts`). **Nothing deducts stock for group orders**
  unless Paper or the hub does it for the `builder-multi` channel.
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
| `PAPER_INTAKE_SECRET` | required | The token Paper accepts on its intake (Paper calls it `PAPER_INTAKE_ORDERS_TOKEN`) |
| `PAPER_NOTIFY_SECRET` | required | The different secret Paper signs "shipped" messages with |
| `RESEND_API_KEY` | required | Resend key, for the buyer's emails |
| `MULTI_RECEIPT_FROM` | required | The "from" address, on a domain verified in Resend |
| `MULTI_STAFF_KEY` | required for the staff page | Shared passphrase, 12 characters or more |
| `MULTI_RECEIPT_REPLY_TO` | optional | Where a buyer's reply goes |
| `MULTI_ALERT_EMAIL` | optional, recommended | Gets one email a day listing paid orders that need a person |
| `MULTI_TAX_CODE_PRODUCT`, `MULTI_TAX_CODE_SHIPPING` | optional | Stripe Tax product codes (see 3.2) |
| `STRIPE_API_VERSION` | optional | Overrides the Stripe API version the code was written for |
| `MULTI_REF_PREFIX` | optional, **needed on a second site** | The letters order references start with (default `MA`). Every database starts counting at 1001, and Paper and Stripe Tax refuse a reference they have seen. A preview site that talks to the same Paper or the same Stripe account must use other letters, for example `MT`. |
| `MULTI_TAX_PREVIEWS_PER_HOUR` | optional | Site-wide limit on new tax look-ups from the cart page per hour (default 1,500). Each is a paid Stripe call. |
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
3. **Paper Next**: the `builder-multi` channel must exist, with its intake token, and with
   its notify address set to `https://builder.pinatagrams.com/api/webhooks/paper` and a
   notify secret.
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
| Typecheck (`npm run typecheck`: the app, then the tests) | **Passes**, 0 errors |
| Tests (`npm test`) | **Pass**: 58 of 58 source checks (`node --test`), 243 of 243 in 18 files (`vitest`). 0 failures. |
| Production build (`next build`) | **Passes** |
| Switch off, on a running server | `/send`, `/send/thanks`, `/staff/multi` answer 404, identical to an unknown address; the new API routes answer 404; the two message endpoints answer 503 "Not configured". Checked by hand with `curl` against `next start`. |
| Lint | **Not run. This repository has no lint set up**: `next lint` opens a first-time set-up question instead of checking anything. I did not add a linter. |
| Live services | **None called.** Stripe, Paper, the hub, Shopify and the mailer are fakes in the tests. The database in tests is a real Postgres engine running inside the test process, loaded with the real migration file. |
| The pages in a real browser, switched on | **Not done by me.** One reviewer drove `/send` in a headless browser against a stand-in server before the fixes. Nobody has clicked through the fixed pages against real services. That is the first part of section 10. |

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

What the tests cannot show: that the real Stripe and the real Paper behave as their
documents say. The fake Paper was written by the same hand as the code that talks to it, so
it shares any misreading of the contract. That is what section 10 is for.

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
| 16 | A code with a usage limit could be used by two buyers paying at the same moment. | An open payment page now holds a use for as long as it can be paid. |
| 17 | The paid-order analytics event counted delivery inside "subtotal" and "discounts", unlike the Shopify event. | The numbers now mean the same as Shopify's. |
| 18 | After a tax rate changed, the cart page kept showing yesterday's total after every reload. | When payment finds the page's total out of date, the remembered answer is dropped. |
| 19 | The staff page could miss a refund made directly in Stripe's dashboard if a staff-page refund had been started but not finished. | Only refunds that actually moved money are counted. |

**Who can get in; private data; abuse**

No way was found to read an order, retry or refund without the staff key, or to forge a
message from Stripe or Paper. What was found:

| # | What was wrong | What was done |
|---|---|---|
| 20 | **Anyone could run up Stripe Tax costs** by asking the cart page for tax on endless made-up addresses (560 paid look-ups a minute from one address in the test). | A site-wide limit on new look-ups per hour (default 1,500, `MULTI_TAX_PREVIEWS_PER_HOUR`). Past it, the cart page says tax cannot be worked out just now, and paying waits. |
| 21 | **The server would download any file from Shopify's shared file host**, up to 20 files of 25 MB per request, including other stores' files, and send that file to Paper as the design. | Only files in this store's own folder are downloaded; anything else stops the checkout before payment. |
| 22 | **Guessing the staff key was barely slowed down.** | After 10 wrong keys in 15 minutes, sign-in closes for everyone for 15 minutes, and wrong tries are logged. The advice in `.env.example` is now to use a long random key. |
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

### 8.2 Found and not fixed

Each of these is a real limit. None can charge a buyer wrongly.

1. **A cart Paper keeps refusing has no repair screen.** The builder cannot edit a paid
   piñata. If Paper refuses an order, either the cause is fixed (in Paper, or in this code)
   and staff press "Try again", or the piñatas are refunded. Staff are alerted at once.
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
   allowed to call live services, and the Paper side was being written at the same time. The
   Stripe requests were checked field by field against Stripe's published specification
   (a copy of the relevant part is in `tests/fixtures/stripe-request-params.json`), and the
   Paper requests against the contract in the handoff file. That is not the same as a real
   call. Expect at least one small mismatch on first contact with Paper.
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
12. **Editing a paid order.** There is no screen to change a paid piñata (address, message,
    date). See 8.2, point 1.
13. **Per-person staff sign-in.** One shared key (8.2, point 7).
14. **The leftovers listed in 8.2** are known and not fixed.

## 10. Before you turn this on

Do these in order. Everything up to "Going live" uses **Stripe test mode** and costs nothing.

**Set-up**

1. **Create the database** and run `npm run db:migrate` with `BUILDER_DATABASE_URL` set.
   Check: six tables whose names start with `builder_multi_` exist. Run it a second time;
   it must finish without an error.
2. **In Stripe, in test mode:** switch on Stripe Tax, set the origin address, add a
   registration for at least one state you collect in (say Texas) and leave at least one
   state unregistered. Create the webhook endpoint from 6.3 pointing at a **preview
   deployment**, not production. Put the test secret key and the endpoint's signing secret
   in that deployment's settings.
3. **Confirm the Stripe API version.** The code was written against version
   `2026-09-30.endive` from Stripe's published specification, and no call has ever been made
   to Stripe. The first real call (the "Price and tax" step) is the test. If Stripe answers that the
   version is unknown, set `STRIPE_API_VERSION` to the account's current version and repeat
   the happy path.
4. **Paper Next (a test or staging copy):** create the `builder-multi` channel, set
   `PAPER_INTAKE_URL`, `PAPER_INTAKE_SECRET`, `PAPER_NOTIFY_SECRET` on the preview
   deployment, and give Paper the notify address of that deployment. **The Paper side had
   not been built when this code was written. The "Pay" step below is the first time the
   two meet.** Read section 11 with whoever built it before then.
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
12. **Paper refuses.** Give `PAPER_INTAKE_SECRET` a wrong value, pay, and check the staff
    page shows Paper's refusal and stops retrying. Restore the value, "Try again".
13. **No webhook.** Disable the Stripe webhook endpoint, pay, and stay on the confirmation
    page: it must still turn to "Order received" (the page asks Stripe itself). Re-enable.
14. **Double pay.** Press Pay, come back with the browser's Back button, change a message,
    press Pay again. In Stripe the first payment page must show as expired. Pay the second.
    Exactly one payment, one order in Paper.
15. **Discount codes.** With real codes from Shopify, one at a time: a percentage code, a
    fixed-amount code, a free-shipping code, a code with a minimum, an expired code, a
    single-use code that has already been used at Shopify, and a customer-specific code.
    Also try a 100%-off code and a free-delivery code on their own: they send Stripe Tax a
    line of $0.00, which the fake accepts and the real Stripe has not been asked.
    For each, write down what the cart does and compare with the table in 3.4. **The last
    three are the ones I expect to surprise you**: what happens depends on what the hub's
    discount endpoint returns for them, which I could not see.
16. **A forged message.** `curl -X POST` anything to `/api/webhooks/stripe` and
    `/api/webhooks/paper` on the preview site. Both must refuse (400 and 401).
17. **The switch off.** Set `MULTI_ADDRESS_CHECKOUT` to nothing on the preview deployment.
    Check `/send` is "not found", step 4 of the journey shows the old corporate link, the
    normal checkout still works, and the order paid earlier is still visible on its
    confirmation link and on the staff page.

**Going live**

18. Ask the accountant to confirm the tax codes (3.2, point 4) and that Stripe's
    registrations match Shopify's.
19. Decide what to do about hub revenue, stock and review requests for these orders
    (section 5) **before** real orders arrive, or accept that they will be missing.
20. Repeat the set-up steps with **live** Stripe keys and the real Paper on production, with
    the switch still off. Then switch it on, place one real order to yourself at two addresses,
    watch it through to delivery, and refund one of the two.
21. Keep `MULTI_ALERT_EMAIL` set. A paid order that Paper does not have is the failure that
    matters, and that email is how you hear about it without opening the staff page.
24. **Ask whoever runs Paper when it downloads the design files.** The builder deletes
    custom designs' files 90 days after they are made (the existing clean-up job assumes
    Paper has copied them by then). A group order can be placed months ahead.
    If Paper fetches the file only when it prints, a far-ahead custom design could be gone.

## 11. Questions for whoever builds the Paper side

The builder was written against the contract text in `docs/overnight/HANDOFF.md` plus a few
details relayed by the planning session. Where the contract was silent I had to choose.
Each choice below should be confirmed or corrected before the first real order.

1. **`reference`** is `MA-<number>` (from 1001). **`unitRef`** is `MA-<number>-<position>`,
   for example `MA-1001-3`. Both fit the 3–24 character rule up to very large numbers.
2. **`Idempotency-Key`** is the builder's internal cart id (`mc_…`), not the reference.
3. **`placedAt`** is the moment the payment was recorded, in UTC.
4. **`buyer.name`** is the name on the card as Stripe reports it. If Stripe gives none, the
   buyer's email is sent as the name, because the contract requires a name.
5. **`discount.code`** holds both codes joined by a comma when two were used
   (`"SAVE10,FREESHIP"`). `discount.cents` is the sum of the units' `discountCents`.
6. **`priceCents`** is the piñata **with its add-ons and design upcharge, before discount**.
   `shippingCents` is delivery before discount (including a guaranteed-date fee if any).
   `taxCents` is the tax charged. `discountCents` is that unit's share of the discount.
   So `priceCents + shippingCents + taxCents − discountCents` is what the buyer paid for the
   unit, and the units add up to `payment.paidCents`.
7. **`sku`** is the same SKU a Shopify line carries today (`CUSTOM-GOOGLY`, …).
   **`bodyStyle`** is the builder's style id (`googly`, `pink-uni`, …).
8. **`fillings`** is a one-item list with the filling's name as shown to the buyer
   (`["Candy"]`). **`addOns`** is a list of add-on names as shown to the buyer
   (`["Double Candy"]`), not SKUs.
9. **`art.hash`** is the sha256 of the front print file. For library designs the builder
   computes it from the file at `art.frontUrl`. `insideUrl` is never sent.
10. **`message`** can be an empty string (a piñata with no message).
11. **`shippingTitle`** is the same title a Shopify order's shipping line carries today
    (for example "Guaranteed delivery on your selected dates", or the USPS wording), with
    "— free shipping" added when a code made delivery free.
12. **`recipient.country`** is always `"US"`. `company` is never sent (the cart has no
    company field). `phone` and `address2` are left out when empty, not sent as empty text.
13. **Things a Shopify order line carries today that the contract has no place for**, and so
    are **not sent**: the library design code, the link to an editable design file, the
    "guaranteed date" flag as its own field, the USPS arrival window, the storefront and
    A/B variant, and analytics ids. If the workshop needs any of them, the contract needs a
    field.
14. **A refused order** is any 4xx answer except 408 and 429. Those two, any 5xx, and no
    answer are treated as "Paper is down, try again".
15. **Cancelling a unit** that was refunded before the order reached Paper: the builder
    still sends the full order (the body must not change between tries), then cancels that
    unit straight away.
16. **"Shipped" messages.** The builder answers 200 when it has dealt with the message
    (including "this is not one of mine" and "this tracking number is out of date") and 500
    when Paper should send it again (could not confirm with Paper, or the buyer's email could
    not be sent yet). It expects `GET /api/intake/orders/{reference}` to return either
    `{ "units": [...] }` or a bare list.
    Settled with the Paper side late in the night: a "shipped" message carries back exactly
    the `reference` and `unitRef` the builder sent, plus Paper's own `paperOrderNumber` and
    `paperUnitNumber`. The builder matches on the first two exactly and ignores the extras.
17. **A voided label** is not announced. If a label is voided **after** the buyer was
    emailed, the buyer is not told, and the old tracking link stays on their confirmation
    page until a new "shipped" message replaces it.
18. **Ids in answers.** The builder accepts `orderId` and `paperUnitId` as text or as a
    number, and a tracking number likewise. A missing `shipDay` is stored as "not known".
19. **Is cancelling a unit twice safe?** The builder may ask twice (a retry). If the second
    answer is 409, staff are told "already labelled or shipped", which would be wrong for a
    unit that was in fact cancelled. It should answer 200 again.
20. **Does a refused order use up its key or its reference?** If a body is refused and the
    builder later sends a corrected one under the same key, will Paper take it?
21. **Is `unit.shipped` sent when the label is bought or when the carrier has the box?** The
    buyer's email says "has shipped".
22. **When does Paper download the design file** (at intake, or at print time)? See the last
    point of section 10.
23. **Does Paper check that the requested date is possible** and refuse or reschedule? The
    builder does not compare the returned ship day with the promised date.
24. **One slow answer must not block the rest.** If the builder answers 500 to one
    "shipped" message, does Paper keep delivering the others?
25. **There is no way to tell Paper "this unit was refunded but ships anyway"**, and no test
    flag on an order.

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
