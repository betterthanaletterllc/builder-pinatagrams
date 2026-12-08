/**
 * The staff embed: the label editor on its own page (/embed/design), shown
 * inside Paper (paper.betterthanaletter.com) so a one-off sample is designed
 * with the very editor customers use — a change to the editor reaches
 * samples the moment it is deployed.
 *
 * There are two pages:
 *   /embed/design — the "Make your own" editor alone, for changing the label
 *     of a piñata that already exists in Paper. With ?side=inside it makes
 *     the card INSIDE the box (the one the message prints on) instead of the
 *     front label: the same editor and the same print size, shown flat only,
 *     because the box photo shows the front;
 *   /embed/sample — the journey's own step one ("Pick your design"), for
 *     starting a sample: cycle through the body styles, pick a design from
 *     the store's library or make your own. It is built from the very
 *     components the journey renders (Stage, StepDesign, the sheets, the
 *     editor), so step one here is step one there.
 *
 * What the embed is: the "Make your own" editor, nothing else. No cart, no
 * checkout, no analytics (lib/analytics switches itself off on /embed/), no
 * site header or footer. "Use this design" does exactly what it does for a
 * shopper — the print file and its design.json are staged under builder-art/
 * (lib/design-upload) — and then, instead of moving on to a gift message,
 * the page tells the page that framed it where the file is. Paper downloads
 * it, checks the sha256 and keeps its own copy (the staging area is swept
 * after 90 days).
 *
 * Who may frame it: only the origins below (a frame-ancestors header set by
 * src/middleware.ts). Nothing else on this site restricts framing, and this
 * does not change that.
 *
 * The conversation between the two pages (window.postMessage, version 1).
 * Paper holds a copy of this contract in its own repo
 * (paper-next: src/lib/builder-embed.ts) — change both together.
 *
 *   embed → parent   { source, v, type: "ready" }
 *   parent → embed   { source, v, type: "init", design: DesignDocument | null }
 *   embed → parent   { source, v, type: "design",
 *                      art: { url, sha256 }, designUrl, preview }
 *   embed → parent   { source, v, type: "close" }
 *   embed → parent   { source, v, type: "choice", seq,            (/embed/sample)
 *                      style: { id, name, body },
 *                      graphic: custom | shopify | hub, messageCard, preview,
 *                      box: { photo, zone: { x, y, w, h } } | null }
 *   parent → embed   { source, v, type: "held", seq,              (/embed/sample)
 *                      state: "kept" | "failed" | "released" }
 *   embed → parent   { source, v, type: "pick-state",             (/embed/sample)
 *                      state: "none" | "current" | "changed" | "saving" }
 *
 * "choice" is numbered (seq: 1, 2, …). "held" is the framing page saying what
 * it did with that pick — kept it, could not take it, or let it go again —
 * so "Sent to Paper" does not stay on a pick Paper refused or let go. (It is
 * shown from the moment of sending: "sent" is true then, and the answer
 * follows within moments.)
 * "pick-state" tells the framing page how what is on screen now stands
 * against what it was last sent, so it can ask before using a pick that is
 * no longer what is showing. A framing page that sends no "held" and reads no
 * "pick-state" still works: both are additions.
 * "box" (2026-11-15) is the photo of the box the pick was shown on and where
 * on it the front label sits, so that Paper — which folds this page away once
 * a piñata is picked — can go on showing the design ON THE BOX and not flat.
 * Also an addition: a framing page that does not read it loses nothing.
 *
 * Import-free on purpose: the edge middleware, the server page, the client
 * component and the node tests all load this file.
 */

export const EMBED_SOURCE = "pinatagrams-builder-embed";
export const EMBED_VERSION = 1;

/** Request header the middleware stamps so the root layout can drop the
 *  site chrome (always set, never appended — a client can't smuggle it). */
export const EMBED_HEADER = "x-pg-embed";

/* --- who may frame what: ONE table of apps and the tools each gets ---------
 *
 * Every app that uses the builder frames it (no copies of the editor live
 * anywhere else), and this table says which of the builder's tools each one
 * may open. It is enforced by the browser: the middleware sends each /embed
 * page a frame-ancestors list built from it, so an app that isn't granted a
 * tool can't even show it — and the page only talks (postMessage) to the
 * same list.
 *
 * Consumers never get any of this: the storefront journey has no inside
 * editor at all, and /embed/* is framed only by the apps below.
 *
 * To give an app a tool: add it to `tools` here. To add an app: add a row
 * (its production origin, and its dev server for previews).
 */

