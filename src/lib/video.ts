/**
 * Video messages: a short video the sender records or picks, reached by a
 * QR code printed on the piñata's box — on the FRONT label, or INSIDE on
 * the message card. Everything here is pure (no DOM, no network) and shared
 * by the browser, the API routes and checkout.
 *
 *  - The video lives in the builder's own Blob store under builder-video/.
 *  - The QR platform makes the code (a changeable short link) and its image.
 *  - Front: the code is drawn into the label's print file by the builder, so
 *    what the customer places is what prints (any design, no Paper change).
 *  - Inside: the code rides on the order as hidden fields; Paper prints it
 *    on the message card. That has its own switch (see lib/qr-platform).
 */

export const VIDEO_PREFIX = "builder-video/";
export const VIDEO_MAX_BYTES = 150 * 1024 * 1024;
export const VIDEO_MAX_SECONDS = 120;
/** What a phone's camera roll hands over. */
export const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm", "video/x-m4v"] as const;
export const VIDEO_ACCEPT = "video/mp4,video/quicktime,video/webm,video/x-m4v,.mp4,.mov,.webm,.m4v";

// The builder's OWN Blob store, exact host (the same rule checkout and Paper
// apply to print art).
const BLOB_HOST = "yrfds6n4iwscziqm.public.blob.vercel-storage.com";
const SHA256_RE = /^[a-f0-9]{64}$/;
const CODE_ID_RE = /^qr_[a-z0-9]{8,40}$/;

export type VideoPlacement = "front" | "inside";

export type VideoMessage = {
  /** The uploaded video (our Blob store, builder-video/…). */
  videoUrl: string;
  /** The QR platform's id for the code. */
  codeId: string;
  /** What the printed code opens (its short link). */
  link: string;
  /** The code's image as the QR platform draws it (SVG markup). */
  svg: string;
  placement: VideoPlacement;
  /** Front only — the sticker on the label, as fractions of the label:
   *  its centre (x, y) and its width (of the label's width). */
  x: number;
  y: number;
  size: number;
  /** Front only — the label with the code printed on it (our Blob store),
   *  the sha256 of those bytes, and what it was made from. */
  art?: string | null;
  artSha256?: string | null;
  artKey?: string | null;
};

/* --- the sticker ---------------------------------------------------------------
 * A white tile: the code, and "Scan for a video" under it. Sizes are in
 * label terms — the label prints 8 in wide — so the limits mean the same
 * thing on every design.
 * -------------------------------------------------------------------------- */

/** The label's printed size, in inches (lib/design-document DEFAULT_ARTBOARD). */
export const LABEL_IN = { w: 8, h: 3.9 };
/** Tile height ÷ tile width (the caption strip is the extra fifth). */
export const STICKER_ASPECT = 1.2;
/** Narrowest tile a phone still scans reliably off a printed box: 0.9 in. */
export const STICKER_MIN = 0.9 / LABEL_IN.w;
/** Widest: 1.8 in (its 2.16 in height still fits the 3.9 in label). */
export const STICKER_MAX = 1.8 / LABEL_IN.w;
export const STICKER_DEFAULT = 1.1 / LABEL_IN.w;
/** Kept clear of the label's edge: 0.1 in. */
const MARGIN_IN = 0.1;

export type StickerPos = { x: number; y: number; size: number };

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: unknown, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

/** A size and position the printer can keep: inside the label with a
 *  margin, never smaller than scans, never taller than the label. */
export function clampSticker(p: Partial<StickerPos>): StickerPos {
  const size = clamp(num(p.size, STICKER_DEFAULT), STICKER_MIN, STICKER_MAX);
  // the tile's half extents as fractions of the label's width / height
  const halfW = size / 2;
  const halfH = (size * LABEL_IN.w * STICKER_ASPECT) / LABEL_IN.h / 2;
  const mx = MARGIN_IN / LABEL_IN.w;
  const my = MARGIN_IN / LABEL_IN.h;
  return {
    size,
    x: clamp(num(p.x, 1), mx + halfW, 1 - mx - halfW),
    y: clamp(num(p.y, 1), my + halfH, 1 - my - halfH),
  };
}

/** Where a new code starts: the bottom-right corner. */
export function defaultSticker(): StickerPos {
  return clampSticker({ x: 1, y: 1, size: STICKER_DEFAULT });
}

/** The tile's box as fractions of the label (left, top, width, height). */
export function stickerBox(p: StickerPos): { left: number; top: number; w: number; h: number } {
  const c = clampSticker(p);
  const h = (c.size * LABEL_IN.w * STICKER_ASPECT) / LABEL_IN.h;
  return { left: c.x - c.size / 2, top: c.y - h / 2, w: c.size, h };
}

/* --- checking what a browser sent ----------------------------------------------- */

