"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LogoZone } from "@/lib/hub";
import { stickerBox, type StickerPos } from "@/lib/video";
import VideoSticker from "./video-sticker";

/**
 * The persistent "your box" preview: the customer's choices accumulate on
 * the actual box through the flow.
 *  - closed: the style's box photo with the chosen graphic composited into
 *    its logoZone (plain positioned <img> — same math as the editor).
 *  - open: the message step. Shows the open box (photo at /box-open.jpg,
 *    graceful SVG illustration fallback) with the gift message rendered live
 *    on the INSIDE FLAP — that's physically where it goes.
 * Both layers stay mounted; opacity crossfades between them.
 */

// Printable flap rectangle on the open-box PHOTO (public/box-open.jpg —
// cropped from images/empty_box_open.jpg), as fractions of the image.
// Measured against the flap's flat central area — adjust if the asset changes.
const PHOTO_MESSAGE_ZONE = { x: 0.25, y: 0.795, w: 0.5, h: 0.145 };
// Same rectangle for the SVG fallback illustration below.
const SVG_MESSAGE_ZONE = { x: 0.3, y: 0.78, w: 0.4, h: 0.17 };
// Where the piñata cutout sits inside the open box (bottom-anchored so it
// looks nestled against the box floor, just above the flap fold).
const PHOTO_PINATA_ZONE = { x: 0.22, y: 0.2, w: 0.56, h: 0.47 };
const SVG_PINATA_ZONE = { x: 0.3, y: 0.28, w: 0.4, h: 0.4 };

// Intrinsic sizes of the preview photos, as width/height attributes: the
// browser reserves the box before the image arrives (no layout shift). If a
// photo ever has a different shape, its real aspect takes over on load.
const BOX_PHOTO = { w: 1080, h: 1080 }; // hub catalog/boxes/*.webp
const INTERIOR_PHOTO = { w: 900, h: 1251 }; // hub box-interior + box-open.jpg
const LABEL_ART = { w: 2400, h: 1170 }; // 8 × 3.9 in @ 300 dpi

// About half the message cards are SVG files (the default card for hub
// graphics and custom designs too). Unlike a PNG/JPG, an SVG keeps its own
// 2:1 shape inside the flap's wider box: it sat centred with a gap each side,
// filled by whatever the file has past its page edge — Canva's bleed in the
// border colour (sides ~2.5x thicker than top and bottom) or in white (white
// strips beside the border). A copy with preserveAspectRatio="none" stretches
// edge to edge like the other cards, the bleed cut off at the page edge.
// Shopify's CDN allows the cross-origin read; any failure → the file as is.
const stretchedCards = new Map<string, Promise<string>>();

