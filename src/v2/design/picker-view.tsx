"use client";

import Image from "next/image";
import {
  type CSSProperties,
  forwardRef,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { fitTiles, type TileFit } from "@/lib/fit-tiles";
import type { HubBodyStyle } from "@/lib/hub";
import { BEST_SELLER_BODIES, bodyGroup } from "../lib/defaults";
import { PINATA_HEIGHT_IN } from "../lib/text";
import { Check } from "../ui/icons";
import f from "./flow.module.css";
import s from "./steps.module.css";

/** When an occasion piñata is in season: [month, day] from → through. */
const SEASONS: Record<string, [from: [number, number], through: [number, number]]> = {
  reindeer: [[11, 1], [12, 25]],
  vampire: [[9, 1], [10, 31]],
  grad: [[4, 15], [6, 30]],
  pride: [[6, 1], [6, 30]],
  "star-spangled": [[6, 15], [7, 4]],
};

function inSeason(styleId: string, now: Date): boolean {
  const season = SEASONS[styleId];
  if (!season) return false;
  const at = (now.getMonth() + 1) * 100 + now.getDate();
  const [[fm, fd], [tm, td]] = season;
  return at >= fm * 100 + fd && at <= tm * 100 + td;
}

/**
 * The picker's order: the best seller first (Googly, the default), then the
 * piñata made for the season (the reindeer in December), the other best
 * sellers, the other everyday ones, and the rest of the occasion ones —
 * each group in the hub's own order. It never follows the selection, so
 * the grid is the same grid every time it opens.
 */
export function pickerOrder(styles: HubBodyStyle[], now = new Date()): HubBodyStyle[] {
  const rank = (b: HubBodyStyle) => {
    const best = BEST_SELLER_BODIES.indexOf(b.id);
    if (best === 0) return 0;
    if (inSeason(b.id, now)) return 1;
    if (best > 0) return 1 + best;
    return bodyGroup(b.id) === "everyday" ? 10 : 20;
  };
  // Array.prototype.sort is stable: ties keep the hub's order
  return [...styles].sort((a, b) => rank(a) - rank(b));
}

// useLayoutEffect warns when React renders on the server; there it has
// nothing to measure anyway.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** The grid's own gap from 640px up (flow.module.css .pickerGrid). */
const FIT_GAP = 12;
/** Smaller than this and a piñata is a smudge: let the page scroll instead. */
const FIT_MIN_ART = 76;
/** Bigger than this and the cutout photo runs out of pixels. */
const FIT_MAX_ART = 240;

/**
 * Beyond a phone, sizes the grid so EVERY piñata shows without scrolling:
 * the room is the window under the page's heading and above the bar, and
 * fitTiles picks the rows and columns that give the largest pictures in it.
 * Re-measured as the window (or anything above the grid) changes size.
 * Null on phones, and where the window is too small to show
 * them all at a size worth looking at — the CSS grid then scrolls.
 */
function useFit(count: number) {
  const body = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<TileFit | null>(null);

  useIsoLayoutEffect(() => {
    const b = body.current;
    const g = grid.current;
    if (!b || !g) return;
    // tablets and every desktop window; a phone keeps its three-across scroll
    const desktop = window.matchMedia("(min-width: 640px)");
    // What a tile adds around its picture is read off the page (names can
    // wrap, a tile can carry a note). Within one window size it only ever
    // counts UP, so a re-measure can't flip between two layouts.
    let room = "";
    let extra = 0;
    let padX = 14;
    const measure = () => {
      if (!desktop.matches) return setFit(null);
      const bar = b.parentElement?.querySelector<HTMLElement>(`.${f.bar}`);
      const top = g.getBoundingClientRect().top + window.scrollY;
      const width = g.clientWidth;
      const height = window.innerHeight - top - (bar?.offsetHeight ?? 0) - 12;
      let seen = 0;
      for (const tile of g.children) {
        const art = tile.querySelector<HTMLElement>("[data-art]");
        if (!art || !(tile instanceof HTMLElement)) continue;
        seen = Math.max(seen, tile.offsetHeight - art.offsetHeight);
        padX = Math.max(1, tile.offsetWidth - art.offsetWidth);
      }
      const key = `${width}x${height}`;
      extra = key === room ? Math.max(extra, seen) : seen;
      room = key;
      const next = fitTiles({
        count,
        width,
        height,
        gap: FIT_GAP,
        padX,
        extra: extra || 40,
        minArt: FIT_MIN_ART,
        maxArt: FIT_MAX_ART,
      });
      setFit((was) =>
        was?.cols === next?.cols && was?.tileW === next?.tileW && was?.artH === next?.artH
          ? was
          : next,
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(b);
    window.addEventListener("resize", measure);
    desktop.addEventListener("change", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      desktop.removeEventListener("change", measure);
    };
  }, [count]);

  return { body, grid, fit };
}

/**
 * "Choose your piñata": where a new piñata starts, and where Step 1's
 * "Change piñata" comes back to. Every style at once, the current one
 * marked; a tap picks it and goes straight on to the design (the bar's Next
 * keeps the marked one). Not a numbered step — the header shows no count
 * and an empty progress bar here.
 */
const PickerView = forwardRef<
  HTMLHeadingElement,
  {
    styles: HubBodyStyle[];
    current: string;
    /** False for a piñata the design on the label isn't sold on (a hub
     *  rule that checkout enforces): shown, not pickable, with the reason. */
    wearable: (styleId: string) => boolean;
    onPick: (style: HubBodyStyle) => void;
    banner?: ReactNode;
    /** The flow's ActionBar: price, soonest date, Next. */
    bar: ReactNode;
  }
>(function PickerView({ styles, current, wearable, onPick, banner, bar }, h1Ref) {
  const { body, grid, fit } = useFit(styles.length);
  return (
    <section className={f.pickerView}>
      <div ref={body} className={f.pickerBody}>
        {banner}
        <header className={f.pickerHead}>
          <h1 ref={h1Ref} tabIndex={-1} className={f.pickerTitle}>
            Choose your piñata
          </h1>
          <p className={f.pickerSub}>Every piñata is {PINATA_HEIGHT_IN} inches tall.</p>
        </header>
        <div
          ref={grid}
          className={f.pickerGrid}
          role="group"
          aria-label="Piñata styles"
          data-fit={fit ? "" : undefined}
          style={
            fit
              ? ({
                  "--pg-cols": fit.cols,
                  "--pg-tile-w": `${fit.tileW}px`,
                  "--pg-art-h": `${fit.artH}px`,
                } as CSSProperties)
              : undefined
          }
        >
          {pickerOrder(styles).map((b, i) => {
            const ok = wearable(b.id);
            return (
              <button
                key={b.id}
                type="button"
                className={`${s.bodyOption} ${f.pickerTile}`}
                data-selected={b.id === current}
                data-disabled={!ok || undefined}
                aria-pressed={b.id === current}
                disabled={!ok}
                onClick={() => onPick(b)}
              >
                <span className={`${s.bodyArt} ${f.pickerArt}`} data-art>
                  <Image
                    src={b.cutoutUrl ?? `/pinatas/${b.id}.png`}
                    alt=""
                    width={400}
                    height={400}
                    sizes="(min-width: 1024px) 240px, (min-width: 640px) 22vw, 30vw"
                    priority={i < 9}
                  />
                </span>
                <span>{b.name}</span>
                {!ok && <span className={s.small}>Not offered with this design</span>}
                <span className={s.tileCheck} aria-hidden="true">
                  <Check size={12} />
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {bar}
    </section>
  );
});

export default PickerView;
