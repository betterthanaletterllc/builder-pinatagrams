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
page `/send` answers "not found".

**Switch on.**

- That link becomes a button that moves what the shopper has designed into a new page,
  **`/send`** ("Send to several people").
- On `/send` every piñata is its own card with its own **recipient, address, carrier
  (FedEx or USPS where the store offers USPS), arrival date, message, filling and
  add-ons**. Each can be edited or removed.
- **"Send this design to someone else"** copies a piñata to a new recipient.
- **Paste a list of addresses** (from a spreadsheet, or one address per line): the page
  shows what it read, row by row, with anything it could not read marked, before adding
  them. Each row becomes a copy of the chosen design. There is no file upload button; pasting
  from a spreadsheet does the same job (see section 9).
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
  that key once.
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
  flagged for a person, and **nothing is sent to Paper** until staff have looked.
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
- A free-delivery code makes **every** piñata's delivery free.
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
| Free delivery, with or without a "delivery under $X" limit | **Enforced** (the limit is compared with the whole cart's delivery) |
| One money-off code plus one delivery code | **Enforced** |
| Start and end dates | **Only if the hub sends them.** As far as this repository knows, the hub's answer has no dates today. If the hub already hides expired codes, they are refused; if not, they work. |
| Total number of uses | **Partly.** Only if the hub sends the limit, and then counted against **the builder's own record only**. Uses at Shopify's checkout and uses on group orders are two separate counts. |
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
  to three days), each time the buyer's confirmation page is open, and by the daily sweep.
  It shows at the top of the staff page in those words. If you set `MULTI_ALERT_EMAIL`, that
  address gets one email a day listing such carts.
- **If Paper refuses the order** (it read it and said no), automatic tries stop at once,
  because sending the same thing again cannot help. Staff see Paper's own reason, including
  which field it objected to, and can press "Try again" once the cause is fixed.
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
  bought, never one being cancelled, so before the buyer is told anything the builder asks
  Paper what that unit's tracking is **now**. If the two do not match, the buyer is not
  emailed.
- **One refund email** when staff refund a piñata.
- No email is sent twice: each carries a key that the mailer will not send again.

The confirmation page and staff pages are kept out of analytics and session recording, and
send no referrer, because their address contains the private link.

### 3.7 Staff page: stuck orders, retry, refund one piñata

**Today.** Nothing like it. Refunds are made in Shopify.

**After merge, switch off.** `/staff/multi` exists but shows nothing useful unless the
database and `MULTI_STAFF_KEY` are set. If they are, it says "Switched off" and still shows
carts that were paid while it was on, so they can be finished or refunded.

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
     shipped".
  2. Stripe refunds the money to the buyer's card.
  3. That piñata's tax record in Stripe Tax is reversed.
  4. The buyer gets a short email.
  If it stops part-way (Paper or Stripe down), the page says how far it got and the same
  button carries on from there. No step is done twice.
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
gives the same 13 answers, character for character. Section 8 records what the reviewers
found when they compared the two versions line by line.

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
| `CRON_SECRET` | already in use | The daily sweep checks it like the existing scheduled jobs do |

The feature shows to shoppers only when the switch is on **and** every "required" row is
present. Shopify credentials are **not** needed by this feature.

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

Run on the branch at the commit this report is in.

| Check | Result |
|---|---|
| Typecheck (`npm run typecheck`) | **Passes**, 0 errors |
| Tests (`npm test`) | **Pass**: 58 of 58 source checks (`node --test`), 173 of 173 in 13 files (`vitest`). 0 failures. |
| Production build (`next build`) | **Passes** |
| Lint | **Not run. This repository has no lint set up**: `next lint` opens a first-time set-up question instead of checking anything. I did not add a linter. |
| Live services | **None called.** Stripe, Paper, the hub, Shopify and the mailer are fakes in the tests. The database in tests is a real Postgres engine running inside the test process, loaded with the real migration file. |

What the tests cover, in plain words: pricing equals the existing checkout; tax per address;
discount arithmetic including 500 random carts that must always add up; one cart and one
payment page however many times Pay is pressed; nothing sent before payment; the Stripe
message arriving twice, at the same moment as the buyer's page and the sweep, or never;
Paper down, Paper refusing, Paper's answer getting lost; a retry days later sending the
same bytes; refunds stopping part-way at every step and resuming; "shipped" messages forged,
repeated, or out of date; private data not appearing in analytics, alert emails or the
buyer's page data.

What the tests cannot show: that the real Stripe and the real Paper behave as their
documents say. That is what section 10 is for.

## 8. The review pass

**In progress as this version of the report was pushed.** Five reviewers who did not write
the code are each going over the whole change with one question: money and tax arithmetic;
double charges, double deliveries and races; who can get in and what private data can leak;
whether the switch being off really changes nothing, and the buyer's pages; the Paper
contract, refunds and time zones. Their findings, and what was fixed, will replace this
paragraph. If this paragraph is still here, the review had not finished: treat the code as
**unreviewed by anyone but its author**.

## 9. What was not built, or not finished, and why