/** The builder's framable tools. */
export type EmbedTool =
  /** /embed/design — the front label editor */
  | "front"
  /** /embed/design?side=inside — the message graphic (the card inside the box) */
  | "inside"
  /** /embed/sample — step one of the journey (body, library, make your own) */
  | "sample";

export type EmbedParent = {
  /** A short name, for logs and docs. */
  name: string;
  origin: string;
  /** Its dev server, allowed off production only (localhost + Vercel previews). */
  devOrigin?: string;
  tools: readonly EmbedTool[];
  /** How the pick page names this app to the person using it: the button
   *  once a pick is sent ("Sent to Paper ✓"), and the app in a sentence. */
  words: { sent: string; sentShort: string; app: string };
};

export const EMBED_PARENT_APPS: readonly EmbedParent[] = [
  {
    // Paper: staff samples and per-unit label changes.
    name: "paper",
    origin: "https://paper.betterthanaletter.com",
    devOrigin: "http://localhost:3000",
    tools: ["front", "inside", "sample"],
    words: { sent: "Sent to Paper ✓", sentShort: "Sent ✓", app: "Paper" },
  },
  {
    // my.betterthanaletter.com: the corporate portal's first order step
    // (body + design: the pick page), and its custom message graphic
    // (corporate orders only).
    name: "portal",
    origin: "https://my.betterthanaletter.com",
    devOrigin: "http://localhost:3007",
    tools: ["front", "inside", "sample"],
    words: { sent: "Added to your order ✓", sentShort: "Added ✓", app: "your order" },
  },
];

/** How the pick page names the app that framed it (Paper's words when the
 *  origin is unknown, as before there was more than one). */
export function embedParentWords(origin: string | null): EmbedParent["words"] {
  const app =
    EMBED_PARENT_APPS.find((a) => a.origin === origin || a.devOrigin === origin) ??
    EMBED_PARENT_APPS[0];
  return app.words;
}

/** The pages that may frame the embed, everywhere (any tool). */
export const EMBED_PARENTS = EMBED_PARENT_APPS.map((a) => a.origin);

/** …plus, off production only, the apps' own dev servers — so they can be
 *  tried together before a release. */
export const EMBED_PARENTS_DEV = EMBED_PARENT_APPS.flatMap((a) => (a.devOrigin ? [a.devOrigin] : []));

export function isEmbedPath(pathname: string): boolean {
  return pathname === "/embed" || pathname.startsWith("/embed/");
}

/** The tool an /embed request opens (null: no tool — nobody may frame it). */
export function embedToolFor(pathname: string, side?: string | null): EmbedTool | null {
  if (pathname === "/embed/sample" || pathname.startsWith("/embed/sample/")) return "sample";
  if (pathname === "/embed/design" || pathname.startsWith("/embed/design/")) {
    return embedSide(side) === "inside" ? "inside" : "front";
  }
  return null;
}

/** The origins allowed to frame a tool and to talk to it (every tool when
 *  none is named). */
export function embedParentOrigins(production: boolean, tool?: EmbedTool | null): string[] {
  const apps = EMBED_PARENT_APPS.filter((a) => tool === undefined || (tool !== null && a.tools.includes(tool)));
  return [
    ...apps.map((a) => a.origin),
    ...(production ? [] : apps.flatMap((a) => (a.devOrigin ? [a.devOrigin] : []))),
  ];
}

/** The Content-Security-Policy value that enforces it. No app at all →
 *  'none' (the page can't be framed). */
export function embedFrameAncestors(production: boolean, tool?: EmbedTool | null): string {
  const origins = embedParentOrigins(production, tool);
  return `frame-ancestors ${origins.length ? origins.join(" ") : "'none'"}`;
}

export function isEmbedRequest(h: { get(name: string): string | null }): boolean {
  return h.get(EMBED_HEADER) === "1";
}

export type EmbedReady = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "ready";
};

export type EmbedClose = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "close";
};

export type EmbedDesign = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "design";
  /** The staged print file and the sha256 of exactly those bytes. */
  art: { url: string; sha256: string };
  /** The staged design.json (the DesignDocument, photos included), or null
   *  when there is none — the label can then be printed but not reopened. */
  designUrl: string | null;
  /** A small picture of the label, for the framing page to show. */
  preview: string;
};

