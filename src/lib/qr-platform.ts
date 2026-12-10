import "server-only";
import { isCodeSvg } from "./video";

/**
 * The QR platform (docs: qr-platform/docs/API.md), called from the server
 * only — the API key never reaches a browser.
 *
 * Settings (Vercel → Environment Variables):
 *   VIDEO_MESSAGES_ENABLED=1   the feature's switch. Anything else = off:
 *                              the builder looks and behaves as before.
 *   QR_API_URL                 e.g. https://app.anyqr.co/api/v1
 *   QR_API_KEY                 a key from the Piñatagrams workspace with
 *                              Read, Create and Change ("Only codes this key
 *                              makes" is fine; Delete is not needed).
 *   QR_DOMAIN                  optional: one of that workspace's active
 *                              short domains. Empty = the platform default.
 *   VIDEO_MESSAGES_INSIDE=1    also offer "inside, with your message". Turn
 *                              on only once Paper prints the code on the
 *                              message card (it reads _videoQr* on the line).
 */

export type VideoConfig = {
  /** Video messages are offered. */
  enabled: boolean;
  /** …and the code may go inside, on the message card. */
  inside: boolean;
};

export function videoConfig(): VideoConfig {
  const enabled =
    process.env.VIDEO_MESSAGES_ENABLED === "1" && !!process.env.QR_API_URL && !!process.env.QR_API_KEY;
  return { enabled, inside: enabled && process.env.VIDEO_MESSAGES_INSIDE === "1" };
}

/** A code as the platform answers it (only the fields the builder reads). */
export type QrCode = {
  id: string;
  shortUrl: string;
  svgUrl: string;
  qrContent: string;
  status: string;
  createdAt: string;
  destination: { type?: string; video?: { kind?: string; url?: string } | null } | null;
};

export class QrPlatformError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "QrPlatformError";
  }
}

const TIMEOUT_MS = 10_000;

function base(): string {
  return (process.env.QR_API_URL ?? "").replace(/\/+$/, "");
}

async function call(path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }): Promise<unknown> {
  const key = process.env.QR_API_KEY;
  if (!base() || !key) throw new QrPlatformError("The QR platform isn't set up.", 503);
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init?.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey.slice(0, 200) } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new QrPlatformError(e instanceof Error ? e.message : "The QR platform didn't answer.", 502);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON — handled below
  }
  if (!res.ok) {
    const msg = (json as { error?: { message?: string } } | null)?.error?.message;
    throw new QrPlatformError(msg || `The QR platform answered ${res.status}.`, res.status);
  }
  return json;
}

function asCode(json: unknown): QrCode {
  const c = json as Partial<QrCode> | null;
  if (!c || typeof c.id !== "string" || typeof c.shortUrl !== "string" || typeof c.svgUrl !== "string") {
    throw new QrPlatformError("The QR platform sent back something unexpected.", 502);
  }
  return {
    id: c.id,
    shortUrl: c.shortUrl,
    svgUrl: c.svgUrl,
    qrContent: typeof c.qrContent === "string" ? c.qrContent : c.shortUrl,
    status: typeof c.status === "string" ? c.status : "active",
    createdAt: typeof c.createdAt === "string" ? c.createdAt : "",
    destination: (c.destination as QrCode["destination"]) ?? null,
  };
}

/** The page a video code opens: the platform's "personal message". */
export function videoDestination(videoUrl: string, fromName?: string) {
  const from = (fromName ?? "").trim().slice(0, 120);
  return {
    type: "personal" as const,
    headline: "You've got a video message!",
    ...(from ? { fromName: from } : {}),
    video: { kind: "url" as const, url: videoUrl },
  };
}

/**
 * Make the code for one uploaded video. `ownerRef` is the video's own
 * address, so asking twice for the same video answers the same code.
 */
export async function createVideoCode(input: { videoUrl: string; fromName?: string }): Promise<QrCode> {
  const path = new URL(input.videoUrl).pathname.replace(/^\/+/, "");
  const domain = (process.env.QR_DOMAIN ?? "").trim();
  return asCode(
    await call("/codes", {
      method: "POST",
      idempotencyKey: `builder-video:${path}`,
      body: {
        destination: videoDestination(input.videoUrl, input.fromName),
        label: `Builder video message · ${new Date().toISOString().slice(0, 10)}`,
        ownerRef: `builder-video:${path}`.slice(0, 200),
        mode: "dynamic",
        ...(domain ? { domain } : {}),
      },
    }),
  );
}

export async function getCode(id: string): Promise<QrCode> {
  return asCode(await call(`/codes/${encodeURIComponent(id)}`));
}

export async function updateCode(id: string, body: Record<string, unknown>): Promise<QrCode> {
  return asCode(await call(`/codes/${encodeURIComponent(id)}`, { method: "PATCH", body }));
}

/** One page of this key's codes, newest first. */
export async function listCodes(cursor?: string | null): Promise<{ data: QrCode[]; nextCursor: string | null }> {
  const q = new URLSearchParams({ limit: "200" });
  if (cursor) q.set("cursor", cursor);
  const json = (await call(`/codes?${q}`)) as { data?: unknown[]; nextCursor?: string | null } | null;
  return {
    data: Array.isArray(json?.data) ? json.data.map(asCode) : [],
    nextCursor: typeof json?.nextCursor === "string" ? json.nextCursor : null,
  };
}

/**
 * The code's image, as the platform draws it. Fetched once when the code is
 * made and kept with the piñata, so the preview and the print file use the
 * very same drawing.
 */
export async function codeSvg(code: QrCode): Promise<string> {
  let res: Response;
  try {
    res = await fetch(code.svgUrl, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new QrPlatformError(e instanceof Error ? e.message : "The code's image didn't load.", 502);
  }
  if (!res.ok) throw new QrPlatformError(`The code's image answered ${res.status}.`, 502);
  const svg = await res.text();
  if (!isCodeSvg(svg)) throw new QrPlatformError("The code's image isn't a usable SVG.", 502);
  return svg;
}
