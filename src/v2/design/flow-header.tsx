"use client";

import Image from "next/image";
import Link from "next/link";
import logo from "../../../public/pinatagrams-logo.png";
import CartButton from "../chrome/cart-button";
import { STEPS } from "../lib/steps";
import { STEP_IDS, type StepId } from "../lib/types";
import { Check, ChevronLeft } from "../ui/icons";
import f from "./flow.module.css";

/**
 * The journey's own header. Phones: "‹ Back" · "Step N of 4" over the step's
 * title · cart, with a 4-segment progress bar — the title lives HERE on a
 * phone (the page's own h1 is for desktop and screen readers). Desktop:
 * Back · logo · a labelled stepper (reachable steps are buttons) · cart.
 * The piñata picker comes before the count: no step number, an empty bar,
 * and the logo (the way home) where Back would be. The site header steps
 * aside on /design, so there's never a double header.
 */
export default function FlowHeader({
  step,
  title,
  picker = false,
  maxReachable,
  backLabel,
  onBack,
  onStep,
  onCart,
  cartExtra,
  reviewOnly,
}: {
  step: StepId;
  /** The phone header's line: the step's title. */
  title: string;
  /** "Choose your piñata": before Step 1, not counted. */
  picker?: boolean;
  /** Highest step index the current draft can open. */
  maxReachable: number;
  backLabel: string;
  onBack: () => void;
  onStep: (s: StepId) => void;
  onCart: () => void;
  /** added to the cart badge: the piñata in progress, when it counts */
  cartExtra?: number;
  /** Order review with no piñata in progress: only Step 4 exists. */
  reviewOnly: boolean;
}) {
  const idx = STEPS[step].index;
  return (
    <header className={f.header}>
      <div className={f.hMobile}>
        {picker ? (
          <Link href="/" className={f.hHome}>
            <Image src={logo} alt="Piñatagrams home" className={f.hHomeLogo} sizes="70px" />
          </Link>
        ) : (
          <button type="button" className={f.hBack} onClick={onBack} aria-label={backLabel}>
            <ChevronLeft size={20} />
            <span aria-hidden="true">Back</span>
          </button>
        )}
        <p className={f.hTitle} style={{ margin: 0 }}>
          {!picker && (
            <span className={f.hEyebrow}>
              {reviewOnly ? "Your order" : `Step ${idx + 1} of 4`}
            </span>
          )}
          <span className={f.hName}>{title}</span>
        </p>
        <span className={f.hEnd}>
          <CartButton onClick={onCart} extra={cartExtra} />
        </span>
      </div>
      <div className={f.progress} aria-hidden="true">
        {STEP_IDS.map((id, i) => (
          <span key={id} data-on={!picker && i <= idx} />
        ))}
      </div>

      <div className={f.hDesktop}>
        <div className={f.hStart}>
          {!picker && (
            <button
              type="button"
              className={f.backBtn}
              onClick={onBack}
              aria-label={backLabel}
              title={backLabel}
            >
              <ChevronLeft size={18} />
              <span aria-hidden="true">Back</span>
            </button>
          )}
          <Link href="/" className={f.logoLink}>
            <Image src={logo} alt="Piñatagrams home" className={f.logo} sizes="90px" />
          </Link>
        </div>
        <nav className={f.stepper} aria-label="Steps">
          <ol>
            {STEP_IDS.map((id, i) => {
              const done = !reviewOnly && !picker && i < idx;
              const reachable = reviewOnly ? i === idx : i <= maxReachable;
              return (
                <li key={id}>
                  <button
                    type="button"
                    className={f.stepBtn}
                    aria-current={id === step && !picker ? "step" : undefined}
                    data-done={done}
                    disabled={!reachable}
                    onClick={() => (id !== step || picker) && onStep(id)}
                  >
                    <span className={f.stepNum} aria-hidden="true">
                      {done ? <Check size={13} /> : i + 1}
                    </span>
                    {STEPS[id].name}
                    {done && <span className={f.srOnly}> (done)</span>}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        <CartButton onClick={onCart} extra={cartExtra} />
      </div>
    </header>
  );
}