/** True for a video in our own Blob store's builder-video/ folder. */
export function isVideoUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 600) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === BLOB_HOST && u.pathname.startsWith(`/${VIDEO_PREFIX}`);
  } catch {
    return false;
  }
}

/** True for print art in our own Blob store. */
export function isBlobArtUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 600) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === BLOB_HOST && u.pathname.startsWith("/builder-art/");
  } catch {
    return false;
  }
}

function isHttpsUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 300) return false;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** The code image is only ever shown as an <img> and drawn to a canvas —
 *  never put in the page as markup — but it is still held to "an SVG of a
 *  sane size with no script in it". */
export function isCodeSvg(svg: unknown): svg is string {
  return (
    typeof svg === "string" &&
    svg.length > 50 &&
    svg.length <= 200_000 &&
    /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(svg) &&
    !/<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(svg)
  );
}

/**
 * A video message as storage or a request body gave it → a clean one, or
 * null when it can't be used (the piñata then simply has no video). Never
 * throws. `link` may be any https address: on a local build the QR platform
 * is a stand-in on http://localhost, which `allowLocal` lets through.
 */
export function cleanVideo(v: unknown, opts?: { allowLocal?: boolean }): VideoMessage | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isVideoUrl(o.videoUrl)) return null;
  if (typeof o.codeId !== "string" || !CODE_ID_RE.test(o.codeId)) return null;
  const localLink =
    !!opts?.allowLocal && typeof o.link === "string" && /^http:\/\/localhost(:\d+)?\//.test(o.link);
  if (!isHttpsUrl(o.link) && !localLink) return null;
  if (!isCodeSvg(o.svg)) return null;
  const placement: VideoPlacement = o.placement === "inside" ? "inside" : "front";
  const pos = clampSticker({ x: o.x as number, y: o.y as number, size: o.size as number });
  const sha = typeof o.artSha256 === "string" ? o.artSha256.toLowerCase() : "";
  const hasArt = isBlobArtUrl(o.art) && SHA256_RE.test(sha) && typeof o.artKey === "string";
  return {
    videoUrl: o.videoUrl,
    codeId: o.codeId,
    link: o.link as string,
    svg: o.svg,
    placement,
    ...pos,
    ...(hasArt
      ? { art: o.art as string, artSha256: sha, artKey: (o.artKey as string).slice(0, 900) }
      : {}),
  };
}

/** What the label-with-code was made from. A change to any of these means
 *  the print file has to be made again. */
export function frontArtKey(baseArt: string, v: Pick<VideoMessage, "link" | "x" | "y" | "size">): string {
  const p = clampSticker(v);
  return [baseArt, v.link, p.x.toFixed(4), p.y.toFixed(4), p.size.toFixed(4)].join("|");
}

/** Whether a front-placed code has its print file, made from this label. */
export function frontArtReady(v: VideoMessage, baseArt: string | null | undefined): boolean {
  return (
    v.placement === "front" &&
    !!baseArt &&
    !!v.art &&
    !!v.artSha256 &&
    v.artKey === frontArtKey(baseArt, v)
  );
}

/**
 * The file ending and type a video is stored under. The page behind the QR
 * code tells the phone the video's type from its ending, and Chrome (every
 * Android phone) refuses to even try one called QuickTime — though it plays
 * the file fine. iPhone camera videos (.mov) and .m4v are the same family as
 * MP4, so they are stored as MP4: iPhones, Android and computers all play
 * them under that name. WebM stays WebM.
 */
export function videoStoredAs(file: { type: string; name?: string }): { ext: "mp4" | "webm"; contentType: "video/mp4" | "video/webm" } {
  const byName = /\.(mp4|mov|webm|m4v)$/i.exec(file.name ?? "")?.[1]?.toLowerCase();
  const webm = byName ? byName === "webm" : file.type === "video/webm";
  return webm ? { ext: "webm", contentType: "video/webm" } : { ext: "mp4", contentType: "video/mp4" };
}

/** Words for a file the browser is about to refuse, or null when it's fine.
 *  `seconds` is the video's length when the browser could read it. */
export function videoFileProblem(file: { type: string; size: number; name?: string }, seconds?: number | null): string | null {
  const byName = /\.(mp4|mov|webm|m4v)$/i.test(file.name ?? "");
  const okType = (VIDEO_TYPES as readonly string[]).includes(file.type) || (!file.type && byName);
  if (!okType) return "That file isn't a video we can use — try an MP4 or MOV from your camera roll.";
  if (file.size > VIDEO_MAX_BYTES) return "That video is too big — keep it under 150 MB (about 2 minutes).";
  if (file.size === 0) return "That video is empty — try recording it again.";
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > VIDEO_MAX_SECONDS + 1) {
    return "That video is too long — keep it to 2 minutes.";
  }
  return null;
}
