-- Several recipients in one cart, paid through Stripe (MULTI_ADDRESS_CHECKOUT).
--
-- The builder had no database before this. These tables hold a cart from
-- the moment the buyer presses "Pay" until every piñata has its Shopify
-- order: what was charged, who each piñata goes to, and how far order
-- creation, the tax record, the receipt and any refund have got. Money is
-- integer cents everywhere.
--
-- Safe to run more than once. Run with: npm run db:migrate

create sequence if not exists builder_multi_ref_seq start 1001;

create table if not exists builder_multi_carts (
  id                  text primary key,            -- mc_…
  ref                 text not null unique,        -- MA-1001: the group reference on every order
  token               text not null unique,        -- unguessable: the buyer's confirmation link
  client_key          text not null unique,        -- the browser's key for this attempt (no double carts)
  content_hash        text not null,               -- what was in the cart when the key was first used
  status              text not null check (status in ('awaiting_payment', 'paid', 'expired')),
  needs_review        text,                        -- set when a person has to look (amount differs, dispute, …)
  host                text not null,
  buyer_email         text not null,
  buyer_name          text,
  merch_cents         integer not null check (merch_cents >= 0),
  shipping_cents      integer not null check (shipping_cents >= 0),
  tax_cents           integer not null check (tax_cents >= 0),
  total_cents         integer not null check (total_cents = merch_cents + shipping_cents + tax_cents),
  stripe_session_id   text unique,
  stripe_session_url  text,
  stripe_expires_at   timestamptz,
  stripe_payment_intent text,
  paid_cents          integer,
  paid_at             timestamptz,
  livemode            boolean,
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

-- One row per piñata. Each becomes exactly one Shopify order.
create table if not exists builder_multi_gifts (
  id                  text primary key,            -- mg_…
  cart_id             text not null references builder_multi_carts (id) on delete cascade,
  position            integer not null,            -- 1, 2, 3 … within the cart
  ref                 text not null unique,        -- MA-1001-3: this piñata's own tag in Shopify
  recipient           jsonb not null,              -- name + address (private)
  summary             jsonb not null,              -- what the buyer saw: title, arrival, price rows
  carrier             text not null check (carrier in ('fedex', 'usps')),
  delivery_date       text not null check (delivery_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  merch_cents         integer not null check (merch_cents >= 0),
  shipping_cents      integer not null check (shipping_cents >= 0),
  tax_cents           integer not null check (tax_cents >= 0),
  total_cents         integer not null check (total_cents = merch_cents + shipping_cents + tax_cents),
  tax                 jsonb not null,              -- the Stripe Tax calculation for this address
  order_input         jsonb not null,              -- the Shopify order, frozen at payment time
  shopify_status      text not null default 'pending'
                      check (shopify_status in ('pending', 'creating', 'created', 'unknown', 'failed', 'canceled')),
  shopify_attempts    integer not null default 0,
  shopify_claimed_at  timestamptz,
  shopify_error       text,
  shopify_order_id    text unique,
  shopify_order_name  text,
  tax_txn_status      text not null default 'none' check (tax_txn_status in ('none', 'recorded', 'failed')),
  tax_txn_attempts    integer not null default 0,
  tax_txn_id          text,
  tax_txn_error       text,
  tax_reversal_id     text,
  refund_status       text not null default 'none'
                      check (refund_status in ('none', 'started', 'refunded')),
  refund_step         text,                        -- how far a started refund has got
  refund_reason       text,
  refund_by           text,
  refund_started_at   timestamptz,
  refund_cents        integer,
  stripe_refund_id    text,
  refund_error        text,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  unique (cart_id, position)
);
create index if not exists builder_multi_gifts_cart_idx on builder_multi_gifts (cart_id);
create index if not exists builder_multi_gifts_refund_idx on builder_multi_gifts (stripe_refund_id);

-- Every Stripe webhook event, by its id: a second delivery is recognised.
create table if not exists builder_multi_stripe_events (
  id          text primary key,                    -- evt_…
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

-- Sales-tax answers for the cart page, so re-showing a total doesn't ask
-- Stripe again. Never used for the charge itself (that asks afresh).
create table if not exists builder_multi_tax_cache (
  key        text primary key,
  result     jsonb not null,
  created_at timestamptz not null
);
