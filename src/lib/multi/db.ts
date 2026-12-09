import { databaseUrl } from "./config";

/**
 * The builder's database, as small as it can be: run a statement, or run a
 * few inside one transaction. Production is Postgres through `pg` (Neon's
 * pooled connection string); the tests hand in an in-process Postgres with
 * the same two methods.
 *
 * Rules the callers keep:
 *   - every state change is ONE statement guarded by the state it expects
 *     (`update … where status = 'pending' returning …`), so two servers
 *     doing the same thing at once cannot both win;
 *   - JSON goes in as text with a `::jsonb` cast (never a raw JS array);
 *   - times are passed in from the server clock, never `now()`.
 */
export type Db = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
};

let pool: import("pg").Pool | null = null;
let override: Db | null = null;

/** Tests: use this database instead of `pg`. null puts `pg` back. */
export function setDbForTests(db: Db | null): void {
  override = db;
}

export async function getDb(): Promise<Db> {
  if (override) return override;
  const url = databaseUrl();
  if (!url) throw new Error("BUILDER_DATABASE_URL is not set");
  if (!pool) {
    const { Pool } = await import("pg");
    // A serverless instance needs one or two connections, not a pool of ten.
    // Every caller has a deadline (a checkout above all): a database that
    // hangs must fail in seconds, not hold the request until the platform
    // kills it.
    pool = new Pool({
      connectionString: url,
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      query_timeout: 20_000,
      statement_timeout: 20_000,
    });
    pool.on("error", (e) => console.error(`multi: database pool error: ${e.message}`));
  }
  const p = pool;
  return {
    query: async (sql, params) => {
      const r = await p.query(sql, params as unknown[]);
      return { rows: r.rows };
    },
    tx: async (fn) => {
      const client = await p.connect();
      try {
        await client.query("begin");
        const out = await fn({
          query: async (sql, params) => {
            const r = await client.query(sql, params as unknown[]);
            return { rows: r.rows };
          },
          tx: () => {
            throw new Error("nested transaction");
          },
        });
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
