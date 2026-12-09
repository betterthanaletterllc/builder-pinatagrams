# Runbook rehearsal (REPORT §13, §15)

Stand-ins for every outside service, and the smoke tests run against them, on
one throwaway Linux machine (a container). **Never on a computer that does real
work, never with real keys, never against a real deployment.** Step 2 sends
`api.stripe.com`, `api.resend.com`, `cdn.shopify.com` and
`rehearsal.myshopify.com` to this machine; put `/etc/hosts` back afterwards.

Made-up values only; every key below is a placeholder the stand-ins accept.

1. Postgres 16 running locally, a database for the rehearsal:
   `createdb builder_rehearsal`. Apply the migration **as pasted**:
   `psql "$BUILDER_DATABASE_URL" -v ON_ERROR_STOP=1 -c "$(cat migrations/0001_multi_address.sql)"`
   (twice: it must be safe to repeat), then `npm run db:migrate` must end
   "schema check … ok".
2. A throwaway CA and one certificate for the four names (`openssl`), the CA in
   `NODE_EXTRA_CA_CERTS`, the certificate's folder in `REHEARSAL_CERTS`, and
   `127.0.0.1 api.stripe.com api.resend.com rehearsal.myshopify.com cdn.shopify.com`
   appended to `/etc/hosts`. Unset `HTTPS_PROXY`/`https_proxy` for the servers.
3. `node scripts/rehearsal/stand-ins.mjs` (hub :4101, Paper :4102, control
   :4100, HTTPS :443). Settings: `NEXT_PUBLIC_HUB_URL=http://127.0.0.1:4101`,
   `PAPER_INTAKE_URL=http://127.0.0.1:4102`, `SHOPIFY_SHOP=rehearsal`, and
   placeholder values for every other §13.3 row (including `MULTI_RECEIPT_REPLY_TO` and `MULTI_BUSINESS_ADDRESS`).
4. `next build`, then `next start -p 3000` (the branch) and, for Smoke B, main's
   own build on `-p 3001` (a `git worktree` of `origin/main`).
5. The smoke tests:
   - `node scripts/rehearsal/smoke-b.mjs` — production settings, the group switch
     **off**: the same one-person carts to main and the branch; Shopify must
     receive byte-for-byte the same draft orders.
   - `node scripts/rehearsal/smoke-a.mjs` — `MULTI_ADDRESS_CHECKOUT=on`: Smoke
     test A in a browser (Playwright), from the cart to Paper and both refunds.
   - `node scripts/rehearsal/smoke-single.mjs` — `SINGLE_STRIPE_SHARE=100`,
     `SAVE_CARD_FOR_CHANGES=on`, `PAPER_CHARGES=on`: phase 3 end to end.

Between runs, empty the tables **and** restart the stand-ins: a reset database
counts from 1001 again, and the Paper stand-in (like the real Paper) refuses a
reference it has seen.
