# Intake: paid orders from the builder (carts with several recipients)

How the builder hands Paper a cart that was **paid through Stripe** and goes
to **several addresses**. There is **no Shopify order** behind it: Paper is
where it is printed, dated, labelled and shipped from.

| Address | What it does |
|---|---|
| `GET /api/intake/catalog` | What Paper takes right now (bodies, shipping titles, limits), to check a cart before charging. |
| `POST /api/intake/orders?dryRun=1` | Checks one cart exactly as the real call would and says each piñata's ship day. Stores nothing. |
| `POST /api/intake/orders` | Takes in one paid cart: one order, one piñata per recipient. |
| `GET /api/intake/orders/{reference}` | Where each piñata of that order stands. |
| `POST /api/intake/orders/{reference}/units/{unitRef}/cancel` | Takes one unshipped piñata off the order. |
| *(Paper calls the builder)* `unit.shipped` | Tells the builder a piñata shipped, with its tracking. |

Code: `src/app/api/intake/orders/**`, `src/app/api/intake/catalog/route.ts`,
`src/lib/intake/contract.ts` and `src/lib/intake/body.ts` (the rules below,
as code), `src/lib/intake/orders.ts`, `src/lib/intake/catalog.ts`,
`src/lib/intake/notices.ts`, `src/lib/intake/job.ts`, `src/lib/intake-auth.ts`.
Tests: `src/lib/intake/intake.integration.test.ts`.

Everything here is **off** until Settings → Orders from other apps is switched
on in Paper. The switch stops **new** orders only:

- Off, `POST /api/intake/orders` (and its dry run) and `GET /api/intake/catalog`
  answer `503` and nothing is stored.
- Orders **already taken** are still looked after while the switch is off:
  `GET` and cancel keep answering, and Paper keeps counting piñatas as
  shipped, taking them off the board, retrying held art and sending
  `unit.shipped` — as long as any such order is neither done nor cancelled,
  or a notice is still waiting to be sent.
- With none of that left, off means nothing of this runs: `GET` and cancel
  answer `503` too.

## What Paper does with a cart

- One cart is **one order** in the channel `builder-multi`. Its number in
  Paper **is** the `reference` you send — one searchable reference everywhere.
- Each entry of `units` is **one piñata** with its own recipient, art,
  message, requested date and carrier.
- It is already paid, so it goes **straight onto the board**; nobody reviews
  it first. Its cards print with the daily run of each piñata's own ship day.
- Each piñata gets **its own ship day**, worked out by exactly the rule a
  Shopify piñata gets (same function, same delivery calendar): from
  `placedAt`, `requestedDate` and the carrier. `shipDay` in the answer is
  that day. A person in Paper may move it later; `GET` always says the day in
  effect.
- Each piñata gets **its own shipping label**, bought through Paper.
- Paper **sends no email** and **takes no payment action**. The builder sends
  the receipt, and the "shipped" email when Paper's `unit.shipped` arrives.
  Money in the request is stored for the record only (see "Money").

## Authentication

```
Authorization: Bearer <PAPER_INTAKE_ORDERS_TOKEN>
```

- The same value is set as `PAPER_INTAKE_ORDERS_TOKEN` in Paper's environment
  and in the builder's. At least 32 characters (make 64:
  `openssl rand -hex 32`). Compared in constant time.
- It is **its own secret**, different from `PAPER_INTAKE_TOKEN` (the portal's
  planned orders): the builder's token cannot create a planned order, and the
  portal's cannot create a paid one.
- Not set in Paper, or shorter than 32 characters: every request gets `503`
  `{ "error": "not set up" }`.
- Missing or wrong token: `401` `{ "error": "unauthorized" }`.
- Right token but the feature is switched off in Paper: `503` with one plain
  sentence in `error` (for `GET` and cancel only while no order of this kind
  is still open — see above).
- Server to server only. Never call it from a browser.

## POST /api/intake/orders

Headers: `Content-Type: application/json`, the token, and

```
Idempotency-Key: <the cart's own id>
```

1 to 200 characters: letters, digits, `.` `_` `:` `-`, starting with a letter
or digit. Missing or malformed: `400`, `"field": "Idempotency-Key"`.

### Body

