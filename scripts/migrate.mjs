// Applies migrations/*.sql, in name order, to the builder's database.
// Usage: BUILDER_DATABASE_URL=postgres://… npm run db:migrate
// Every migration is written to be safe to run again.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.BUILDER_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("Set BUILDER_DATABASE_URL (or DATABASE_URL) to the builder's Postgres database.");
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
} finally {
  await client.end();
}