export type EmbedInit = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "init";
  /** A design made here before, to carry on with — or null for a new one.
   *  Checked with isCurrentDesign before it is used. */
  design: unknown;
};

export function embedMessage<T extends "ready" | "close">(
  type: T,
): { source: typeof EMBED_SOURCE; v: typeof EMBED_VERSION; type: T } {
  return { source: EMBED_SOURCE, v: EMBED_VERSION, type };
}

export function embedDesignMessage(input: {
  artUrl: string;
  sha256: string;
  designUrl: string | null;
  preview: string;
}): EmbedDesign {
  return {
    source: EMBED_SOURCE,
    v: EMBED_VERSION,
    type: "design",
    art: { url: input.artUrl, sha256: input.sha256 },
    designUrl: input.designUrl,
    preview: input.preview,
  };
}

/**
 * Read a message the framing page sent. Null for anything that is not an
 * "init" of this version from one of the allowed origins — the embed acts on
 * nothing else.
 */
export function readInit(
  origin: string,
  data: unknown,
  allowedOrigins: readonly string[],
): EmbedInit | null {
  if (!allowedOrigins.includes(origin)) return null;
  if (!data || typeof data !== "object") return null;
  const m = data as Partial<EmbedInit>;
  if (m.source !== EMBED_SOURCE || m.v !== EMBED_VERSION || m.type !== "init") {
    return null;
  }
  return {
    source: EMBED_SOURCE,
    v: EMBED_VERSION,
    type: "init",
    design: m.design ?? null,
  };
}

/**
 * Which body the editor's "On the box" preview shows: the one asked for (by
 * hub id, by the hub's name for it — "Googly", "CLASSIC" — or by the name
 * Paper has for it, which is not always the hub's: Paper's "WHITE UNICORN"
 * is the hub's white-uni, "White Uni"), else the usual default, else the
 * first there is. Null only with nothing to choose from (the editor then
 * works flat, without the box view).
 */
export function pickEmbedStyle<T extends { id: string; name: string }>(
  styles: readonly T[],
  wanted: string | null | undefined,
  fallbackId = "googly",
): T | null {
  const key = (wanted ?? "").trim().toLowerCase();
  if (key) {
    const hit = styles.find(
      (s) =>
        s.id.toLowerCase() === key ||
        s.name.trim().toLowerCase() === key ||
        embedBodyToken(s.id, s as { sku?: unknown }).toLowerCase() === key,
    );
    if (hit) return hit;
  }
  return styles.find((s) => s.id === fallbackId) ?? styles[0] ?? null;
}

/* --- /embed/design?side=: which card is being made -------------------------- */

/** The front label, or the message graphic: the card inside the box that the message prints on. */
export type EmbedSide = "front" | "inside";

/** What ?side= asks for. Anything but "inside" is the front label. */
export function embedSide(value: string | null | undefined): EmbedSide {
  return (value ?? "").trim().toLowerCase() === "inside" ? "inside" : "front";
}

/** Where the message card sits in the builder's own open-box photo
 *  (/box-open.jpg) — the same spot the journey's open box uses
 *  (box-preview PHOTO_MESSAGE_ZONE). */
export const DEFAULT_INTERIOR = {
  interiorUrl: "/box-open.jpg",
  messageZone: { x: 0.25, y: 0.795, w: 0.5, h: 0.145 },
} as const;

/**
 * The body style as the editor is given it for that card. The front label
 * previews on the box photo. The inside card previews IN the box: its editor
 * is handed the open-box photo and where the card sits in it (the hub's
 * box-interior settings, else the builder's own photo).
 */
export function embedEditorStyle<
  T extends { boxImageUrl: string | null; logoZone: unknown },
>(
  style: T,
  side: EmbedSide,
  interior?: { interiorUrl: string | null; messageZone: unknown } | null,
): T {
  if (side !== "inside") return style;
  const own = interior?.interiorUrl && interior.messageZone ? interior : null;
  return {
    ...style,
    boxImageUrl: own ? own.interiorUrl : DEFAULT_INTERIOR.interiorUrl,
    logoZone: own ? own.messageZone : { ...DEFAULT_INTERIOR.messageZone },
  };
}

/* --- /embed/sample: "this piñata" ------------------------------------------ */

// Checkout sells every piñata as the Custom Built product's CUSTOM-{BODY}
// variant, and Paper reads the body from that SKU (order-core customSkuFor).
// A sample has no checkout, so the embed tells Paper the same body token —
// from the hub's catalog (bodyStyles[].sku), the one place that states it.

