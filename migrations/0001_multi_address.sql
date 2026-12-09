-- Several recipients in one cart, paid through Stripe (MULTI_ADDRESS_CHECKOUT).
--
-- The builder had no database before this. These tables hold a cart from
-- the moment the buyer presses "Pay" until every piñata has been handed to
-- fulfillment (Paper Next, or a Shopify order each): what was charged, who
-- each piñata goes to, and how far the hand-off, the tax record, the emails
-- and any refund have got. Money is integer cents everywhere.
--
-- Safe to run more than once. Run with: npm run db:migrate

create sequence if not exists builder_multi_ref_seq start 1001;

create table if not exists builder_multi_carts (
  id                  text primary key,            -- mc_…
  ref                 text not null unique,        -- MA-1001: the order's reference everywhere
  fulfillment         text not null check (fulfillment in ('paper', 'shopify')),  -- where it goes after payment
  token               text not null unique,        -- unguessable: the buyer's confirmation link
  client_key          text not null unique,        -- the browser's key for this attempt (no double carts)
  content_hash        text not null,               -- what was in the cart when the key was first used
  status              text not null check (status in ('awaiting_payment', 'paid', 'expired')),
  needs_review        text,                        -- set when a person has to look (amount differs, dispute, …)
  host                text not null,
  buyer_email         text not null,
  buyer_name          text,
  buyer_phone         text,                        -- for the carrier (FedEx needs one on every label)
  marketing_opt_in    boolean,                     -- the buyer ticked "send me news and offers" (null: carts from before it was asked)
  send_opt_in         boolean not null default false, -- decided at Pay: this cart's Paper order carries buyer.marketingOptIn (the same on every try)
  meta_capi           text not null default 'none' check (meta_capi in ('none', 'sending', 'sent', 'skipped', 'failed')),
  meta_capi_at        timestamptz,
  google_ads          text not null default 'none' check (google_ads in ('none', 'sending', 'sent', 'skipped', 'failed')),
  google_ads_at       timestamptz,
  merch_cents         integer not null check (merch_cents >= 0),
  shipping_cents      integer not null check (shipping_cents >= 0),
  discount_cents      integer not null default 0 check (discount_cents >= 0),
  discount_codes      text not null default '',    -- the codes that took something off, comma-separated
  tax_cents           integer not null check (tax_cents >= 0),
  total_cents         integer not null check (total_cents = merch_cents + shipping_cents - discount_cents + tax_cents),
  stripe_session_id   text unique,
  stripe_session_url  text,
  stripe_expires_at   timestamptz,
  stripe_payment_intent text,
  paid_cents          integer,
  paid_at             timestamptz,
  livemode            boolean,
  paper_order_id      text,                        -- Paper Next's id for the order, once it has it
  analytics           jsonb not null default '{}'::jsonb,  -- visit ids + storefront, for the paid-order event
  paid_event          text not null default 'none' check (paid_event in ('none', 'sending', 'sent')),
  paid_event_at       timestamptz,
  swept_at            timestamptz,                 -- when the daily sweep last tried it (fair turns)
  shipping_checked_at timestamptz,                 -- when Paper was last asked about its shipments (fair turns)
  receipt_status      text not null default 'none' check (receipt_status in ('none', 'sending', 'sent', 'failed')),
  receipt_attempts    integer not null default 0,
  receipt_claimed_at  timestamptz,
  receipt_sent_at     timestamptz,
  receipt_error       text,
  created_at          timestamptz not null,
  updated_at          timestamptz not null
);
create index if not exists builder_multi_carts_status_idx on builder_multi_carts (status, created_at);
create index if not exists builder_multi_carts_pi_idx on builder_multi_carts (stripe_payment_intent);

