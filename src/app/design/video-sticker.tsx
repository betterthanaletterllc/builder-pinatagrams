"use client";

import { useMemo } from "react";
import {
  codeImageSrc,
  STICKER_CAPTION,
  STICKER_INK,
  STICKER_PAD,
  STICKER_RADIUS,
  STICKER_TEXT,
} from "@/lib/video-client";
import { STICKER_ASPECT } from "@/lib/video";

/**
 * The video code's tile as it prints: white, rounded, the code, and "Scan
 * for a video" under it. One drawing in a 100-wide box, so it scales to
 * whatever it is put in — the box preview, the placing screen — with the
 * same proportions lib/video-client's drawSticker prints.
 */
export default function VideoSticker({ svg, className }: { svg: string; className?: string }) {
  const src = useMemo(() => codeImageSrc(svg), [svg]);
  const draft = svg.includes('data-btal-draft="true"');
  const W = 100;
  const H = W * STICKER_ASPECT;
  const pad = W * STICKER_PAD;
  const side = W - pad * 2;
  const capTop = pad + side;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className={className}
      role="img"
      aria-label={draft ? "QR preview only" : "The QR code for your video message"}
      style={{ display: "block", width: "100%", height: "100%" }}
    >
      <rect width={W} height={H} rx={W * STICKER_RADIUS} fill="#FFFFFF" />
      <image href={src} x={pad} y={pad} width={side} height={side} />
      <text
        x={W / 2}
        y={capTop + (H - capTop) / 2}
        fontSize={W * STICKER_TEXT}
        fontWeight={700}
        fontFamily='Poppins, "Helvetica Neue", Arial, sans-serif'
        textAnchor="middle"
        dominantBaseline="central"
        fill={STICKER_INK}
      >
        {draft ? "Preview only" : STICKER_CAPTION}
      </text>
    </svg>
  );
}