/**
 * DELETE once the live hub sends bodyStyles[].sku (hub branch d876f0e,
 * deployed): the old hand-written spelling, used only while the hub's
 * catalog has no `sku` for a style. tests/embed.test.mjs holds this table
 * and order-core's fallback together.
 */
const LEGACY_BODY_TOKEN: Record<string, string> = {
  "white-uni": "WHITE UNICORN",
  "pink-uni": "PINK UNICORN",
};

/** The body as Paper names it: what follows "CUSTOM-" in a builder line's SKU. */
export function embedBodyToken(styleId: string, style?: { sku?: unknown } | null): string {
  const fromHub = typeof style?.sku === "string" ? style.sku.trim() : "";
  if (/^CUSTOM-[A-Za-z0-9]/.test(fromHub) && fromHub.length <= 64) return fromHub.slice("CUSTOM-".length);
  return LEGACY_BODY_TOKEN[styleId] ?? styleId.toUpperCase().replace(/-/g, " ");
}

/** What was picked for the front, in the three shapes the journey has. */
export type EmbedGraphic =
  /** Made in the editor: the staged print file, as in a "design" message. */
  | { kind: "custom"; art: { url: string; sha256: string }; designUrl: string | null }
  /** A design the store sells: its print file on the store's own CDN. */
  | { kind: "shopify"; design: string; title: string; art: string }
  /** A graphic uploaded in the hub: its print file and the sha256 of it. */
  | { kind: "hub"; design: string; title: string; art: { url: string; sha256: string } };

export type EmbedChoice = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "choice";
  /** Which send this is (1, 2, …), for the framing page's "held" answer. */
  seq: number | null;
  /** The body style: the hub's id and name, and the body as Paper names it. */
  style: { id: string; name: string; body: string };
  graphic: EmbedGraphic;
  /** The inside-flap card the gift message prints on, or null for a plain one. */
  messageCard: string | null;
  /** A small picture of the front: a data URL, or the design's thumbnail. */
  preview: string | null;
  /** The box the pick was shown on, or null when the style has no photo or
   *  no label placement (the Stage then shows no box either). */
  box: EmbedBox | null;
};

/** A body style's box photo, and where on it the front label sits — the
 *  placement as fractions of the photo, exactly as the Stage uses it. */
export type EmbedBox = {
  photo: string;
  zone: { x: number; y: number; w: number; h: number };
};

/**
 * The box a style is shown on, for the framing page to draw the pick the way
 * this page showed it. Null unless there is a photo AND a placement that
 * lies on it: a zone that is missing, not numbers, or off the photo is not
 * passed on, so the framing page never draws a label somewhere it is not.
 */
export function embedBoxFor(style: {
  boxImageUrl: string | null;
  logoZone: { x: number; y: number; w: number; h: number } | null;
}): EmbedBox | null {
  const zone = style.logoZone;
  if (!style.boxImageUrl || !zone) return null;
  const { x, y, w, h } = zone;
  const onPhoto =
    [x, y, w, h].every((n) => typeof n === "number" && Number.isFinite(n)) &&
    x >= 0 &&
    y >= 0 &&
    w > 0 &&
    h > 0 &&
    x + w <= 1.001 &&
    y + h <= 1.001;
  return onPhoto ? { photo: style.boxImageUrl, zone: { x, y, w, h } } : null;
}

export function embedChoiceMessage(input: {
  style: { id: string; name: string; sku?: string | null };
  graphic: EmbedGraphic;
  messageCard: string | null;
  preview: string | null;
  box?: EmbedBox | null;
  seq?: number | null;
}): EmbedChoice {
  return {
    source: EMBED_SOURCE,
    v: EMBED_VERSION,
    type: "choice",
    seq: input.seq ?? null,
    style: { id: input.style.id, name: input.style.name, body: embedBodyToken(input.style.id, input.style) },
    graphic: input.graphic,
    messageCard: input.messageCard,
    preview: input.preview,
    box: input.box ?? null,
  };
}

/**
 * The journey's pick, as the embed reports it. Null while it cannot be
 * reported: a design made in the editor whose print file is not staged yet,
 * or a library design with no print file at all.
 */
