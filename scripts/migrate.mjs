// Applies migrations/*.sql, in name order, to the builder's database.
// Usage: BUILDER_DATABASE_URL=postgres://… npm run db:migrate
// Every migration is written to be safe to run again.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.BUILDER_DATABASE_URL;
if (!url) {
  console.error("Set BUILDER_DATABASE_URL to the builder's Postgres database.");
  process.exit(1);
}
const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  for (const f of files) {
    process.stdout.write(`${f} … `);
    await client.query(readFileSync(dir + f, "utf8"));
    console.log("ok");
  }
  // The migration was rewritten while the feature was being built, and
  // "create table if not exists" leaves a table made by an earlier draft as
  // it was. Make sure the tables have every column the code reads.
  const need = {
    builder_multi_carts: ["buyer_phone", "marketing_opt_in", "send_opt_in", "meta_capi", "google_ads", "fulfillment", "discount_cents", "swept_at", "shipping_checked_at", "paid_event_at", "kind", "pay_draw", "save_card", "stripe_customer", "stripe_payment_method"],
    builder_multi_gifts: ["refund_event_id", "paper_status", "paper_cancel", "shipped_mails", "mailed_tracking", "shipped_mail_hold", "carrier_mail", "refund_claimed_at", "tax_txn_claimed_at", "refund_attempts"],
    builder_multi_redemptions: ["code"],
    builder_pay_checkouts: ["assigned", "path", "reason", "paid_cents", "visitor"],
    builder_multi_charges: ["event_id", "status", "payment_url", "kind", "description", "tax_cents"],
    builder_settings: ["key", "value"],
  };
  const missing = [];
  for (const [table, cols] of Object.entries(need)) {
    const r = await client.query(
      "select column_name from information_schema.columns where table_name = $1",
      [table],
    );
    const have = new Set(r.rows.map((x) => x.column_name));
    for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  if (missing.length) {
    console.error(
      `\nThis database has group-order tables from an EARLIER DRAFT of this migration (missing: ${missing.join(", ")}).\n` +
        "Nothing real can be in them (the feature was never switched on). Drop every builder_multi_* table and the\n" +
        "builder_multi_ref_seq sequence, then run this again.",
    );
    process.exitCode = 1;
  } else {
    console.log("schema check … ok");
  }
} finally {
  await client.end();
}
