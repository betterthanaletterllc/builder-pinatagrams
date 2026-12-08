import { createHash } from "node:crypto";
import { CLASSIC_GRAPHIC } from "../flow";
import type { Db } from "./db";
import { artUrlProblem, BUILDER_ART_HOST, PAPER_ART_MAX_BYTES } from "./paper-contract";

/**
 * The fingerprint (sha256) of a design's print file.
 *
 * Paper Next takes every unit's front image with its sha256, copies the
 * file into its own storage while it answers, and REFUSES the whole paid
 * cart if a file is missing, too big, not a picture, or (for files in the
 * builder's art store) doesn't match its fingerprint. So before any payment
 * the builder fetches every design file itself, once, checks the same
 * things, and works the fingerprint out from the bytes — remembered by
 * address (an address never changes what it serves).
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

const TIMEOUT_MS = 15_000;
export const ART_REMEMBER_MS = 30 * 24 * 60 * 60_000;

/** PNG, JPEG or WebP — told from the first bytes, as Paper tells it. */
function isPicture(head: Uint8Array): boolean {
  const at = (i: number, ...bytes: number[]) => bytes.every((b, k) => head[i + k] === b);
  return (
    at(0, 0x89, 0x50, 0x4e, 0x47) || // PNG
    at(0, 0xff, 0xd8, 0xff) || // JPEG
    (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) // RIFF....WEBP
  );
}

/**
 * The sha256 of the file at `url`, or null when it is not a file Paper
 * would take: not in the store's own folder on Shopify's CDN or in the
 * builder's own art store, not found, empty, over 12 MB, or not a picture.
 * A null stops the checkout before any payment.
 */
export async function artHash(db: Db, url: string): Promise<string | null> {
  const mine =
    url.startsWith(storeCdnPrefix()) || (url.startsWith(`https://${BUILDER_ART_HOST}/`) && artUrlProblem(url) === null);
  if (!mine || /[\s\\]/.test(url)) return null;
  const key = `art:${url}`;
  try {
    // Remembered for 30 days, well inside the 90 days the builder keeps a
    // design file — so a file that has since been deleted is found out
    // here, before payment, not by Paper after it.
    const hit = await db.query<{ result: { sha256?: string }; created_at: Date | string }>(
      "select result, created_at from builder_multi_tax_cache where key = $1",
      [key],
    );
    const row = hit.rows[0];
    const sha = row?.result?.sha256;
    const fresh = row && Date.now() - new Date(row.created_at).getTime() < ART_REMEMBER_MS;
    if (fresh && typeof sha === "string" && /^[a-f0-9]{64}$/.test(sha)) return sha;
  } catch (e) {
    console.error(`multi: art hash cache read failed: ${e instanceof Error ? e.message : e}`);
  }
  try {
    const res = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || !res.body) return null;
    const hash = createHash("sha256");
    let size = 0;
    let head: Uint8Array | null = null;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!head) head = value.slice(0, 16);
      size += value.byteLength;
      if (size > PAPER_ART_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      hash.update(value);
    }
    if (size === 0 || !head || !isPicture(head)) return null;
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
