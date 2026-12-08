import { createHash } from "node:crypto";
import { CLASSIC_GRAPHIC } from "../flow";
import type { Db } from "./db";

/**
 * The fingerprint (sha256) of a design's print file.
 *
 * Paper Next takes every unit's front image with its sha256, so the bytes
 * it prints are provably the bytes that were sold. Designs made in the
 * editor and graphics uploaded in the hub already carry one. Library
 * designs — print files on the store's CDN — never had one (a Shopify order
 * didn't need it), so the builder downloads the file once and works it out,
 * then remembers it by address (a CDN address with its ?v= never changes
 * what it serves).
 *
 * Only files in THIS store's own folder on Shopify's CDN are ever fetched.
 * (cdn.shopify.com serves every Shopify store's uploads; a cart that names
 * a file from somewhere else is refused, not downloaded.)
 */

/** "https://cdn.shopify.com/s/files/1/<shop>/<id>/" — taken from the Classic
 *  design's own print file, so it follows the store without a setting. */
export function storeCdnPrefix(): string {
  const override = (process.env.MULTI_ART_CDN_PREFIX ?? "").trim();
  if (/^https:\/\/cdn\.shopify\.com\/s\/files\/[\w/]+\/$/.test(override)) return override;
  const m = /^https:\/\/cdn\.shopify\.com\/s\/files\/\d+\/\d+\/\d+\//.exec("art" in CLASSIC_GRAPHIC ? String(CLASSIC_GRAPHIC.art) : "");
  return m ? m[0] : "https://cdn.shopify.com/s/files/none/";
}

const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export async function artHash(db: Db, url: string): Promise<string | null> {
  if (!url.startsWith(storeCdnPrefix()) || /[\s\\]/.test(url)) return null;
  const key = `art:${url}`;
  try {
    const hit = await db.query<{ result: { sha256?: string } }>(
      "select result from builder_multi_tax_cache where key = $1",
      [key],
    );
    const sha = hit.rows[0]?.result?.sha256;
    if (typeof sha === "string" && /^[a-f0-9]{64}$/.test(sha)) return sha;
  } catch (e) {
    console.error(`multi: art hash cache read failed: ${e instanceof Error ? e.message : e}`);
  }
  try {
    const res = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || !res.body) return null;
    const hash = createHash("sha256");
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      hash.update(value);
    }
    if (size === 0) return null;
    const sha256 = hash.digest("hex");
    await db
      .query(
        `insert into builder_multi_tax_cache (key, result, created_at) values ($1, $2::jsonb, $3)
         on conflict (key) do update set result = excluded.result, created_at = excluded.created_at`,
        [key, JSON.stringify({ sha256 }), new Date().toISOString()],
      )
      .catch(() => {});
    return sha256;
  } catch (e) {
    console.error(`multi: couldn't fingerprint a design file: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}
