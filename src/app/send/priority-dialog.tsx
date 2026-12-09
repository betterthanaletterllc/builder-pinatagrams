"use client";

import { useEffect, useId, useRef } from "react";
import { Button } from "@/v2/ui/controls";
import s from "./send.module.css";

/**
 * The owner's rule (2026-12-08): a FedEx piñata going to a PO box or a
 * military address ships by USPS Priority Mail instead, and the buyer must
 * SEE that — "a pop-up or something that really alerts them". A native
 * modal <dialog> that only its two buttons close: Esc is ignored, and a tap
 * outside does nothing. "OK, ship by USPS Priority" confirms the switch for
 * this address; "Change the address" opens that piñata to edit.
 */
export default function PriorityDialog({
  name,
  where,
  notice,
  guaranteeCents = 0,
  dateText = "",
  onOk,
  onChange,
}: {
  name: string;
  where: string;
  notice: string;
  /** The guaranteed-date add-on this piñata had (removed: Priority can't
   *  guarantee a day). 0 = it had none. */
  guaranteeCents?: number;
  /** "Thu, Dec 17": the day it is aimed at. */
  dateText?: string;
  onOk: () => void;
  onChange: () => void;
}) {
  const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (d?.open) d.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={s.priority}
      aria-labelledby={titleId}
      // Esc would close it without an answer: the buyer must choose.
      onCancel={(e) => e.preventDefault()}
    >
      <h2 id={titleId} className={s.h2}>
        This piñata will ship by USPS Priority Mail
      </h2>
      <div className="ph-sensitive" data-ph-mask>
        <p className={s.giftMeta}>
          <strong>For {name || "this person"}</strong>
          {where ? (
            <>
              <br />
              <span className={s.muted}>{where}</span>
            </>
          ) : null}
        </p>
      </div>
      <p className={s.priorityText}>{notice}</p>
      <p className={s.muted}>
        {guaranteeCents > 0
          ? `Priority can't guarantee a day, so we've removed the ${usd(guaranteeCents)} guaranteed-date add-on. This piñata now costs ${usd(guaranteeCents)} less.`
          : "You pay the same as for FedEx."}
      </p>
      <p className={s.muted}>
        Priority usually takes 1–3 business days.
        {dateText ? ` We'll ship it to arrive around ${dateText}, but it may land a day or two either side.` : ""}
      </p>
      <div className={s.priorityActions}>
        <Button onClick={onOk} autoFocus>
          OK, ship by USPS Priority
        </Button>
        <Button variant="secondary" onClick={onChange}>
          Change the address
        </Button>
      </div>
    </dialog>
  );
}