-- One row per piñata: one unit in Paper Next (or one Shopify order).
create table if not exists builder_multi_gifts (
  id                  text primary key,            -- mg_…
  cart_id             text not null references builder_multi_carts (id) on delete cascade,
  position            integer not null,            -- 1, 2, 3 … within the cart
  ref                 text not null unique,        -- MA-1001-3: this piñata's own reference
  recipient           jsonb not null,              -- name + address (private)
  summary             jsonb not null,              -- what the buyer saw: title, arrival, price rows
  carrier             text not null check (carrier in ('fedex', 'usps')),
  delivery_date       text not null check (delivery_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  merch_cents         integer not null check (merch_cents >= 0),
  shipping_cents      integer not null check (shipping_cents >= 0),
  discount_cents      integer not null default 0 check (discount_cents >= 0),
  tax_cents           integer not null check (tax_cents >= 0),
  total_cents         integer not null check (total_cents = merch_cents + shipping_cents - discount_cents + tax_cents),
  check (discount_cents <= merch_cents + shipping_cents),
  tax                 jsonb not null,              -- the Stripe Tax calculation for this address
  order_input         jsonb not null,              -- what fulfillment is sent, frozen at payment time
  order_status      text not null default 'pending'
                      check (order_status in ('pending', 'creating', 'created', 'unknown', 'failed', 'canceled')),
  order_attempts    integer not null default 0,
  order_claimed_at  timestamptz,
  order_error       text,
  order_id            text unique,                 -- Paper's unit id / the Shopify order id
  order_name          text,                        -- the Shopify order number (Shopify route only)
  ship_day            text,                        -- the day Paper plans to ship it
  paper_status        text,                        -- what Paper last said about it: held, scheduled, in_production, labelled, shipped, cancelled
  refund_event_id     text,                        -- the Paper refund request (eventId) that claimed this refund, if Paper asked
  paper_cancel        text check (paper_cancel in ('cancelled', 'too_late', 'paper_decides')),  -- what Paper said when asked to cancel it; paper_decides = refunded at Paper's request, Paper cancels it itself
  tracking_carrier    text,
  tracking_number     text,
  tracking_url        text,
  shipped_at          timestamptz,
  shipped_mail        text not null default 'none' check (shipped_mail in ('none', 'sending', 'sent', 'failed')),
  shipped_mail_at     timestamptz,
  shipped_mails       integer not null default 0,              -- shipped emails sent (a replaced label gets another)
  mailed_tracking     text,                        -- the tracking number in the last shipped email
  shipped_mail_first_at timestamptz,               -- first try of the shipped email now owed (same key from then on)
  shipped_mail_hold   text,                        -- set: not sent automatically any more; staff decide
  shipped_mail_resends integer not null default 0, -- deliberate re-sends by staff (each gets a new key)
  carrier_changed_at  timestamptz,                 -- Paper moved it from FedEx to USPS Priority after payment
  carrier_mail        text not null default 'none' check (carrier_mail in ('none', 'sending', 'sent', 'failed')),
  carrier_mail_at     timestamptz,
  carrier_mail_first_at timestamptz,               -- first try of that email (same key from then on)
  tax_txn_status      text not null default 'none' check (tax_txn_status in ('none', 'recorded', 'failed')),
  tax_txn_attempts    integer not null default 0,
  tax_txn_claimed_at  timestamptz,
  tax_txn_id          text,
  tax_txn_error       text,
  tax_reversal_id     text,
  refund_status       text not null default 'none'
                      check (refund_status in ('none', 'started', 'refunded')),
  refund_step         text,                        -- how far a started refund has got
  refund_reason       text,
  refund_by           text,
  refund_started_at   timestamptz,
  refund_claimed_at   timestamptz,                 -- one refund call works on a piñata at a time
  refund_cents        integer check (refund_cents is null or (refund_cents >= 0 and refund_cents <= total_cents)),
  stripe_refund_id    text,
  refund_error        text,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  unique (cart_id, position)
);
create index if not exists builder_multi_gifts_cart_idx on builder_multi_gifts (cart_id);
create index if not exists builder_multi_gifts_refund_idx on builder_multi_gifts (stripe_refund_id);

-- Every webhook event received (Stripe's, Paper's), by its id: a second
-- delivery is recognised.
create table if not exists builder_multi_events (
  id          text primary key,                    -- stripe:evt_… | paper:<event id>
  type        text not null,
  cart_id     text,
  received_at timestamptz not null,
  outcome     text
);

-- Append-only: who did what to which cart or piñata, and what happened.
create table if not exists builder_multi_log (
  id       bigserial primary key,
  cart_id  text,
  gift_id  text,
  at       timestamptz not null,
  actor    text not null,                          -- 'system' | 'stripe' | 'buyer' | a staff name
  action   text not null,
  detail   jsonb not null default '{}'::jsonb
);
create index if not exists builder_multi_log_cart_idx on builder_multi_log (cart_id, id);

-- Every use of a discount code on this path. Shopify's own counters never
-- see a cart paid through Stripe, so this is the only record of them:
-- 'held' while the payment page is open, 'used' once paid.
create table if not exists builder_multi_redemptions (
  id          bigserial primary key,
  code        text not null,
  cart_id     text not null references builder_multi_carts (id) on delete cascade,
  buyer_email text not null,                       -- lower case
  cents       integer not null check (cents >= 0),
  status      text not null check (status in ('held', 'used')),
  at          timestamptz not null,
  unique (cart_id, code)
);
create index if not exists builder_multi_redemptions_code_idx on builder_multi_redemptions (code, status);

-- Small answers kept so they needn't be asked again: sales tax for the cart
-- page (never used for the charge itself — that asks afresh), and the
-- fingerprint of a library design's print file.
create table if not exists builder_multi_tax_cache (
  key        text primary key,
  result     jsonb not null,
  created_at timestamptz not null
);

-- Added after the first version of this file (round 2): safe on a database
-- made from an earlier copy.
alter table builder_multi_carts add column if not exists marketing_opt_in boolean;
alter table builder_multi_gifts drop constraint if exists builder_multi_gifts_paper_cancel_check;
alter table builder_multi_gifts add constraint builder_multi_gifts_paper_cancel_check
  check (paper_cancel in ('cancelled', 'too_late', 'paper_decides'));
alter table builder_multi_carts add column if not exists meta_capi text not null default 'none';
alter table builder_multi_carts add column if not exists meta_capi_at timestamptz;
alter table builder_multi_carts add column if not exists google_ads text not null default 'none';
alter table builder_multi_carts add column if not exists google_ads_at timestamptz;
alter table builder_multi_carts add column if not exists send_opt_in boolean not null default false;
alter table builder_multi_gifts add column if not exists refund_event_id text;
alter table builder_multi_carts drop constraint if exists builder_multi_carts_meta_capi_check;
alter table builder_multi_carts add constraint builder_multi_carts_meta_capi_check
  check (meta_capi in ('none', 'sending', 'sent', 'skipped', 'failed'));
alter table builder_multi_carts drop constraint if exists builder_multi_carts_google_ads_check;
alter table builder_multi_carts add constraint builder_multi_carts_google_ads_check
  check (google_ads in ('none', 'sending', 'sent', 'skipped', 'failed'));

-- Phase 3 (single piñatas on the Stripe path, switched off by default).
-- 'group' = a cart from /send; 'single' = a one-piñata cart sent here by the
-- share setting (SINGLE_STRIPE_SHARE) instead of the Shopify checkout.
alter table builder_multi_carts add column if not exists kind text not null default 'group';
alter table builder_multi_carts drop constraint if exists builder_multi_carts_kind_check;
alter table builder_multi_carts add constraint builder_multi_carts_kind_check
  check (kind in ('group', 'single'));
-- The visitor's draw (0–9999) that put a single cart on this path.
alter table builder_multi_carts add column if not exists pay_draw integer;

-- One row per single-piñata checkout while the share setting is on: which
-- path the visitor was assigned, which path the cart really took (and why,
-- when they differ), and whether it was paid — so the two paths can be
-- compared (lib/multi/single-share, the staff page's comparison).
create table if not exists builder_pay_checkouts (
  id               text primary key,
  at               timestamptz not null,
  draw             integer not null check (draw between 0 and 9999),
  share_bp         integer not null check (share_bp between 0 and 10000),
  assigned         text not null check (assigned in ('stripe', 'shopify')),
  path             text not null check (path in ('stripe', 'shopify')),
  reason           text,
  cart_id          text references builder_multi_carts (id) on delete set null,
  draft_order_id   text,
  shopify_order_id text,
  paid_at          timestamptz,
  paid_cents       integer,
  host             text not null,
  flow             text not null
);
create index if not exists builder_pay_checkouts_at_idx on builder_pay_checkouts (at);
create index if not exists builder_pay_checkouts_cart_idx on builder_pay_checkouts (cart_id);

-- Switches staff flip from the staff page, read on every checkout (no
-- redeploy): 'single_stripe_kill' = 'on' sends every single piñata to
-- Shopify at once.
create table if not exists builder_settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null,
  updated_by text not null
);

-- Phase 3: the card saved for later changes (SAVE_CARD_FOR_CHANGES), decided
-- at Pay; the Stripe customer and card are filled in after payment.
alter table builder_multi_carts add column if not exists save_card boolean not null default false;
alter table builder_multi_carts add column if not exists stripe_customer text;
alter table builder_multi_carts add column if not exists stripe_payment_method text;

-- Phase 3: charges Paper asks for (unit.charge_requested), one per eventId.
create table if not exists builder_multi_charges (
  id               text primary key,
  event_id         text not null unique,
  cart_id          text not null references builder_multi_carts (id) on delete cascade,
  gift_id          text not null references builder_multi_gifts (id) on delete cascade,
  amount_cents     integer not null check (amount_cents > 0),
  reason           text not null,
  requested_by     text,
  status           text not null check (status in ('charging', 'charged', 'needs_customer_action', 'failed')),
  payment_intent   text,
  link_session_id  text,
  payment_url      text,
  link_expires_at  timestamptz,
  receipt_status   text not null default 'none' check (receipt_status in ('none', 'sent', 'failed')),
  error            text,
  claimed_at       timestamptz not null,
  created_at       timestamptz not null,
  updated_at       timestamptz not null
);
create index if not exists builder_multi_charges_cart_idx on builder_multi_charges (cart_id);

-- A refund Stripe reported as failed puts the piñata back to unrefunded;
-- the next try uses a new Stripe key (attempt number).
alter table builder_multi_gifts add column if not exists refund_attempts integer not null default 0;

-- Paper's final charge contract (paper-next docs/channel-charges.md, a82d795):
-- the kind of change, the words the buyer sees, and the sales tax the
-- builder adds on top of Paper's amount (amountCents is before tax).
alter table builder_multi_charges add column if not exists kind text not null default 'other';
alter table builder_multi_charges add column if not exists description text not null default '';
alter table builder_multi_charges add column if not exists tax_cents integer not null default 0;
alter table builder_multi_charges add column if not exists tax_calc_id text;
alter table builder_multi_charges add column if not exists tax_txn_id text;
-- The visitor behind each single-piñata checkout (a random id kept with the
-- draw), so the comparison can count visitors as well as checkouts.
alter table builder_pay_checkouts add column if not exists visitor text;
