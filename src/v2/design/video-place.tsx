"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import VideoSticker from "@/app/design/video-sticker";
import {
  clampSticker,
  LABEL_IN,
  STICKER_MAX,
  STICKER_MIN,
  stickerBox,
  type StickerPos,
} from "@/lib/video";
import { Button } from "../ui/controls";
import Sheet from "../ui/sheet";
import s from "./steps.module.css";

const CORNERS: { id: string; label: string; x: number; y: number }[] = [
  { id: "tl", label: "Top left", x: 0, y: 0 },
  { id: "tr", label: "Top right", x: 1, y: 0 },
  { id: "bl", label: "Bottom left", x: 0, y: 1 },
  { id: "br", label: "Bottom right", x: 1, y: 1 },
];

/**
 * "Place your code": the front label, big, with the video code's tile on
 * it. Drag the tile, or tap a corner; the slider sets its size. Nothing is
 * saved until Done — the print file is made once, for the final spot. The
 * tile can't leave the label or shrink below what a phone can scan
 * (lib/video clampSticker — the same limits the print file uses).
 */
export default function VideoPlace({
  open,
  onClose,
  labelArt,
  svg,
  value,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  /** The label's picture (the design's front graphic). */
  labelArt: string | null;
  svg: string;
  value: StickerPos;
  onDone: (p: StickerPos) => void;
}) {
  const [pos, setPos] = useState<StickerPos>(() => clampSticker(value));
  // Reopened: start from where the code is now, not from an abandoned drag.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setPos(clampSticker(value));
  }
  const labelRef = useRef<HTMLDivElement>(null);
  const grab = useRef<{ dx: number; dy: number; id: number } | null>(null);

  const at = (e: PointerEvent<HTMLElement>) => {
    const r = labelRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const p = at(e);
    grab.current = { dx: p.x - pos.x, dy: p.y - pos.y, id: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const g = grab.current;
    if (!g || g.id !== e.pointerId) return;
    const p = at(e);
    setPos((cur) => clampSticker({ ...cur, x: p.x - g.dx, y: p.y - g.dy }));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (grab.current?.id === e.pointerId) grab.current = null;
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const d =
      e.key === "ArrowLeft"
        ? { x: -step, y: 0 }
        : e.key === "ArrowRight"
          ? { x: step, y: 0 }
          : e.key === "ArrowUp"
            ? { x: 0, y: -step }
            : e.key === "ArrowDown"
              ? { x: 0, y: step }
              : null;
    if (!d) return;
    e.preventDefault();
    setPos((cur) => clampSticker({ ...cur, x: cur.x + d.x, y: cur.y + d.y }));
  };

  const box = stickerBox(pos);
  const inches = (pos.size * LABEL_IN.w).toFixed(1);
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Place your code"
      threeQuarter
      footer={
        <Button
          block
          onClick={() => {
            onDone(clampSticker(pos));
            onClose();
          }}
        >
          Done
        </Button>
      }
    >
      <p className={s.small} style={{ marginTop: 0 }}>
        Drag the code to where you want it on the label. It prints exactly there.
      </p>
      <div ref={labelRef} className={`${s.placeLabel} ph-no-capture`}>
        {labelArt && (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img src={labelArt} alt="Your label" draggable={false} />
        )}
        <div
          className={s.placeCode}
          role="slider"
          tabIndex={0}
          aria-label="The code's position. Arrow keys move it."
          aria-valuetext={`${Math.round(pos.x * 100)}% across, ${Math.round(pos.y * 100)}% down`}
          aria-valuenow={Math.round(pos.x * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          style={{
            left: `${box.left * 100}%`,
            top: `${box.top * 100}%`,
            width: `${box.w * 100}%`,
            height: `${box.h * 100}%`,
          }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
          onKeyDown={key}
        >
          <VideoSticker svg={svg} />
        </div>
      </div>

      <label className={s.placeSize}>
        <span>Size</span>
        <input
          type="range"
          min={STICKER_MIN}
          max={STICKER_MAX}
          step={0.0025}
          value={pos.size}
          aria-valuetext={`${inches} inches wide`}
          onChange={(e) => setPos((cur) => clampSticker({ ...cur, size: Number(e.target.value) }))}
        />
        <span className={s.placeInches}>{inches} in</span>
      </label>

      <div className={s.placeCorners} role="group" aria-label="Move the code to a corner">
        {CORNERS.map((c) => (
          <Button
            key={c.id}
            variant="secondary"
            size="sm"
            onClick={() => setPos((cur) => clampSticker({ ...cur, x: c.x, y: c.y }))}
          >
            {c.label}
          </Button>
        ))}
      </div>
    </Sheet>
  );
}