1. **Nothing has been tried against the real Stripe or the real Paper Next.** I was not
   allowed to call live services, and the Paper side was being written at the same time. The
   Stripe requests were checked field by field against Stripe's published specification
   (a copy of the relevant part is in `tests/fixtures/stripe-request-params.json`), and the
   Paper requests against the contract in the handoff file. That is not the same as a real
   call. Expect at least one small mismatch on first contact with Paper.
2. **Uploading an address file.** The task asked for "paste or upload". Pasting is built
   (including straight from a spreadsheet). A file-upload button is not. Reason: pasting
   covers the same need with less on screen; say if you want the button.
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

## 10. Before you turn this on

Do these in order. Steps 1–9 use **Stripe test mode** and cost nothing. Do not skip to 10.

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
   to Stripe. The first real call (step 6) is the test. If Stripe answers that the version is
   unknown, set `STRIPE_API_VERSION` to the account's current version and repeat steps 6–9.
4. **Paper Next (a test or staging copy):** create the `builder-multi` channel, set
   `PAPER_INTAKE_URL`, `PAPER_INTAKE_SECRET`, `PAPER_NOTIFY_SECRET` on the preview
   deployment, and give Paper the notify address of that deployment. **The Paper side had
   not been built when this code was written. Step 7 is the first time the two meet.** Read
   section 11 with whoever built it before this step.
5. **Resend:** set `RESEND_API_KEY` and `MULTI_RECEIPT_FROM`; set `MULTI_STAFF_KEY` and
   `MULTI_ALERT_EMAIL`; set `MULTI_ADDRESS_CHECKOUT=on` **on the preview deployment only**.
   Open `/staff/multi`, sign in, and check the green box says "Switched on" with nothing
   listed as missing.

**The happy path**

6. **Price and tax.** On the preview site design a piñata, press "Send to several people",
   add three recipients: one in a registered state, one in an unregistered state, and a
   second in the registered state with an add-on. Check each card shows its own tax (zero
   for the unregistered state), that the per-recipient numbers add up to the total, and
   that the same piñata to one address costs the same on the normal checkout (before tax).
7. **Pay** with Stripe's test card `4242 4242 4242 4242`. Check, in this order:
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
8. **Shipping.** In Paper, buy (test) labels for two units. Check one "shipped" email per
   unit arrives with a working tracking link, and the confirmation page shows the links.
   Then void one label in Paper before its message is delivered if you can arrange it, and
   check no email is sent for it.
9. **Refund.** On the staff page refund the unit that has **not** shipped: check Paper
   shows it cancelled, Stripe shows a refund of exactly that piñata's total, Stripe Tax
   shows a reversal, and the refund email arrives. Then try to refund a **shipped** unit:
   it must refuse until "Refund even if it has already shipped" is ticked.

**The unhappy paths** (each takes a minute; they are the reason this is safe)

10. **Paper down.** Take the Paper test copy offline (or set a wrong `PAPER_INTAKE_URL`
    host), pay for a cart. Check: the buyer still gets the receipt; the staff page says
    "PAID, NOT DELIVERED"; bring Paper back and press "Try again"; the order appears in
    Paper **once**.
11. **Paper refuses.** Give `PAPER_INTAKE_SECRET` a wrong value, pay, and check the staff
    page shows Paper's refusal and stops retrying. Restore the value, "Try again".
12. **No webhook.** Disable the Stripe webhook endpoint, pay, and stay on the confirmation
    page: it must still turn to "Order received" (the page asks Stripe itself). Re-enable.
13. **Double pay.** Press Pay, come back with the browser's Back button, change a message,
    press Pay again. In Stripe the first payment page must show as expired. Pay the second.
    Exactly one payment, one order in Paper.
14. **Discount codes.** With real codes from Shopify, one at a time: a percentage code, a
    fixed-amount code, a free-shipping code, a code with a minimum, an expired code, a
    single-use code that has already been used at Shopify, and a customer-specific code.
    For each, write down what the cart does and compare with the table in 3.4. **The last
    three are the ones I expect to surprise you**: what happens depends on what the hub's
    discount endpoint returns for them, which I could not see.
15. **A forged message.** `curl -X POST` anything to `/api/webhooks/stripe` and
    `/api/webhooks/paper` on the preview site. Both must refuse (400 and 401).
16. **The switch off.** Set `MULTI_ADDRESS_CHECKOUT` to nothing on the preview deployment.
    Check `/send` is "not found", step 4 of the journey shows the old corporate link, the
    normal checkout still works, and the order from step 7 is still visible on its
    confirmation link and on the staff page.

**Going live**

17. Ask the accountant to confirm the tax codes (3.2, point 4) and that Stripe's
    registrations match Shopify's.
18. Decide what to do about hub revenue, stock and review requests for these orders
    (section 5) **before** real orders arrive, or accept that they will be missing.
19. Repeat steps 1–5 with **live** Stripe keys and the real Paper on production, with the
    switch still off. Then switch it on, place one real order to yourself at two addresses,
    watch it through to delivery, and refund one of the two.
20. Keep `MULTI_ALERT_EMAIL` set. A paid order that Paper does not have is the failure that
    matters, and that email is how you hear about it without opening the staff page.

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
17. **A voided label** is not announced. If a label is voided **after** the buyer was
    emailed, the buyer is not told, and the old tracking link stays on their confirmation
    page until a new "shipped" message replaces it.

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