export function embedGraphicFor(
  g:
    | { type: "custom"; art?: string | null; artSha256?: string | null; designUrl?: string | null }
    | { type: "shopify"; design: string; title: string; art: string | null }
    | { type: "hub"; design: string; title: string; art: string | null; artSha256: string | null },
): EmbedGraphic | null {
  if (g.type === "custom") {
    return g.art && g.artSha256
      ? { kind: "custom", art: { url: g.art, sha256: g.artSha256 }, designUrl: g.designUrl ?? null }
      : null;
  }
  if (g.type === "hub") {
    return g.art && g.artSha256
      ? { kind: "hub", design: g.design, title: g.title, art: { url: g.art, sha256: g.artSha256 } }
      : null;
  }
  return g.art ? { kind: "shopify", design: g.design, title: g.title, art: g.art } : null;
}

/**
 * What a pick is, as one string: the body and the front. Two picks with the
 * same key are the same pick. A design made in the editor is known by its
 * print file's sha256, so a design changed since it was sent is a different
 * pick (and one whose print file is not staged yet is never a sent one).
 */
export function embedPickKey(
  styleId: string,
  g:
    | { type: "custom"; artSha256?: string | null }
    | { type: "shopify"; design: string }
    | { type: "hub"; design: string },
): string {
  const front = g.type === "custom" ? `custom:${g.artSha256 ?? ""}` : `${g.type}:${g.design}`;
  return `${styleId}|${front}`;
}

/** How what is on screen stands against what the framing page was last sent. */
export type EmbedPickState =
  /** Nothing is with the framing page (never sent, or it let the pick go). */
  | "none"
  /** What is on screen is what was last sent. */
  | "current"
  /** Something else is on screen now. */
  | "changed"
  /** The button was pressed; the pick goes the moment its design is saved. */
  | "saving";

export function embedPickState(input: {
  /** embedPickKey of what was last sent, or null. */
  sentKey: string | null;
  /** embedPickKey of what is on screen. */
  nowKey: string;
  /** "Use this piñata" was pressed and the pick is waiting for its print file. */
  waiting: boolean;
  /** The editor is open: a design is being made or changed and is not the pick yet. */
  editing?: boolean;
}): EmbedPickState {
  if (input.waiting) return "saving";
  if (input.sentKey === null) return "none";
  // Work going on in the editor is "something else" until it is used.
  if (input.editing) return "changed";
  return input.sentKey === input.nowKey ? "current" : "changed";
}

export type EmbedPickStateMessage = {
  source: typeof EMBED_SOURCE;
  v: typeof EMBED_VERSION;
  type: "pick-state";
  state: EmbedPickState;
};

export function embedPickStateMessage(state: EmbedPickState): EmbedPickStateMessage {
  return { source: EMBED_SOURCE, v: EMBED_VERSION, type: "pick-state", state };
}

/** The pick last sent to the framing page, and what it has said about it. */
export type EmbedSent = {
  /** embedPickKey of what was sent. */
  key: string;
  /** Its number, which the framing page's answer carries. */
  seq: number;
  /** "sent": no answer (yet). "kept": it has its copy. "failed": it could not take it. */
  held: "sent" | "kept" | "failed";
};

/**
 * What is remembered as sent, after the framing page's answer. Only an
 * answer about the LATEST pick counts — one about an older pick changes
 * nothing — and a pick it let go again is no longer a sent one at all.
 */
export function embedSentAfterHeld(sent: EmbedSent | null, held: EmbedHeld): EmbedSent | null {
  if (!sent || sent.seq !== held.seq) return sent;
  if (held.state === "released") return null;
  return { ...sent, held: held.state };
}

/** What the framing page did with the pick numbered `seq`. */
export type EmbedHeld = {
  seq: number;
  /** It has its own copy · it could not take it · it let it go again. */
  state: "kept" | "failed" | "released";
};

/**
 * Read a "held" the framing page sent. Null for anything else, from anywhere
 * else, or not of this version.
 */
export function readHeld(
  origin: string,
  data: unknown,
  allowedOrigins: readonly string[],
): EmbedHeld | null {
  if (!allowedOrigins.includes(origin)) return null;
  if (!data || typeof data !== "object") return null;
  const m = data as Record<string, unknown>;
  if (m.source !== EMBED_SOURCE || m.v !== EMBED_VERSION || m.type !== "held") return null;
  if (typeof m.seq !== "number" || !Number.isInteger(m.seq) || m.seq < 1) return null;
  if (m.state !== "kept" && m.state !== "failed" && m.state !== "released") return null;
  return { seq: m.seq, state: m.state };
}