const isSvgUrl = (url: string) => /\.svg(?:[?#]|$)/i.test(url);

function stretchSvg(svg: string): string {
  return svg.replace(/<svg\b[^>]*>/, (tag) => {
    let t = tag.replace(/\spreserveAspectRatio=(["'])[^"']*\1/, "");
    // width/height from the viewBox where missing, so the card keeps its
    // 2:1 shape wherever it is shown at its true aspect (desktop v1)
    const vb = /\sviewBox=(["'])([^"']+)\1/.exec(t);
    if (vb) {
      const [, , w, h] = vb[2].trim().split(/[\s,]+/);
      if (w && h && !/\swidth=/.test(t)) t = t.replace(/^<svg/, `<svg width="${w}"`);
      if (w && h && !/\sheight=/.test(t)) t = t.replace(/^<svg/, `<svg height="${h}"`);
    }
    return t.replace(/^<svg/, '<svg preserveAspectRatio="none"');
  });
}

function stretchedCard(url: string): Promise<string> {
  let p = stretchedCards.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`card ${r.status}`))))
      .then((svg) => URL.createObjectURL(new Blob([stretchSvg(svg)], { type: "image/svg+xml" })))
      .catch(() => url);
    stretchedCards.set(url, p);
  }
  return p;
}

/** The card's src: PNG/JPG as they are; an SVG once its stretching copy is
 *  ready (null until then — the card shows plain white under the words). */
function useCardSrc(url: string | null, active: boolean): string | null {
  const svg = !!url && isSvgUrl(url);
  const [ready, setReady] = useState<{ url: string; src: string } | null>(null);
  useEffect(() => {
    if (!url || !svg || !active) return;
    let live = true;
    void stretchedCard(url).then((src) => {
      if (live) setReady({ url, src });
    });
    return () => {
      live = false;
    };
  }, [url, svg, active]);
  if (!url) return null;
  if (!svg) return url;
  return ready?.url === url ? ready.src : null;
}

function whenIdle(cb: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(cb, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const t = window.setTimeout(cb, 1500); // Safari: no requestIdleCallback
  return () => window.clearTimeout(t);
}

function OpenBoxSvg() {
  // Minimal open-box illustration: interior + fold-out flap at the bottom.
  return (
    <svg viewBox="0 0 600 500" className="box-img" aria-hidden>
      <rect width="600" height="500" fill="#f6f2ee" />
      {/* interior back wall */}
      <rect x="170" y="30" width="260" height="330" fill="#ffffff" stroke="#d8d2c8" />
      <rect x="150" y="14" width="300" height="20" fill="#efeae2" stroke="#d8d2c8" />
      <rect x="150" y="14" width="22" height="360" fill="#f3eee6" stroke="#d8d2c8" />
      <rect x="428" y="14" width="22" height="360" fill="#f3eee6" stroke="#d8d2c8" />
      {/* fold-out lid / inside flap */}
      <polygon
        points="150,376 450,376 492,478 108,478"
        fill="#ffffff"
        stroke="#d8d2c8"
      />
      <line x1="150" y1="376" x2="450" y2="376" stroke="#c9c2b6" strokeDasharray="6 5" />
    </svg>
  );
}

/**
 * Where a video code sits on the inside message card, as shares of the
 * card's width: it starts at `x`, is `w` wide, and the words stop `gap`
 * short of it. The printed card (Paper) follows the same layout.
 */
const INSIDE_CODE = { x: 0.7, w: 0.22, gap: 0.03 };

/** The video code's tile over the front label, where the customer put it. */
function FrontCode({ zone, code }: { zone: LogoZone; code: { svg: string } & StickerPos }) {
  const b = stickerBox(code);
  return (
    <span
      className="box-code"
      style={{
        left: `${(zone.x + b.left * zone.w) * 100}%`,
        top: `${(zone.y + b.top * zone.h) * 100}%`,
        width: `${b.w * zone.w * 100}%`,
        height: `${b.h * zone.h * 100}%`,
      }}
    >
      <VideoSticker svg={code.svg} />
    </span>
  );
}

export default function BoxPreview({
  styleName,
  boxImageUrl,
  logoZone,
  artUrl,
  message,
  filling,
  deliveryDate,
  mode,
  variant = "full",
  interiorUrl,
  messageZone,
  messageCard,
  messagePadding,
  pinataSrc,
  pinataFallback,
  pinataZone: pinataZoneProp,
  frontCode,
  insideCode,
}: {
  styleName: string;
  boxImageUrl: string | null;
  logoZone: LogoZone | null;
  artUrl: string | null;
  message: string;
  filling: string | null;
  deliveryDate: string | null;
  mode: "closed" | "open";
  // "bare" hides the meta block (style name, filling, arrival) — used on the
  // message step where the box + text field should be the whole page.
  variant?: "full" | "bare";
  // Hub-configured interior photo + zone (admin /catalog); local fallbacks
  // keep the preview working when the hub hasn't been configured yet.
  interiorUrl?: string | null;
  messageZone?: LogoZone | null;
  // The design's matching inside-flap card (graphics/message) — rendered
  // UNDER the message text so the preview matches what Paper prints.
  // Absent → the interior photo's blank card shows through as before.
  messageCard?: string | null;
  // Hub-tunable padding (admin /catalog) keeping the text inside the card's
  // border art, as percent of the card. Absent → the CSS default (12/7).
  messagePadding?: { x: number; y: number } | null;
  // The chosen piñata, nestled inside the open box: transparent cutout first
  // (/pinatas/{id}.png), the hub catalog image as fallback. The zone comes
  // from the hub (admin "Box placement" per style) with a built-in default.
  pinataSrc?: string | null;
  pinataFallback?: string | null;
  pinataZone?: LogoZone | null;
  /** A video message's code printed on the front label: its picture and
   *  where it sits (fractions of the label). */
  frontCode?: ({ svg: string } & StickerPos) | null;
  /** …or printed inside, on the message card (bottom-right corner). */
  insideCode?: { svg: string } | null;
}) {
  const [photoFailed, setPhotoFailed] = useState(false);
  // 0 = cutout, 1 = hub image fallback, 2 = give up
  const [pinataAttempt, setPinataAttempt] = useState(0);
  const zone =
    (!photoFailed ? messageZone : null) ??
    (photoFailed ? SVG_MESSAGE_ZONE : PHOTO_MESSAGE_ZONE);
  const interiorSrc = (!photoFailed && interiorUrl) || "/box-open.jpg";
  const pinataZone =
    (!photoFailed ? pinataZoneProp : null) ??
    (photoFailed ? SVG_PINATA_ZONE : PHOTO_PINATA_ZONE);
  const pinataImg =
    pinataAttempt === 0 ? pinataSrc : pinataAttempt === 1 ? pinataFallback : null;

  // The open box (interior photo, ~170 KB piñata cutout, message card) is
  // only seen on the message step. Fetch it when it's shown — or once the
  // page has loaded and the browser is idle, so the crossfade is ready by
  // then — never in the way of the closed box, the page's LCP image.
  const [openWarm, setOpenWarm] = useState(false);
  const showOpen = openWarm || mode === "open";
  const cardSrc = useCardSrc(photoFailed ? null : (messageCard ?? null), showOpen);
  useEffect(() => {
    if (mode === "open") setOpenWarm(true); // stays mounted afterwards
  }, [mode]);
  useEffect(() => {
    if (openWarm) return;
    let cancel = () => {};
    const warm = () => {
      cancel = whenIdle(() => setOpenWarm(true));
    };
    if (document.readyState === "complete") warm();
    else {
      window.addEventListener("load", warm, { once: true });
      cancel = () => window.removeEventListener("load", warm);
    }
    return () => cancel();
  }, [openWarm]);

  // Auto-fit: shrink the text until the whole message sits inside the white
  // card (padding included). Runs after layout; opacity-hidden layers still
  // have geometry, so this works even before the crossfade reveals it.
  const msgRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const onCard = !!messageCard && !photoFailed;
  const hasInsideCode = !!insideCode;
  useLayoutEffect(() => {
    const el = msgRef.current;
    if (!el) return;
    const fit = () => {
      if (onCard) {
        // The padding is a percent of the CARD (the hub's numbers), not of
        // the whole photo — CSS % padding measures the photo's width, which
        // squeezed the text into a sliver. The box is the card's width and
        // 78% of its height (it stops above the logo strip).
        // Floors under the hub's numbers: a long message fills the box to
        // its edges, and the card's border art needs at least this much
        // clear space (percent of the card) above and beside the words.
        const px = Math.max(messagePadding?.x ?? 0, 16);
        const py = Math.max(messagePadding?.y ?? 0, 14);
        const padX = (el.offsetWidth * px) / 100;
        const padY = (el.offsetHeight / 0.78) * (py / 100);
        // A video code on the card takes the right side; the words wrap in
        // what is left of it.
        const padR = hasInsideCode ? el.offsetWidth * (1 - INSIDE_CODE.x + INSIDE_CODE.gap) : padX;
        el.style.padding = `${padY}px ${padR}px ${padY}px ${padX}px`;
        // Words that still don't fit are cut at the text box, never drawn
        // over the card's border art (overflow alone clips at the padding).
        el.style.clipPath = `inset(${padY}px ${padR}px ${padY}px ${padX}px)`;
      } else {
        el.style.padding = "";
        el.style.paddingRight = hasInsideCode
          ? `${el.offsetWidth * (1 - INSIDE_CODE.x + INSIDE_CODE.gap)}px`
          : "";
        el.style.clipPath = "";
      }
      // Shrink until it fits. Once the words are small, tighter line spacing
      // goes first (a many-line message on a phone-sized card) so every line
      // shows instead of the first and last being cut at the box.
      // Fit is measured on the words themselves against the padded box —
      // both edges. (el.scrollHeight only sees what spills past the BOTTOM of
      // a centred flex box, so an overflow split top/bottom could pass as a
      // fit and then be clipped at both ends: the "half a message" bug.)
      const text = textRef.current;
      const cs = getComputedStyle(el);
      const availH = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const availW = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      // no room yet (a hidden or still-collapsing layer): a later re-fit sizes it
      if (!text || availH <= 0 || availW <= 0) return;
      // (width: a word wider than the line — only possible where the browser
      // can't break it — shows as the span's own horizontal overflow)
      const over = () => text.offsetHeight > availH + 0.5 || text.scrollWidth > text.clientWidth + 1;
      let size = 16;
      let leading = 1.35;
      el.style.fontSize = `${size}px`;
      el.style.lineHeight = String(leading);
      while (over()) {
        if (size > 8) size -= 0.5;
        else if (leading > 1.12) leading = Math.round((leading - 0.05) * 100) / 100;
        else if (size > 3.5) size -= 0.25;
        else break;
        el.style.fontSize = `${size}px`;
        el.style.lineHeight = String(leading);
      }
    };
    fit();
    // re-fit when the zone's rendered size changes (rotation, window resize,
    // the stage settling after a step change), once the web font has arrived
    // (its glyphs are wider), and once more after the step's transitions —
    // a fit taken mid-change must never stick.
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    if (el.parentElement) ro.observe(el.parentElement);
    let live = true;
    void document.fonts?.ready.then(() => live && fit());
    const onFonts = () => live && fit();
    document.fonts?.addEventListener?.("loadingdone", onFonts);
    const raf = requestAnimationFrame(() => live && fit());
    const late = window.setTimeout(() => live && fit(), 400);
    return () => {
      live = false;
      ro.disconnect();
      document.fonts?.removeEventListener?.("loadingdone", onFonts);
      cancelAnimationFrame(raf);
      window.clearTimeout(late);
    };
  }, [message, mode, onCard, hasInsideCode, zone.w, zone.h, messagePadding?.x, messagePadding?.y]);

  return (
    <div className="box-preview">
      <div className="box-stage">
        {/* closed box + graphic */}
        <div className={"box-layer" + (mode === "closed" ? " visible" : "")}>
          {boxImageUrl ? (
            <div className="box-composite">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={boxImageUrl}
                alt={`${styleName} box`}
                className="box-img"
                width={BOX_PHOTO.w}
                height={BOX_PHOTO.h}
                fetchPriority={mode === "closed" ? "high" : undefined}
              />
              {artUrl && logoZone && (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={artUrl}
                  alt="your graphic"
                  className="box-art"
                  style={{
                    left: `${logoZone.x * 100}%`,
                    top: `${logoZone.y * 100}%`,
                    width: `${logoZone.w * 100}%`,
                    height: `${logoZone.h * 100}%`,
                  }}
                />
              )}
              {frontCode && artUrl && logoZone && (
                <FrontCode zone={logoZone} code={frontCode} />
              )}
              {!artUrl && logoZone && (
                <div
                  className="box-art-placeholder"
                  style={{
                    left: `${logoZone.x * 100}%`,
                    top: `${logoZone.y * 100}%`,
                    width: `${logoZone.w * 100}%`,
                    height: `${logoZone.h * 100}%`,
                  }}
                >
                  Graphic here
                </div>
              )}
            </div>
          ) : (
            // No box photo for this style in the hub catalog yet: show the
            // piñata itself above its label — never the label alone.
            <div className="box-composite box-fallback">
              {pinataImg && (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={pinataImg}
                  alt={`${styleName} piñata`}
                  className="box-fallback-pinata"
                  decoding="async"
                  onError={() => setPinataAttempt((a) => a + 1)}
                />
              )}
              {artUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={artUrl}
                  alt="your graphic"
                  className="box-fallback-art"
                  width={LABEL_ART.w}
                  height={LABEL_ART.h}
                />
              ) : (
                <p className="note">Pick a graphic to see it on the box.</p>
              )}
            </div>
          )}
        </div>

        {/* open box + message on the inside flap */}
        <div className={"box-layer" + (mode === "open" ? " visible" : "")}>
          <div className="box-composite">
            {!showOpen ? null : photoFailed ? (
              <OpenBoxSvg />
            ) : (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={interiorSrc}
                alt="open box"
                className="box-img"
                width={INTERIOR_PHOTO.w}
                height={INTERIOR_PHOTO.h}
                decoding="async"
                onError={() => setPhotoFailed(true)}
              />
            )}
            {showOpen && pinataImg && (
              /* Width + bottom-edge anchored; height follows the image's own
                 aspect — so scaling the zone directly scales the piñata with
                 no dead air above it. zone.h only records the footprint. */
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={pinataImg}
                alt="your piñata, in the box"
                className="box-pinata"
                decoding="async"
                onError={() => setPinataAttempt((a) => a + 1)}
                style={{
                  left: `${pinataZone.x * 100}%`,
                  bottom: `${(1 - (pinataZone.y + pinataZone.h)) * 100}%`,
                  width: `${pinataZone.w * 100}%`,
                }}
              />
            )}
            {showOpen && messageCard && !photoFailed && (
              // The matching card sits in the flap zone, text painted on top.
              // Its art is laid out 3x and scaled back down (.flap-card-art):
              // Safari draws the masked pictures inside an SVG — the logo on
              // most cards — at one pixel per CSS pixel of the image's box,
              // so at 1x they blur on a phone's 3x screen.
              <span
                className="flap-card"
                style={{
                  left: `${zone.x * 100}%`,
                  top: `${zone.y * 100}%`,
                  width: `${zone.w * 100}%`,
                  height: `${zone.h * 100}%`,
                }}
              >
                {cardSrc && (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img src={cardSrc} alt="" className="flap-card-art" decoding="async" />
                )}
              </span>
            )}
            <div
              ref={msgRef}
              className={
                "flap-message" +
                (messageCard && !photoFailed ? " on-card" : "")
              }
              style={{
                left: `${zone.x * 100}%`,
                top: `${zone.y * 100}%`,
                width: `${zone.w * 100}%`,
                // On the card, the text box stops ABOVE the Piñatagrams logo
                // baked into the card art's bottom strip (~22% of the card) —
                // placeholder and typed words both stay clear of it.
                height: `${zone.h * (onCard ? 78 : 100)}%`,
                // on the card, the padding is set in px by the auto-fit
                // above (a percent of the card, not of the photo)
              }}
            >
              <span ref={textRef} className="flap-text">
                {message || "Your message appears here, printed on the inside flap."}
              </span>
            </div>
            {insideCode && (
              // The video code on the message card: on the right, beside
              // the words, clear of the card's logo strip (INSIDE_CODE).
              <span
                className="box-code"
                style={{
                  left: `${(zone.x + zone.w * INSIDE_CODE.x) * 100}%`,
                  top: `${(zone.y + zone.h * 0.07) * 100}%`,
                  width: `${zone.w * INSIDE_CODE.w * 100}%`,
                  height: `${zone.h * (onCard ? 0.66 : 0.86) * 100}%`,
                }}
              >
                <VideoSticker svg={insideCode.svg} />
              </span>
            )}
          </div>
        </div>
      </div>

      {variant === "full" && (
        <div className="box-meta">
          <strong>{styleName} piñata</strong>
          {mode === "open" && (
            <p className="note">
              Your message is printed right here — on the flap they see the
              moment the box opens.
            </p>
          )}
          {filling && <p className="note">Filled with {filling}</p>}
          {deliveryDate && <p className="note">Arriving {deliveryDate}</p>}
        </div>
      )}
    </div>
  );
}
