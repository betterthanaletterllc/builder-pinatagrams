import { track } from "./analytics";
import { toPrintBlob } from "./print-png";
import {
  frontArtKey,
  LABEL_IN,
  stickerBox,
  VIDEO_PREFIX,
  videoStoredAs,
  type StickerPos,
  type VideoMessage,
} from "./video";

/**
 * Video messages, browser side: read a picked file, upload it, ask the
 * server for its QR code, and — for a code on the FRONT — draw the code into
 * the label's print file and upload that. Lives outside any component (like
 * lib/design-upload) so an upload outlives the screen that started it.
 */

/* --- the picked file --------------------------------------------------------- */

/** The video's length in seconds, or null when the browser can't tell
 *  (some recordings carry no length; the size cap still applies). */
export function readVideoSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    let done = false;
    const finish = (n: number | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      v.removeAttribute("src");
      v.load();
      URL.revokeObjectURL(url);
      resolve(n);
    };
    const timer = window.setTimeout(() => finish(null), 5000);
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => finish(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null);
    v.onerror = () => finish(null);
    v.src = url;
  });
}

/* --- a still frame for the player -------------------------------------------- */

const posters = new Map<string, Promise<string | null>>();

/** One frame of a video as a small JPEG (a data: address), or null when the
 *  browser can't give one. Never throws. */
function captureFrame(src: string, after?: () => void): Promise<string | null> {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    let done = false;
    const finish = (out: string | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      v.removeAttribute("src");
      v.load();
      after?.();
      resolve(out);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    // our Blob store allows any origin, so the frame can be read back
    v.crossOrigin = "anonymous";
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadedmetadata = () => {
      // a little way in: the very first frame is often black or a blur
      const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      v.currentTime = d > 0 ? Math.min(0.5, d / 4) : 0.1;
    };
    v.onseeked = () => {
      try {
        if (!v.videoWidth || !v.videoHeight) return finish(null);
        const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(v.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(v.videoHeight * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) return finish(null);
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.72));
      } catch {
        finish(null);
      }
    };
    v.onerror = () => finish(null);
    v.src = src;
  });
}

function keepPoster(videoUrl: string, frame: Promise<string | null>): Promise<string | null> {
  posters.set(videoUrl, frame);
  // a miss isn't kept: the next screen that shows the video tries again
  void frame.then((out) => {
    if (!out && posters.get(videoUrl) === frame) posters.delete(videoUrl);
  });
  return frame;
}

/** A still frame of an uploaded video, for its player (which would otherwise
 *  be a black box until someone presses play). Null when there isn't one. */
export function videoPoster(videoUrl: string): Promise<string | null> {
  return posters.get(videoUrl) ?? keepPoster(videoUrl, captureFrame(videoUrl));
}

/** Take the still frame from the file just picked, so the player has it the
 *  moment the upload ends and the phone doesn't fetch its own video back. */
export function rememberVideoPoster(videoUrl: string, file: File): void {
  const local = URL.createObjectURL(file);
  void keepPoster(
    videoUrl,
    captureFrame(local, () => URL.revokeObjectURL(local)),
  );
}

function newId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Upload the video straight to Blob. Resolves with its public address. */
export async function uploadVideo(
  file: File,
  opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
): Promise<string> {
  const { upload } = await import("@vercel/blob/client");
  const stored = videoStoredAs(file);
  const put = await upload(`${VIDEO_PREFIX}${newId()}/message.${stored.ext}`, file, {
    access: "public",
    handleUploadUrl: "/api/video/upload",
    contentType: stored.contentType,
    // big phone videos go up in parts, so a blip retries one part, not all
    multipart: file.size > 8 * 1024 * 1024,
    abortSignal: opts.signal,
    onUploadProgress: (e) => opts.onProgress?.(Math.min(1, Math.max(0, e.percentage / 100))),
  });
  return put.url;
}

/** Ask the server to make the QR code for an uploaded video. */
export async function makeVideoCode(
  videoUrl: string,
  fromName: string,
  signal?: AbortSignal,
): Promise<{ codeId: string; link: string; svg: string }> {
  const res = await fetch("/api/video/code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoUrl, fromName }),
    signal,
  });
  const json = (await res.json().catch(() => null)) as
    | { codeId?: string; link?: string; svg?: string; error?: string }
    | null;
  if (!res.ok || !json?.codeId || !json.link || !json.svg) {
    throw new Error(json?.error || "We couldn't make the code for your video — try again.");
  }
  return { codeId: json.codeId, link: json.link, svg: json.svg };
}

/* --- the code's picture -------------------------------------------------------- */

/** The code as an <img> address. Its root gets a pixel size, which some
 *  browsers need before they will draw an SVG onto a canvas. */
