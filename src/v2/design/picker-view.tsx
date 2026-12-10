"use client";

import Image from "next/image";
import { forwardRef, type ReactNode } from "react";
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
  return (
    <section className={f.pickerView}>
      <div className={f.pickerBody}>
        {banner}
        <header className={f.pickerHead}>
          <h1 ref={h1Ref} tabIndex={-1} className={f.pickerTitle}>
            Choose your piñata
          </h1>
          <p className={f.pickerSub}>Every piñata is {PINATA_HEIGHT_IN} inches tall.</p>
        </header>
        <div className={f.pickerGrid} role="group" aria-label="Piñata styles">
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
                <span className={s.bodyArt}>
                  <Image
                    src={b.cutoutUrl ?? `/pinatas/${b.id}.png`}
                    alt=""
                    width={400}
                    height={400}
                    sizes="(min-width: 1024px) 180px, (min-width: 640px) 22vw, 30vw"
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
