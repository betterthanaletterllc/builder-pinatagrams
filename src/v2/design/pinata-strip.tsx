"use client";

import Image from "next/image";
import { type CSSProperties, useEffect, useRef } from "react";
import type { HubBodyStyle } from "@/lib/hub";
import { ChevronRight } from "../ui/icons";
import f from "./flow.module.css";

/**
 * Step 1's piñata row, right under the box: a "Piñata" button (opens the
 * full picker) and every piñata as a small round picture — a tap puts that
 * piñata in the box at once. On a phone it is one sideways scroll that keeps
 * the current one in view when the arrows or a swipe change it; on a desktop
 * (flow.module.css) they all show, in two even rows.
 */
export default function PinataStrip({
  styles,
  current,
  onPick,
  onOpen,
}: {
  /** In the picker's order; only the ones this label can go on. */
  styles: HubBodyStyle[];
  current: string;
  onPick: (style: HubBodyStyle) => void;
  /** The "Piñata" button: the full picker. */
  onOpen: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  // Centre the current piñata in the row (its own scroll only — the page
  // never moves). No animation on the first paint.
  useEffect(() => {
    const row = scroller.current;
    const on = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !on) return;
    const left = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
    row.scrollTo({ left: Math.max(0, left), behavior: first.current ? "auto" : "smooth" });
    first.current = false;
  }, [current]);

  const name = styles.find((b) => b.id === current)?.name;
  // Desktop's grid: the button takes two cells, each piñata one — in one
  // row while that is few enough to stay a good size, else two even rows.
  const cells = styles.length + 2;
  const perRow = cells <= 11 ? cells : Math.ceil(cells / 2);
  return (
    <div className={f.pinataRow} style={{ "--pg-per-row": perRow } as CSSProperties}>
      <button type="button" className={f.pinataBtn} onClick={onOpen}>
        Piñata
        {name && <span className={f.srOnly}>: {name}. See all piñatas</span>}
        <ChevronRight size={16} />
      </button>
      <div ref={scroller} className={f.pinataScroll} role="group" aria-label="Piñata styles">
        {styles.map((b) => (
          <button
            key={b.id}
            type="button"
            className={f.pinataDot}
            aria-pressed={b.id === current}
            aria-label={b.name}
            title={b.name}
            onClick={() => b.id !== current && onPick(b)}
          >
            <Image
              src={b.cutoutUrl ?? `/pinatas/${b.id}.png`}
              alt=""
              width={96}
              height={96}
              sizes="48px"
            />
          </button>
        ))}
      </div>
    </div>
  );
}