export function codeImageSrc(svg: string, px = 600): string {
  const sized = svg.replace(/<svg\b[^>]*>/i, (tag) => {
    const bare = tag.replace(/\s(width|height)=(["'])[^"']*\2/gi, "");
    return bare.replace(/^<svg/i, `<svg width="${px}" height="${px}"`);
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sized)}`;
}

function loadImage(src: string, crossOrigin: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image failed to load"));
    img.src = src;
  });
}

/** The caption under the code, in the tile's own units. */
export const STICKER_CAPTION = "Scan for a video";
/** Share of the tile's WIDTH: padding around the code, and the caption's
 *  letter height. (The preview in video-sticker.tsx uses the same numbers,
 *  so what is placed is what prints.) */
export const STICKER_PAD = 0.06;
export const STICKER_TEXT = 0.085;
export const STICKER_RADIUS = 0.07;
export const STICKER_INK = "#180D38";

/**
 * Draw the tile — white, rounded, the code, the caption — at (x, y) with
 * width w on a canvas. The height follows from the tile's fixed shape.
 */
export function drawSticker(
  ctx: CanvasRenderingContext2D,
  code: CanvasImageSource,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const r = w * STICKER_RADIUS;
  ctx.save();
  ctx.fillStyle = "#FFFFFF";
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fill();
  const pad = w * STICKER_PAD;
  const side = w - pad * 2;
  // crisp squares, not a blurred scale-up
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(code, Math.round(x + pad), Math.round(y + pad), Math.round(side), Math.round(side));
  ctx.imageSmoothingEnabled = true;
  ctx.fillStyle = STICKER_INK;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${Math.round(w * STICKER_TEXT)}px Poppins, "Helvetica Neue", Arial, sans-serif`;
  const capTop = y + pad + side;
  ctx.fillText(STICKER_CAPTION, x + w / 2, capTop + (y + h - capTop) / 2, w - pad * 2);
  ctx.restore();
}

/* --- the label with the code on it ------------------------------------------- */

export type FrontArt = { art: string; artSha256: string; artKey: string };

export type FrontSaveState =
  | { status: "saving" }
  | { status: "saved"; front: FrontArt }
  | { status: "failed"; reason: string };

type Job = { state: FrontSaveState; running: boolean; make: () => Promise<FrontArt> };

const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};

export function subscribeFrontSaves(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const frontSavesVersion = () => version;
export const frontSaveState = (key: string): FrontSaveState | null => jobs.get(key)?.state ?? null;

// The print file is the label at 300 dots per inch across its 8 inches —
// the size the editor's own designs print at.
const PRINT_W = 2400;
const UPLOAD_TIMEOUT_MS = 60_000;

async function compose(baseArt: string, svg: string, pos: StickerPos): Promise<{ art: string; artSha256: string }> {
  // "cors" matters: without it the canvas can't be read back. Both our Blob
  // store and Shopify's CDN allow it. The cache-buster keeps a copy the
  // page already loaded WITHOUT cors from being reused (it would taint).
  const sep = baseArt.includes("?") ? "&" : "?";
  const [base, code] = await Promise.all([
    loadImage(`${baseArt}${sep}pgcors=1`, true),
    loadImage(codeImageSrc(svg, 1200), false),
  ]);
  const ratio = base.naturalWidth > 0 && base.naturalHeight > 0 ? base.naturalHeight / base.naturalWidth : LABEL_IN.h / LABEL_IN.w;
  const W = PRINT_W;
  const H = Math.round(W * ratio);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(base, 0, 0, W, H);
  // The tile keeps its true shape whatever the label's own proportions:
  // its width is a share of the label's width, its height follows.
  const box = stickerBox(pos);
  const w = box.w * W;
  const h = w * (box.h * LABEL_IN.h) / (box.w * LABEL_IN.w);
  const cx = (box.left + box.w / 2) * W;
  const cy = (box.top + box.h / 2) * H;
  // the poster font, if the page has it (a system font otherwise)
  await document.fonts?.load?.(`700 40px Poppins`).catch(() => undefined);
  drawSticker(ctx, code, Math.round(cx - w / 2), Math.round(cy - h / 2), Math.round(w), Math.round(h));

  // Photos compress far better as JPEG; flat art stays PNG unless that
  // comes out over the upload cap.
  const photo = /\.jpe?g(\?|$)/i.test(baseArt);
  let format: "image/png" | "image/jpeg" = photo ? "image/jpeg" : "image/png";
  let blob = await toPrintBlob(canvas, W, H, 300, format);
  if (format === "image/png" && blob.size > 10 * 1024 * 1024) {
    format = "image/jpeg";
    blob = await toPrintBlob(canvas, W, H, 300, format);
  }
  canvas.width = canvas.height = 0;
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const { upload } = await import("@vercel/blob/client");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const put = await upload(`builder-art/${newId()}/front-video.${format === "image/png" ? "png" : "jpg"}`, blob, {
      access: "public",
      handleUploadUrl: "/api/art/upload",
      contentType: format,
      abortSignal: ctrl.signal,
    });
    return { art: put.url, artSha256: sha256 };
  } finally {
    clearTimeout(timer);
  }
}

async function run(key: string, job: Job): Promise<void> {
  if (job.running || job.state.status === "saved") return;
  job.running = true;
  job.state = { status: "saving" };
  emit();
  const t0 = Date.now();
  let reason = "unknown";
  for (let n = 0; n < 2; n++) {
    if (n > 0) await new Promise((r) => setTimeout(r, 1500));
    try {
      const front = await job.make();
      job.state = { status: "saved", front };
      job.running = false;
      track("video_label_saved", { ms: Date.now() - t0, attempts: n + 1 });
      emit();
      return;
    } catch (e) {
      reason = (e instanceof Error ? e.message : String(e)).slice(0, 120);
    }
  }
  job.running = false;
  job.state = { status: "failed", reason };
  track("video_label_failed", { reason });
  emit();
}

/**
 * Start (or join) making the label-with-code for this label and this code
 * position. A failed job starts again; a finished one does nothing. Watch
 * frontSaveState(key) for the result.
 */
export function saveVideoFront(baseArt: string, video: Pick<VideoMessage, "link" | "svg" | "x" | "y" | "size">): string {
  const key = frontArtKey(baseArt, video);
  const existing = jobs.get(key);
  if (existing) {
    if (existing.state.status === "failed" && !existing.running) void run(key, existing);
    return key;
  }
  const pos = { x: video.x, y: video.y, size: video.size };
  const job: Job = {
    state: { status: "saving" },
    running: false,
    make: async () => {
      const made = await compose(baseArt, video.svg, pos);
      return { art: made.art, artSha256: made.artSha256, artKey: key };
    },
  };
  jobs.set(key, job);
  void run(key, job);
  return key;
}