Unknown fields are **refused** (anywhere in the body), so the builder can
never believe Paper stored something it did not. Text is trimmed — except
`reference` and `unitRef`, which are never touched (see "What Paper echoes
back").

**No control characters.** No text field may hold a C0 control character
(U+0000–U+001F: NUL, a bell, …), except that `message` may hold line breaks
(`\n`, `\r\n`, `\r` — stored as `\n`) and tabs. Refused with `422` and the
field (`units[0].recipient.name`, `units[0].fillings[1]`, …). Line breaks or
tabs at the very start or end of a trimmed field are trimmed away like
spaces.

| Field | Type | Rules |
|---|---|---|
| `channel` | string | **Required.** `"builder-multi"`. Must be a channel Paper lists as allowed to send orders (a row of data in Paper, not code). |
| `reference` | string | **Required.** 3–24 characters, `A–Z a–z 0–9 -`, starting and ending with a letter or digit, no spaces. **Not starting with `B-` or `S-`** in any case (`B-1001`, `b-AB-7`, `S-X`: Paper's own number series). **Not digits only with four or more digits** (`201900`: shaped like a Shopify order number, which a later Shopify order could take; `123` is fine). Unique among **all** orders in Paper, ignoring case. It becomes the order's number, exactly as sent. |
| `placedAt` | string | **Required.** ISO time **with its zone** (`2026-12-08T15:04:05Z`). Not more than 10 minutes in the future. It is the "order time" of the ship-day rule (6 am Central cut-off) — unless it is **more than 6 hours before Paper receives the call**: then the order time is the moment Paper receives it, as a Shopify order is dated from when Paper sees it. Stored as sent, for the record. |
| `buyer.name` | string | **Required.** 1–120. Kept with the payment, for the owner and admins only (see "Money and personal data"). |
| `buyer.email` | string | **Required.** An email, ≤ 254. Owner and admins only. |
| `buyer.phone` | string | Optional, ≤ 32; the same characters as `recipient.phone` (an extension may follow). No digit count. Owner and admins only; never put on a label. |
| `payment.provider` | string | **Required.** `"stripe"`. |
| `payment.paymentIntentId` | string | **Required.** 1–120, letters, digits, `_` `-`. |
| `payment.paidCents` | integer | **Required.** 0 – 100,000,000. |
| `payment.currency` | string | **Required.** `"usd"`. |
| `discount` | object or `null` | **Required** (send `null` when there is none). `{ "code": string 1–80, "cents": integer 0 – 100,000,000 }`. |
| `units` | array | **Required.** 1 to **200** piñatas. |

Each entry of `units`:

| Field | Type | Rules |
|---|---|---|
| `unitRef` | string | **Required.** Your own id for this piñata: 1–64 of `A–Z a–z 0–9 . _ : -`, starting with a letter or digit, no spaces. Unique within the cart, compared exactly (`Unit_01` and `unit_01` are two piñatas). Used in `GET`, cancel and the shipped notice, exactly as sent. |
| `sku` | string | **Required.** 1–64 characters: letters, digits, `+ _ . -`, and **single spaces between words** (no two spaces in a row, no tab or line break; spaces before or after it are trimmed). Starts with a letter or digit. Written `<design>-<body>`, then `+<addition>` for each addition — as on a Shopify line: `CUSTOM-STANDARD`, `CUSTOM-PINK UNICORN`, `CUSTOM-CHONKY+GRAD`. See "SKU and body style" for how the body is read and what Paper stores. |
| `bodyStyle` | string | **Required.** 1–40. Must name the **same body as the SKU**, compared on letters and digits only — case, spaces, hyphens, underscores and other punctuation do not count (`pink unicorn`, `Pink-Unicorn` and `PINK_UNICORN` are one body). The body must be one Paper takes **now** (also compared that way): one the **hub's catalog lists** (admin.betterthanaletter.com sets what is sold); only while the hub cannot be read, one Paper has seen on any order, `STANDARD` or `CHONKY`; and, either way, one in Paper's emergency override (Settings). See "Which bodies Paper takes". A body Paper does not know: `422`, `field` = `units[i].sku`. A body style the SKU does not name: `422`, `field` = `units[i].bodyStyle`. |
| `fillings` | array of strings | **Required** (may be empty). At most 20, each 1–80 characters. Stored and printed as given. |
| `addOns` | array of strings | **Required** (may be empty). At most 20, each 1–80. Stored and printed as given. |
| `art.frontUrl` | string | **Required.** See "Art". |
| `art.hash` | string | **Required.** sha256 of the front image's bytes, 64 hex characters. |
| `art.insideUrl` | string | Optional. The inside (message) image. |
| `art.insideHash` | string | Optional; only with `insideUrl`. sha256 of the inside image. **Strongly recommended**, above all for carts with many inside images (see "Art"). |
| `message` | string or `null` | Optional. At most 5,000 characters (Paper's limit for any message; the card shrinks the type to fit, there is no line count). Empty or missing: no message. |
| `recipient.name` | string | **Required.** 1–80. |
| `recipient.company` | string | Optional, ≤ 80. |
| `recipient.address1` | string | **Required.** 1–100. |
| `recipient.address2` | string | Optional, ≤ 100. |
| `recipient.city` | string | **Required.** 1–60. |
| `recipient.state` | string | **Required.** Two letters: a US state, `DC`, `PR VI GU AS MP`, or military `AA AE AP`. Lower case is taken and stored in upper case (`tx` → `TX`). |
| `recipient.zip` | string | **Required.** `12345` or `12345-6789`. |
| `recipient.country` | string | **Required.** `"US"` (`"us"` is taken too). Paper ships within the United States only. |
| `recipient.phone` | string | **Optional**, for USPS and FedEx (see "The phone on a FedEx label"). ≤ 32 characters: digits, `+ ( ) . -` and spaces, optionally followed by an extension `x12`, `ext 12` or `ext. 12` (1–6 digits); at least 10 digits before the extension. Stored as sent. |
| `requestedDate` | string | **Required.** `YYYY-MM-DD`, a real day, today (Central) or later, at most 400 days ahead. |
| `carrier` | string | **Required.** `"usps"` or `"fedex"`. |
| `shippingTitle` | string | **Required.** 1–120. Must be a title Paper's Settings → Shipping options table knows — the same titles Shopify orders carry (it matches on how the title starts: `USPS…`, `FedEx…`, `Guaranteed…`, `Priority…`, `Within 3 Business Days…`, `Standard Shipping…`). |
| `priceCents` `shippingCents` `taxCents` `discountCents` | integer | **Required.** Each 0 – 10,000,000. |

Also refused, because Paper could not put a label on it:

- `carrier: "fedex"` to a **PO box** (`recipient.address1` / `address2`).
- `carrier: "fedex"` to a **military address** — state `AA`/`AE`/`AP`, city
  `APO`/`FPO`/`DPO`, or a military ZIP. Send those USPS.
- A body style with no label rule for that carrier (today: a Chonky by USPS).

The first two are refused **only while Paper's "FedEx to a PO box goes USPS
Priority" is off** (the catalog's `fedexPoBoxBecomesPriority` says which).
While it is on, such a piñata is **taken** and shipped USPS Priority Mail
instead — see "FedEx to a PO box or a military address" below. A body with
no USPS label (a Chonky) to such an address is still refused.

#### The phone on a FedEx label

FedEx wants a phone number on every label. A FedEx piñata sent this way may
come **without** `recipient.phone`. Its label carries, in this order:

1. `recipient.phone`, when it was sent — without its extension (`x12` /
   `ext 12` is kept on the piñata and shown to staff, but a carrier takes
   the number to call, so the label has the digits before it);
2. otherwise the **FedEx label phone** saved in Paper's Settings → Buying
   labels — the company's own number (owner, 2026-12-08: "it is typically
   our label and not the recipient's … I'm happy with it just being my
   phone number"). It is put on the label only, never stored as the
   recipient's;
3. otherwise **no phone**: the label is asked for without one — the same as
   a Shopify order's label, which Paper buys on the shipment ShipStation
   imported, adding no phone of its own, with the same ship-from location
   (ShipStation's default warehouse). What ShipStation then puts in its
   place is ShipStation's doing; it has not been seen with a FedEx label in
   Paper yet. Setting the FedEx label phone avoids depending on it.

Paper never uses `buyer.phone` for a label. If the builder wants the buyer's
number on a recipient's label, it sends it as that piñata's
`recipient.phone` itself. A USPS label carries `recipient.phone` (without
extension) when there is one, and nothing otherwise.

When `carrier` and `shippingTitle` disagree (a FedEx-named title with
`carrier: "usps"`), **`carrier` wins** — for the ship day and for the label —
exactly as a Shopify line's own `_carrier` does.

**Sums are not checked.** Paper stores the money fields as sent and does not
compare `paidCents` with the units' amounts or with `discount.cents`.

### SKU and body style

The store's own SKUs write a two-word body with a **space**:
`CUSTOM-PINK UNICORN`, `CUSTOM-WHITE UNICORN`. That is what a Shopify line
carries, and Paper reads such a line's body as everything after the **last
hyphen** (before any `+`): `PINK UNICORN`. A SKU written with a hyphen
instead, `CUSTOM-PINK-UNICORN`, would be read on a Shopify line as the design
`CUSTOM-PINK` on a body `UNICORN` — so the SKU alone cannot say which is
meant, and **`bodyStyle` decides**:

1. The SKU must name the body `bodyStyle` names, in one of two ways (each
   compared on letters and digits only):
   - read the way a Shopify line is read — what follows the SKU's last
     hyphen, before any `+` (`CUSTOM-PINK UNICORN` → `PINK UNICORN`;
     `REG` and `GRAD` mean `STANDARD`, as on a Shopify line); or
   - the SKU **ends** in it (before any `+`), starting at the SKU's start or
     right after a hyphen: `CUSTOM-PINK-UNICORN` and `CUSTOM-PINK_UNICORN`
     end in `pink unicorn`. The shortest such ending is the body.
   Neither: `422` on `units[i].bodyStyle`.
2. Paper must know that body (compared the same way). Not: `422` on
   `units[i].sku`.
3. What Paper **stores** on the piñata is what a Shopify line with the
   store's real SKU gives: the body under **one name** — the store's own
   spelling, words with single spaces (`PINK UNICORN`) — and the SKU in
   upper case with that name in the body's place, additions unchanged:
   `CUSTOM-PINK-UNICORN+GRAD` with `pink unicorn` is stored as
   `CUSTOM-PINK UNICORN+GRAD`, body `PINK UNICORN`, addition `GRAD`. So
   cards, pull lists, the hub's feed and the label rules (a Chonky's box, for
   instance) treat it like the same piñata bought through Shopify.

| Sent `sku` | Sent `bodyStyle` | Stored `sku` | Stored body |
|---|---|---|---|
| `CUSTOM-PINK UNICORN` | `pink unicorn` | `CUSTOM-PINK UNICORN` | `PINK UNICORN` |
| `CUSTOM-PINK-UNICORN` | `pink unicorn` | `CUSTOM-PINK UNICORN` | `PINK UNICORN` |
| `custom-white-unicorn+grad` | `White_Unicorn` | `CUSTOM-WHITE UNICORN+GRAD` | `WHITE UNICORN` |
| `CUSTOM-STANDARD` | `standard` | `CUSTOM-STANDARD` | `STANDARD` |
| `CUSTOM-PINK UNICORN` | `unicorn` | refused (`bodyStyle`): the real SKU's body is `PINK UNICORN` | |
| `CUSTOM-PURPLE-DRAGON` | `purple dragon` | refused (`sku`) unless Paper knows `PURPLE DRAGON` | |

- An addition holding a hyphen after a hyphenated body
  (`CUSTOM-PINK-UNICORN+GRAD-CAP`) is refused on `bodyStyle`: a Shopify line
  would read that SKU as another body.
- Nothing about the SKU is echoed back, so the stored spelling changes no
  answer.

### Which bodies Paper takes

The hub is the source of truth for what is sold. Paper reads the bodies from
the hub's one public catalog (`/api/public/catalog`, the same answer Paper
already reads its delivery calendar from, read once and kept five minutes):
each entry of `bodyStyles`, by the body its **`sku`** names with the `CUSTOM-`
prefix taken off (`CUSTOM-PINK UNICORN` → `PINK UNICORN`, `CUSTOM-GRAD` →
`GRAD`), matched with the same equivalence as `bodyStyle` (space, hyphen,
underscore and case do not count). The hub's display `name` ("Pink Uni") is
shown on the order page only and is never matched. A style without `sku` is
matched by its `name` (older hub answers). Paper does not pool bodies: a
`CUSTOM-GRAD` with `bodyStyle` `GRAD` is taken as GRAD; pooling is a stock
matter for the hub.

- The hub answers: exactly the bodies it lists (plus the override below) —
  also when Paper has seen other bodies on past orders.
- A body the hub lists as **out of stock** (`inStock: false`) is **not
  refused**: the cart is paid. The order is taken, and its page in Paper
  says "out of stock at the hub" beside each such piñata.
- The hub does not answer (3 seconds), or answers without a list Paper can
  read: the list read last is used if it is at most a day old; otherwise
  Paper goes by what it always did — every body seen on an order,
  `STANDARD`, `CHONKY`.
- Settings → Orders from other apps → "Emergency override": bodies taken
  whatever the hub says. Empty unless something is wrong in the hub.
- `GET /api/intake/catalog` says which applies now: `bodiesSource`
  (`"hub"` / `"fallback"`), `bodiesAsOf` (when the hub's list in use was
  read) and `bodiesOverride`.

### What Paper echoes back

- **`reference` is always the one you sent**, character for character — in
  the answer to `POST`, in `GET`, in the cancel answer and in every shipped
  notice. It is never an id of Paper's own.
- **`unitRef` is always the one you sent, verbatim**: no trimming, no change
  of case, no re-formatting, no padding or stripping of zeros. `Unit_01`
  comes back as `Unit_01`, `007-a` as `007-a`.
- Because of that, Paper does **not tidy** either of them on the way in. One
  that is not already in the form above — a space before or after it, a
  character outside the list — is **refused** (`422`, `field` =
  `reference` / `units[i].unitRef`), never quietly changed.
- Looking an order up (`GET`, cancel) ignores the case of `reference`; the
  answer still spells it as you sent it. `unitRef` in the cancel address must
  match exactly.
- Paper's own names for the same things are given beside yours, never
  instead: `orderId` and `paperUnitId` in the `POST` answer, and
  `paperOrderNumber` / `paperUnitNumber` in the shipped notice.

### Art

For each piñata Paper copies the front image (and the inside image, when
there is one) into **its own storage while the request is being answered**,
and prints only that copy — never your address.

- Where it may be: `https://` only, no port or credentials, and either
  - the builder's art store, **exact host**
    `yrfds6n4iwscziqm.public.blob.vercel-storage.com`, a path under
    `/builder-art/` or `/library/` ending `.png`, `.jpg`, `.jpeg` or `.webp`;
  - or **this store's own** files on Shopify's CDN,
    `cdn.shopify.com/s/files/1/1116/8788/…` (any other store's files there
    are refused).
- A query string on an art address is allowed (`…/front.png?v=17`) and is
  part of the address Paper fetches and files the copy under.
- A PNG, JPEG or WebP (checked from the bytes, not the name), 1 byte to 12 MB.
- A redirect is followed only to those same two hosts, at most 3 times.
- **Fingerprint.** For a file in the builder's art store the bytes must hash
  to `art.hash` (front) / `art.insideHash` (inside). For a file on Shopify's
  CDN the hash is **recorded, not verified**: the bytes Paper copies are
  whatever that address serves (that CDN may re-encode a file — the same
  rule Shopify orders have always had), so `art.hash` guarantees nothing for
  those.
- An inside image in the builder's store sent **without** `insideHash`: Paper
  downloads it to compute the hash and keeps its copy filed under that hash,
  one image after another, all within the 25 seconds one call is given. If
  one cannot be read in time (or its host does not answer), the call is
  refused with `503` and **no order is made** — but the images already read
  are kept, so the same call sent again does not read them again and gets
  further each time. **Send `insideHash`** whenever you can: then nothing has
  to be read before the order is taken, and an image that cannot be read
  just leaves its piñata held (below) instead of refusing the cart.

What happens when art cannot be copied:

| What went wrong | Answer |
|---|---|
| Wrong host or path, not `https` | `422`, `field` = `units[i].art.frontUrl` / `.insideUrl`. No order is made. |
| The bytes do not match the hash | `422`, `field` = `units[i].art.hash` / `.insideHash`. No order is made. |
| Not found (404/410), not a picture, empty, over 12 MB, forwards elsewhere — found by **this** call | `422`, `field` = `units[i].art.frontUrl` / `.insideUrl`. No order is made. |
| The art host did not answer, answered 5xx, Paper's own image store did not take the copy, or the 25 seconds Paper gives one request ran out | **`200` — the order is taken.** That piñata is **held**: left out of the print run, no label can be bought for it, `GET` says `held`, and it is flagged on Paper's Home page. Paper tries again about once an hour until it is copied. This is so **also when an earlier, refused call found that same file missing** (404) or otherwise unusable: an old answer is not this call's — except a **certain** one (the bytes did not match the hash, or were not a picture), which refuses again with `422`. |

**"No order is made" is not "nothing is stored".** Art Paper copied before
the cart was refused (other piñatas' files, or the same file in an earlier
try) is **kept**: a content-addressed copy, filed by its address and sha256,
printed on nothing unless an order names it. Keeping it is what lets a
corrected cart, or the same call sent again, go through without fetching it
again. No order, piñata, idempotency record or payment record is ever kept
for a refused cart.

A paid order is never lost to a hiccup; art that is *wrong* is refused so it
can be fixed before anything is made. Keep the files at their addresses until
`GET` no longer says `held`.

### Answer

`200`:

```json
{
  "orderId": "bulk:0c4f6c3e-6f3b-4a53-9a57-3f1d2b7a9e10",
  "reference": "M-10042",
  "units": [
    { "unitRef": "u1", "paperUnitId": "bulk-10042-5b0e…", "shipDay": "2026-12-14" },
    { "unitRef": "u2", "paperUnitId": "bulk-10042-91aa…", "shipDay": "2026-12-16" }
  ]
}
```

- `units` are in the order you sent them. `shipDay` is the Central day it
  ships — never a day before today (Central). Paper does **not** refuse a `requestedDate` that cannot be met: it
  ships on the first day it can (the same as for a Shopify order). Offer only
  dates your own delivery rules allow.
- Whether a piñata is held is not in this answer; ask `GET`.
- `carrierChanged` is present **only** on a piñata Paper ships another way
  than the `carrier` you sent (today: FedEx to a PO box or a military
  address, shipped USPS Priority Mail — see "FedEx to a PO box or a
  military address"). Absent on every other piñata, so an answer without
  such a piñata is exactly what it always was:

```json
{ "unitRef": "u2", "paperUnitId": "bulk-10042-91aa…", "shipDay": "2026-12-11",
  "carrierChanged": { "fromCarrier": "fedex", "toCarrier": "usps", "service": "USPS Priority Mail",
                      "reason": "po_box", "reasonText": "FedEx does not deliver to PO boxes; sent by USPS Priority instead." } }
```

### FedEx to a PO box or a military address

FedEx does not deliver to PO boxes or to military addresses (APO, FPO,
DPO). What Paper does with `carrier: "fedex"` to one depends on a switch in
Paper's Settings (Shipping options → "FedEx to a PO box or a military
address goes USPS Priority"; it works only together with "One carrier per
piñata"). `GET /api/intake/catalog` says which is in force:
`fedexPoBoxBecomesPriority`.

- **Off** (`fedexPoBoxBecomesPriority: false`, the default): refused, `422`
  on `units[i].recipient.address1` (PO box) or `units[i].recipient.state`
  (military address), as it always was.
- **On** (`true`): the piñata is **taken** and shipped by **USPS Priority
  Mail** instead.
  - The condition: `carrier` is `"fedex"` and the recipient is a **military
    address** (state `AA`/`AE`/`AP`, city `APO`/`FPO`/`DPO`, or a military
    ZIP: `090`–`098`, `340`, `962`–`966`) → `reason: "military"`; else a
    **PO box** in `address1` or `address2` (`PO Box 12`, `P.O. Box 12`,
    `POB 12`, …) → `reason: "po_box"`.
  - A body with **no USPS label** (today a Chonky) to such an address is
    still refused, as above.
  - Its ship day is worked out for USPS (the same rule as any USPS piñata:
    five mailing days before the day asked), so `shipDay` may be earlier than
    the FedEx one would have been.
  - The answer to `POST`, the dry run and `GET` carry
    `carrierChanged: { fromCarrier, toCarrier, service, reason, reasonText }`
    on that piñata, and Paper sends **one** signed `unit.carrier_changed`
    notice for it (below).
  - **USPS Priority Mail is not a guaranteed-date service**: it usually takes
    1–3 days, with no promised day and no Saturday delivery promise. **Paper
    changes no price**: what was paid (`shippingCents`) is untouched, and any
    refund or difference is yours to decide.
  - **What a receiver should do:** tell the buyer that this piñata goes by
    USPS Priority Mail because FedEx cannot deliver to that address, that it
    may arrive a day or two either side of the day asked for, and — if you
    charged for FedEx — whether you refund the difference. Nothing needs to
    be sent back to Paper.
- If a person in Paper later corrects the address to a street address, the
  switch is undone: the piñata goes back to FedEx, its ship day is worked out
  again, `GET` no longer shows `carrierChanged`, and a second
  `unit.carrier_changed` notice says so (`reason: "address_corrected"`).
- If a person in Paper sets how one piñata ships (its page, "Ships by"),
  `GET`'s `carrier` follows it and a `unit.carrier_changed` notice with
  `reason: "staff"` is sent.

### Idempotency

- The **same Idempotency-Key with the same body** always gets the **same
  answer, byte for byte**, and makes nothing — however often, and also when
  two copies arrive at the same moment (the second waits for the first).
  "The same body" means the same JSON content; key order does not matter.
- The same key with a **different body**: `409`. The first one stands.
- The same `reference` under a **different key**: `409`, `"field": "reference"`.
- Only a call that was **taken** is remembered. After a `4xx` you may send a
  corrected body under the same key.
- Retrying after a timeout, a `500` or a `503` is always safe.

### Errors

Every refusal is `{ "error": "<one sentence>", "field": "<path>" }` (`field`
only when one field is at fault). `field` is a path such as
`units[3].recipient.zip`, `buyer.email`, `reference`, `Idempotency-Key`, or
`(body)` / `units[0]` for an unknown field at that place. **The value that was
sent is never in the answer.** The whole cart is refused on the first problem
found; no order, piñata or record of the call is stored (art already
copied may be kept — see "Art").

| Status | When |
|---|---|
| `400` | Not JSON; a field missing, of the wrong type, or unknown; no or a malformed `Idempotency-Key`; a `dryRun` that is not `1`/`true`. |
| `401` | Missing or wrong token. |
| `409` | This key was used for a different body; or this `reference` is already an order. |
| `413` | Body over 2,000,000 **bytes** (counted as it arrives, or as `Content-Length` says; refused before it is parsed). |
| `422` | A value Paper will not take (the rules above), or art that is wrong. |
| `500` | Paper could not save it. No order was made; send it again. |
| `503` | Token not set up in Paper; the feature is switched off; or an inside image without `insideHash` could not be read just now. Send it again later. |

### Example

```
POST /api/intake/orders
Authorization: Bearer …
Idempotency-Key: cart_7f3k2q
Content-Type: application/json

{
  "channel": "builder-multi",
  "reference": "M-10042",
  "placedAt": "2026-12-08T15:04:05Z",
  "buyer": { "name": "Sam Buyer", "email": "sam.buyer@example.com", "phone": "512-555-0100" },
  "payment": { "provider": "stripe", "paymentIntentId": "pi_3TestOnly0000", "paidCents": 10774, "currency": "usd" },
  "discount": { "code": "HOLIDAY10", "cents": 800 },
  "units": [
    {
      "unitRef": "u1",
      "sku": "CUSTOM-STANDARD",
      "bodyStyle": "standard",
      "fillings": ["Assorted candy"],
      "addOns": [],
      "art": {
        "frontUrl": "https://yrfds6n4iwscziqm.public.blob.vercel-storage.com/builder-art/cart-7f3k2q-aaaa/front.png",
        "hash": "9f2c…64 hex…"
      },
      "message": "Happy birthday!\nFrom all of us",
      "recipient": { "name": "Ana Example", "address1": "1 Test Way", "city": "Austin", "state": "TX", "zip": "78701", "country": "US" },
      "requestedDate": "2026-12-19",
      "carrier": "usps",
      "shippingTitle": "USPS First Class",
      "priceCents": 3999, "shippingCents": 700, "taxCents": 388, "discountCents": 400
    },
    {
      "unitRef": "u2",
      "sku": "CUSTOM-STANDARD",
      "bodyStyle": "standard",
      "fillings": ["Assorted candy"],
      "addOns": ["Confetti"],
      "art": {
        "frontUrl": "https://yrfds6n4iwscziqm.public.blob.vercel-storage.com/builder-art/cart-7f3k2q-aaaa/front.png",
        "hash": "9f2c…64 hex…",
        "insideUrl": "https://yrfds6n4iwscziqm.public.blob.vercel-storage.com/builder-art/cart-7f3k2q-aaaa/inside.png",
        "insideHash": "41d0…64 hex…"
      },
      "message": null,
      "recipient": {
        "name": "Bo Example", "company": "Example Co", "address1": "22 Sample Street", "address2": "Suite 4",
        "city": "Denver", "state": "CO", "zip": "80202", "country": "US", "phone": "303-555-0101"
      },
      "requestedDate": "2026-12-18",
      "carrier": "fedex",
      "shippingTitle": "FedEx delivery",
      "priceCents": 3999, "shippingCents": 1200, "taxCents": 0, "discountCents": 400
    }
  ]
}
```

A refusal:

```json
{ "error": "A ZIP is five digits, or ZIP+4.", "field": "units[1].recipient.zip" }
```

## POST /api/intake/orders?dryRun=1 — check a cart before charging

The same address, method, token and body as the real call, with `?dryRun=1`
(or `?dryRun=true`; the name may be written in any case). It runs **every
check the real call runs that needs nothing fetched or stored**:

- the token and the switch (`401` / `503`), the body's size and JSON;
- the channel; the whole body against the rules above — fields, types,
  limits, unknown fields, text with control characters, references,
  `unitRef`s, SKU and body style against the bodies Paper knows, shipping
  titles against Paper's table, addresses, PO box and military rules for
  FedEx, phones, the label rule
  per body and carrier, dates, amounts;
- the art addresses (host, path, `https`) and the shape of the hashes;
- that `reference` is not already an order (`409`, `field` = `reference`).

It does **not** download art: bytes, fingerprints and "is it a picture" are
checked on the real call only (a dry run that passes can still be refused
there with `422` on `units[i].art.…`, or taken with a piñata held).

`200`:

```json
{ "ok": true, "units": [ { "unitRef": "u1", "shipDay": "2026-12-14" }, { "unitRef": "u2", "shipDay": "2026-12-16" } ] }
```

`shipDay` is worked out by the same function as on the real call, from the
same order time; sent within the same Central day and before anything in
Paper changes, the real call gives the same days. Otherwise the same
`4xx { error, field? }` the real call would give, word for word.

- **No `Idempotency-Key`** is needed; one that is sent is ignored and not
  remembered. The dry run creates no order, no piñata, no art copy, no
  idempotency record and no log row: it reads only.
- `dryRun` with any other value (`0`, empty, `yes`) is refused with `400`,
  `field` = `dryRun` — never taken as a real order.

## GET /api/intake/catalog — what Paper takes right now

Same token, same switch (`401` / `503` as above). Reads only; nothing about
a person, an order, money or a secret is in it. Answered with
`Cache-Control: private, max-age=300`: keep it **up to five minutes**, then
ask again (Paper's Settings can change).

```json
{
  "channel": "builder-multi",
  "channels": ["builder-multi"],
  "today": "2026-12-08",
  "cacheSeconds": 300,
  "bodies": ["CHONKY", "PINK UNICORN", "STANDARD", "WHITE UNICORN"],
  "bodiesSource": "hub", "bodiesAsOf": "2026-12-08T15:00:00.000Z", "bodiesOverride": [],
  "sku": { "maxLength": 64, "pattern": "^[A-Za-z0-9][A-Za-z0-9+_.-]*(?: [A-Za-z0-9+_.-]+)*$", "rule": "…in words…" },
  "bodyStyle": { "maxLength": 40, "compared": "letters and digits only: …" },
  "shippingTitles": [ { "title": "fedex", "carrier": "fedex" }, { "title": "usps", "carrier": "usps" } ],
  "carriers": ["usps", "fedex"],
  "fedexNeedsRecipientPhone": false,
  "fedexPhoneWithoutRecipientPhone": "settings",
  "noLabel": [ { "body": "CHONKY", "carrier": "usps" } ],
  "fedexRefusedTo": ["a PO box", "a military address (…)"],
  "fedexPoBoxBecomesPriority": false,
  "limits": {
    "unitsPerCart": 200, "messageChars": 5000,
    "referencePattern": "…", "referenceRefused": ["…"], "unitRefPattern": "…", "idempotencyKeyPattern": "…",
    "listItems": 20, "listItemChars": 80,
    "unitCentsMax": 10000000, "paidCentsMax": 100000000, "discountCentsMax": 100000000,
    "requestedDateDaysAhead": 400, "placedAtFutureMinutes": 10, "placedAtTrustedHours": 6,
    "bodyBytes": 2000000, "states": ["AA", "AE", "…"], "countries": ["US"],
    "phonePattern": "…", "phoneMinDigits": 10, "phoneMaxChars": 32,
    "art": { "builderHost": "…", "builderPathPattern": "…", "storeHost": "cdn.shopify.com", "storePathPrefix": "…", "maxBytes": 12582912, "types": ["image/png", "image/jpeg", "image/webp"] }
  }
}
```

| Field | Means |
|---|---|
| `channel`, `channels` | The channel(s) that may send orders now; `channel` is `builder-multi` when it is one. |
| `today` | Today in Central time: the first day `requestedDate` may be. |
| `bodies` | Every body Paper takes now, each under its one name. A `bodyStyle` is taken when it names one of these (letters and digits only) and the SKU names it too (see "SKU and body style"). |
| `bodiesSource`, `bodiesAsOf`, `bodiesOverride` | Where `bodies` comes from: `"hub"` (read at `bodiesAsOf`, at most a day old) or `"fallback"` (`bodiesAsOf` null: the hub could not be read); and the bodies Settings' emergency override adds. See "Which bodies Paper takes". |
| `sku` | The SKU rule: `pattern` is the regular expression Paper uses (after trimming), `maxLength` its length. |
| `shippingTitles` | Paper's shipping options table: a `shippingTitle` is taken when, in lower case with single spaces, it **starts with** one of these `title`s (the longest that fits decides). `carrier` is what that row ships by; the piñata's own `carrier` still decides its label and day. |
| `fedexNeedsRecipientPhone` | Always `false` now: a FedEx piñata may come without `recipient.phone`. Kept so a sender that reads it still works. |
| `fedexPhoneWithoutRecipientPhone` | What such a label carries: `"settings"` (the FedEx label phone is set) or `"shipstation"` (none set: asked for without a phone). |
| `noLabel` | Body and carrier pairs with no label rule (to an ordinary address): refused on `units[i].carrier`. |
| `fedexRefusedTo` | Where FedEx is refused. Empty while `fedexPoBoxBecomesPriority` is `true`. |
| `fedexPoBoxBecomesPriority` | `true`: FedEx to a PO box or a military address is taken and shipped USPS Priority Mail (`carrierChanged`, and a `unit.carrier_changed` notice). `false`: refused. See "FedEx to a PO box or a military address". |
| `limits` | The fixed limits of this document, from the same constants the checks use. Patterns are JavaScript regular expressions as text. |

The catalog cannot say whether a `reference` is free or whether art will
copy: the dry run answers the first, only the real call the second.

## GET /api/intake/orders/{reference}

`200`:

```json
{
  "orderId": "bulk:0c4f6c3e-6f3b-4a53-9a57-3f1d2b7a9e10",
  "reference": "M-10042",
  "units": [
    { "unitRef": "u1", "status": "scheduled", "shipDay": "2026-12-14", "carrier": "usps" },
    {
      "unitRef": "u2", "status": "shipped", "shipDay": "2026-12-16", "carrier": "fedex",
      "trackingNumber": "794600000001",
      "trackingUrl": "https://www.fedex.com/fedextrack/?trknbr=794600000001"
    }
  ]
}
```

`404` when Paper holds no order with that reference (matched ignoring case).
`401` / `503` as above. Nothing about a person or about money is in the answer.

`status` is only what Paper itself knows:

| `status` | Means |
|---|---|
| `held` | Its art is not copied into Paper yet (or, later, could not be kept). Not printed, not labelled. |
| `scheduled` | On the board of its ship day. |
| `in_production` | Cut into a print run: its card is being printed and it is being made. Still cancellable. |
| `labelled` | Its shipping label is bought (a real label, bought through Paper), ahead of its ship day. `trackingNumber` and `trackingUrl` are present. |
| `shipped` | Paper counts it as shipped: its label is bought **and its ship day has come** (6 am Central on that day, or later), or a person in Paper marked it shipped. |
| `cancelled` | Taken off the order — by the cancel call or by a person in Paper — or the whole order was cancelled in Paper. |

- `shipDay` is the day in effect now (a person may have moved it).
- `carrier` is what you sent until there is a label, then the label's carrier
  — except for a piñata Paper ships another way (`carrierChanged` is then
  present, and `carrier` is `toCarrier`) or one a person in Paper set to
  ship another way.
- `carrierChanged` — the same object as in the `POST` answer — is present
  only on a piñata switched from FedEx to USPS Priority for a PO box or a
  military address, for as long as it is.
- `trackingUrl` is the carrier's public page:
  `https://www.fedex.com/fedextrack/?trknbr=…` or
  `https://tools.usps.com/go/TrackConfirmAction?tLabels=…`.
- Paper does not know when a carrier scanned or delivered a parcel.
- A status can go **back**: if a label bought through Paper is voided after
  `labelled` or `shipped`, the piñata is `scheduled` again, without tracking
  (a piñata that was already `shipped` goes back within about ten minutes of
  the void). That is so also when a person pressed "Mark shipped" while that
  label stood: the mark is recorded as the label's shipment. Only a piñata
  marked shipped with **no** label of Paper's (its label made outside Paper)
  stays `shipped` for good.
- A piñata that is `shipped` cannot get another label in Paper, cannot be
  cancelled, and its order cannot be cancelled as a whole.

## POST /api/intake/orders/{reference}/units/{unitRef}/cancel

No body. Takes one piñata off the order.

| Answer | When |
|---|---|
| `200` `{ "reference", "unitRef", "status": "cancelled" }` | It is cancelled now — or already was (the call is idempotent, also when two cancels of it arrive at the same moment). |
| `404` | No such order or piñata. |
| `409` `{ "error", "status" }` | It has its label (`labelled`), a label is being bought for it right now (also one started in the very moment of the cancel: the removal checks again in the same database statement), or it has `shipped`. A person in Paper must void the label first; a piñata marked shipped by hand cannot be cancelled. `status` is where it stands now. |

- `held`, `scheduled` and `in_production` piñatas can be cancelled. One
  already cut into a print run may have its card printed: the run's page in
  Paper then says "removed — pull this card".
- When the last piñata of an order is cancelled, the order is cancelled.
- **Paper refunds nothing.** The refund is the builder's (Stripe's) to make.
- There is no un-cancel, and no call to change a piñata (address, message,
  date). A person in Paper can edit those on the order's page.

## Shipped notice (Paper → builder)

When a piñata of the order is `shipped`, Paper sends **one** request to the
channel's notify address:

```
POST <notify address>
Content-Type: application/json
X-Paper-Signature: sha256=<hex>
X-Paper-Event: unit.shipped
X-Paper-Event-Id: 3d5f2c1e-7b8a-4c0d-9e1f-2a3b4c5d6e7f

{"event":"unit.shipped","eventId":"3d5f2c1e-7b8a-4c0d-9e1f-2a3b4c5d6e7f","reference":"M-10042","unitRef":"u2","paperOrderNumber":"M-10042","paperUnitNumber":2,"carrier":"fedex","trackingNumber":"794600000001","trackingUrl":"https://www.fedex.com/fedextrack/?trknbr=794600000001","shippedAt":"2026-12-16T12:00:00.000Z"}
```

| Field | Type | Means |
|---|---|---|
| `event` | string | `"unit.shipped"`. (The other event, `unit.carrier_changed`, is below.) |
| `eventId` | string (uuid) | This event. The same on every try. |
| `reference` | string | **Your** order reference, exactly as you sent it. |
| `unitRef` | string | **Your** id for the piñata, verbatim as you sent it. |
| `paperOrderNumber` | string | The order's number as Paper's screens show it. For an order sent this way it equals `reference`. |
| `paperUnitNumber` | integer | The piñata's row number in Paper (1 for the first entry of `units`, 2 for the second, …). Staff call the piñata `<paperOrderNumber>-<paperUnitNumber>`, and its label and card say the same. |
| `carrier` | string | `"usps"` or `"fedex"` — the carrier of the label. |
| `trackingNumber`, `trackingUrl` | string or `null` | The label's tracking. |
| `shippedAt` | string | ISO time, UTC. |

**A receiver must ignore fields it does not know.** Paper may add fields to
this body later (as `paperOrderNumber` and `paperUnitNumber` were added);
it will not remove or rename one.

- **Signature:** HMAC-SHA256 of the **raw body bytes** with the channel's
  secret, hex, after `sha256=`. Verify it on the raw body before parsing, in
  constant time. The secret is `PAPER_NOTIFY_SECRET_BUILDER_MULTI` in Paper's
  environment (≥ 32 characters) and the same value in the builder's. It is
  never stored in Paper's database.
- **Answer any `2xx`** to say it was taken. Anything else — another status, a
  redirect (never followed), no answer within 8 seconds — is tried again:
  up to **10** tries, waiting 5, 10, 20, 40, 80, 160, 320 minutes and then 6
  hours between them (sent by a job that runs every ten minutes, so add up to
  ten minutes to each). After that it is marked given-up in Paper, flagged on
  Paper's Home page, and a person presses "Send again".
- **Every try carries the same `eventId` and the same bytes.** Delivery is
  at-least-once: keep the `eventId`s you have handled and answer `2xx` to one
  you have seen. Notices for different piñatas may arrive in any order.
- `shippedAt` is the later of when the label was bought and 6:00 am Central
  on the piñata's ship day; for a piñata a person marked shipped, that moment.
- `trackingNumber` and `trackingUrl` are `null` only for a piñata a person
  marked shipped, with no label bought through Paper standing, without
  typing a tracking number (its label was made outside Paper). A piñata
  marked shipped while its Paper label stood is announced with that label's
  tracking, and a later void of it is not announced (above).
- **One event per shipment.** If a label is voided and another is bought for
  the same piñata, that is a second shipment: a second `unit.shipped` with a
  **new** `eventId` and the new tracking. The newest one is the truth.
- **A voided label is not announced.** After a void, `GET` shows the piñata `scheduled` again without tracking; ask
  `GET` when you need to be sure.
- Sent only to the address saved in Paper's Settings. That address must be
  plain `https` to a named site on the internet on the usual port: Paper
  refuses to save one with a port, a user name or password, an IP address
  (also one hidden in a name such as `127.0.0.1.nip.io` or
  `10-0-0-1.sslip.io`), `localhost`, or a name under `.local`, `.localhost`,
  `.internal`, `.lan` and the like (a trailing dot is ignored). With no address or no
  secret set, nothing is sent and the notices wait; none is lost.

**Other channels later.** The outbox is per channel: each channel has its own
notify address and its own secret, and the same signed `unit.shipped` body
goes to whichever channel the order belongs to. It is designed so the portal
can receive it too, but that is **not built and not switched on**: today only
orders that arrived through `POST /api/intake/orders` produce notices. For a
portal order, `reference` would be the reference the portal supplied (its
`dealRef` today), and there would be no sender unit reference — its rows are
entered in Paper, not sent — so `unitRef` would be `null` and
`paperUnitNumber` (with `paperOrderNumber`) the way to match a piñata.
`POST /api/intake/planned` is unchanged by all of this.

## Carrier changed notice (Paper → sender)

When Paper ships a piñata by another carrier than the one you sent — today:
FedEx to a PO box or a military address goes USPS Priority Mail, while that
switch is on (see "FedEx to a PO box or a military address") — it sends
**one** request per change to the same notify address, from the same outbox,
with the same signing, retries and "Send again" as `unit.shipped`:

```
POST <notify address>
Content-Type: application/json
X-Paper-Signature: sha256=<hex>
X-Paper-Event: unit.carrier_changed
X-Paper-Event-Id: 8a1c0e2b-4d5f-4a6b-9c7d-0e1f2a3b4c5d

{"event":"unit.carrier_changed","eventId":"8a1c0e2b-4d5f-4a6b-9c7d-0e1f2a3b4c5d","reference":"M-10042","unitRef":"u2","paperOrderNumber":"M-10042","paperUnitNumber":2,"fromCarrier":"fedex","toCarrier":"usps","service":"USPS Priority Mail","reason":"po_box","reasonText":"FedEx does not deliver to PO boxes; sent by USPS Priority instead.","changedAt":"2026-12-08T15:04:06.000Z"}
```

| Field | Type | Means |
|---|---|---|
| `event` | string | `"unit.carrier_changed"`. |
| `eventId` | string (uuid) | This change. The same on every try. |
| `reference` | string | **Your** order reference, exactly as you sent it. |
| `unitRef` | string or `null` | **Your** id for the piñata, verbatim; `null` only for an order whose sender gave none (not one sent this way). |
| `paperOrderNumber`, `paperUnitNumber` | string, integer | As in `unit.shipped`. |
| `fromCarrier`, `toCarrier` | string | `"usps"` or `"fedex"`: what it shipped by before, and what it ships by now. |
| `service` | string | The service it ships by now: `"USPS Priority Mail"`, `"USPS First Class Mail"` or `"FedEx 2Day"`. |
| `reason` | string | A code. `"po_box"` and `"military"`: FedEx does not deliver there. Others may be added later; today also `"address_corrected"` (the address was corrected to one FedEx delivers to, so it is FedEx again) and `"staff"` (a person in Paper set how it ships). **Treat a code you do not know as "the carrier changed; see `reasonText`".** |
| `reasonText` | string | One plain sentence, fit to show a person. |
| `changedAt` | string | ISO time, UTC: when Paper made the change. |

- **One notice per change**, never one per look: a second notice for the
  same piñata means a second change (for instance the address corrected
  back), and the newest one is the truth. `GET` always says where it stands.
- **USPS Priority Mail is not a guaranteed-date service, and Paper changes
  no price.** What to tell the buyer, and whether to refund a difference,
  is yours (see "FedEx to a PO box or a military address").
- Signature, `2xx`, retries, at-least-once delivery, "ignore fields you do
  not know": exactly as for `unit.shipped`. A receiver that does not handle
  this event should still answer `2xx` (or it will be tried ten times and
  flagged in Paper).
- Sent only while the order's channel is connected in Paper, as `unit.shipped` is.

## Finding an order in Paper

Paper's search box finds an order sent this way by:

| What is typed | Who finds it |
|---|---|
| `reference`, in any case, with or without its punctuation (`M-10042`, `m10042`) | everyone who may search orders |
| a piñata's piece number, `<reference>-<row>` (`M-10042-2`), as on its card and label | everyone who may search orders |
| a piñata's floor name as the floor shows it (`Order M-10042 — 2 of 3`) | everyone who may search orders |
| a piñata's `unitRef`, exactly, in any case | everyone who may search orders |
| `payment.paymentIntentId` (`pi_…`), exactly | **owner and admins only**; anyone else finds nothing by it |

`reference` **is** the order's number in Paper: there is no second number.
`buyer.name`, `buyer.email` and `buyer.phone` are never searchable. The
order's page shows the reference, each piñata's floor name and `unitRef`,
and — to the owner and admins — the payment id. The warehouse (the
fulfillment tier) sees the order number, piece numbers and floor names on
the floor; it may search only if the owner opens search to it, and never
finds anything by a payment id.

## Money and personal data

- Paper stores `buyer.name`, `buyer.email`, `buyer.phone`, `payment.*`,
  `discount` and each unit's four amounts **for the record only**, in two
  tables of their own.
  They are shown to Paper's owner and admins, on the order's page, and to
  nobody else: not the warehouse, not staff, not on a board, a card, a print
  run, an export, the hub's feed, a log line or the action log.
- The order's **client** in Paper — on the board, cards, print runs, the
  floor and the order's page — is the channel's name ("Builder — several
  recipients"), and its name is `Order <reference>`: never the buyer.
  Recipients, messages and art are handled like those of every other order.
- Paper takes **no payment action**: it charges nothing, refunds nothing and
  never talks to Stripe.

## What the builder should know about how Paper treats these orders

- **Ship day.** Same rules as a Shopify order (FedEx 2Day: the latest open
  day that arrives exactly on the date, with Saturday delivery for a Saturday;
  USPS: five mailing days before the date; never before the next open day
  after the order time, 6 am Central cut-off). The order time is `placedAt`,
  or the moment Paper received the call when `placedAt` is more than 6 hours
  older than that. A ship day is never in the past.
- **Saturday.** A FedEx piñata asked for a Saturday is labelled with FedEx
  Saturday delivery. Paper does **not** ask FedEx first whether it delivers
  there on Saturdays (it does that only for Shopify orders). Offer a FedEx
  Saturday only where FedEx delivers one.
- **Changing the shipping service** after payment is not something Paper
  does for these orders: the builder took the money. A person in Paper can
  move a ship day; anything that changes what the buyer paid is the builder's.
- **Emails.** None from Paper or Shopify. The builder sends them.

## Setting it up (a person, not this app)

1. Apply migration `drizzle/0032_intake_orders.sql` (`bun run db:apply`). It
   only adds tables and the `builder-multi` channel.
2. Make two secrets (`openssl rand -hex 32`, twice). Set
   `PAPER_INTAKE_ORDERS_TOKEN` and `PAPER_NOTIFY_SECRET_BUILDER_MULTI` in
   Paper's Vercel project and the same two values in the builder's. Redeploy.
3. In Paper: Settings → Orders from other apps → save the builder's notify
   address (https), then switch the feature on.
4. Buying real labels must be allowed in Paper (Settings → Buying labels) for
   Paper to label these piñatas; until then a person makes the label by hand
   and presses "Mark shipped" on the order's page.
5. **Set the FedEx label phone before turning FedEx orders from other apps
   on:** Settings → Buying labels → "FedEx label phone" — the company's
   number. It goes on every FedEx label of such a piñata whose recipient has
   no phone.

## Changes since the first version (2026-12-08)

Everything the first version accepted is still accepted with the same
meaning, **except** the five narrowings marked ✱, each of which closes a
way a paid cart could break Paper or be mistaken for something else.

**Asked for by the builder**

1. **SKUs and body styles with a space.** `sku` may hold single spaces
   between words (`CUSTOM-PINK UNICORN`, the store's own SKUs). The
   hyphenated spelling (`CUSTOM-PINK-UNICORN` with `bodyStyle`
   `pink unicorn`) means the same piñata: `bodyStyle` decides what a
   hyphenated SKU's body is. Paper stores the store's own spelling
   (`CUSTOM-PINK UNICORN`, body `PINK UNICORN`). See "SKU and body style".
2. **FedEx without a recipient phone** is taken (it was refused). The label
   carries the FedEx label phone from Settings → Buying labels (the
   company's number), or, with none set, is asked for without a phone as a
   Shopify order's is; never the buyer's.
   Phones may end in an extension (`x12`, `ext 12`, `ext. 12`), stored as
   sent and left off the label. See "The phone on a FedEx label".
3. **Checking a cart before charging:** `POST /api/intake/orders?dryRun=1`
   (every check that needs nothing fetched or stored, and each piñata's ship
   day; stores nothing, needs no `Idempotency-Key`) and
   `GET /api/intake/catalog` (what Paper takes right now; keep it up to five
   minutes).

4. **Which bodies are taken is the hub's:** the bodies its catalog lists;
   the bodies seen on Paper's orders only while the hub cannot be read; a
   Settings override for emergencies. ✱ A body Paper has seen on an order
   but the hub does not list is refused while the hub answers. See "Which
   bodies Paper takes".

5. **Every identifier is findable in Paper:** the search box finds such an
   order by its `reference` with or without punctuation and in any case
   (`m10042`), each piñata by its piece number (`M-10042-2`), its floor name
   (`Order M-10042 — 2 of 3`) or its `unitRef`; by `payment.paymentIntentId`
   for Paper's owner and admins only. The order's page shows the reference,
   each piñata's floor name and `unitRef`, and (owner and admins) the
   payment id. Nothing changes in what the builder sends.

**From the review of the first version**

6. ✱ `reference` may not **start** with `B-` or `S-` in any case (it was:
   not be exactly `B-<digits>` / `S-<digits>`), and may not be **digits
   only with four or more digits**.
7. ✱ No C0 control characters in any text (NUL, bell, …); `message` keeps
   line breaks and tabs. `422` with the field (a NUL used to give a `500`
   that retrying could never get past).
8. ✱ Art on `cdn.shopify.com` only under this store's own files
   (`/s/files/1/1116/8788/…`), not any store's; its hash is recorded, not
   verified.
9. ✱ FedEx to a PO box written `POB 12` is refused too (the label code's
   own PO-box rule), as `PO Box 12` always was.
10. A `placedAt` more than 6 hours before Paper receives the call is not the
   order time: the moment Paper receives it is. A `shipDay` is never in the
   past.
11. `413` counts **bytes** (2,000,000), before parsing.
12. Switching the feature off stops **new** orders only: `GET`, cancel, the
    shipped look and `unit.shipped` notices go on for orders already taken
    until each is done or cancelled.
13. Two cancels of one piñata at the same moment both get `200`; a cancel
    racing a label purchase gets `409` and no label is left on a cancelled
    piñata. A piñata marked shipped by hand cannot be cancelled (`409`).
14. A piñata marked shipped while its Paper label stood goes back to
    `scheduled` if that label is voided, and no notice without tracking is
    sent for it.
15. An art host that does not answer leaves the piñata **held** (`200`) even
    when an earlier refused call found that file missing; only a certain
    verdict (bytes not matching the hash, not a picture) refuses again.
    Inside images read without `insideHash` are kept, so the same call sent
    again after a `503` gets further; `insideHash` is strongly recommended.
16. Art copies made before a cart was refused are kept (content-addressed,
    used by nothing unless an order names them); the order itself never is.
17. The notify address must be plain `https` to a named site on the usual
    port (no IP address, also not hidden in a name; no `localhost`, `.local`,
    `.internal`, `.lan`, …).
18. The order's client in Paper is the channel's name, never `buyer.name`.
19. Written down, unchanged: lower-case `state` / `country` are taken; art
    addresses may carry a query string; `discount.cents` is at most
    100,000,000.

20. **Bodies are matched on the hub's `sku`, not its display name** (added later on 2026-12-08): see "Which bodies Paper takes". `bodiesSource` is unchanged (`hub` | `fallback`). Before this, a hub display name that differed from the SKU spelling ("Pink Uni" on `CUSTOM-PINK UNICORN`) made that body impossible to send.

**Carrier changes (owner's decision, 2026-12-08)**

21. **FedEx to a PO box or a military address** is refused as before while
    Paper's "FedEx to a PO box goes USPS Priority" is off. While it is on, it
    is taken and shipped **USPS Priority Mail** (not a guaranteed-date
    service; Paper changes no price): the `POST` answer, the dry run and
    `GET` carry `carrierChanged: { fromCarrier, toCarrier, service, reason,
    reasonText }` on that piñata (`reason`: `po_box` or `military`), its
    `shipDay` is worked out for USPS, and a signed `unit.carrier_changed`
    notice is sent once (see "Carrier changed notice"). A Chonky to such an
    address is still refused. The catalog's new `fedexPoBoxBecomesPriority`
    says which rule is in force, and `fedexRefusedTo` is empty while it is.
    Nothing changes in what the builder sends; every new field is absent
    where it does not apply.
