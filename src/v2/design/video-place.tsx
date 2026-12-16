"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import VideoSticker from "@/app/design/video-sticker";
import {
  clampSticker,
  defaultSticker,
  LABEL_IN,
  STICKER_MAX,
  STICKER_MIN,
  stickerBox,
  type StickerPos,
} from "@/lib/video";
import { Button } from "../ui/controls";

import s from "./steps.module.css";

/** Inline editor. Keep pointer movements local until Done. */
export default function VideoPlace({
  labelArt,
  svg,
  value,
  onDone,
}: {
  labelArt: string;
  svg: string;
  value: StickerPos;
  onDone: (p: StickerPos) => void;
}) {
  const [pos, setPos] = useState<StickerPos>(() => clampSticker(value));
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
    <div>
      <div
        ref={labelRef}
        className={`${s.placeLabel} ph-no-capture`}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget || e.button !== 0) return;
          const point = at(e);
          setPos((cur) => clampSticker({ ...cur, ...point }));
        }}
      >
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

      <p className={s.small}>Drag the code or tap the label to move it.</p>
      <div className={s.videoTools}>
        <Button variant="secondary" onClick={() => setPos(defaultSticker())}>
          Reset
        </Button>
        <Button onClick={() => onDone(clampSticker(pos))}>Done</Button>
      </div>
    </div>
  );
}
