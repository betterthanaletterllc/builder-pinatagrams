import { STEP_IDS, type StepId } from "./types";

/** The four steps: titles (the phone header's line and the desktop h1),
 *  the desktop stepper's names, CTA labels. Step 1 says where Next goes
 *  ("Next: your message") — it is how a shopper learns the box carries a
 *  message inside; the other steps say a plain "Next". The step ids are
 *  URL and analytics names and stay as they were ("card" = the message,
 *  "inside" = the treats). */
export const STEPS: Record<
  StepId,
  { index: number; title: string; name: string; next: string; nextShort: string }
> = {
  design: {
    index: 0,
    title: "Pick your design",
    name: "Design",
    next: "Next: your message",
    nextShort: "Next: message",
  },
  card: {
    index: 1,
    title: "Write your message",
    name: "Message",
    next: "Next",
    nextShort: "Next",
  },
  inside: {
    index: 2,
    title: "Pick the treats",
    name: "Treats",
    next: "Next",
    nextShort: "Next",
  },
  deliver: {
    index: 3,
    title: "When and where",
    name: "Delivery",
    next: "Continue to payment",
    // the phone bar's total must stay readable beside it
    nextShort: "Checkout",
  },
};

// v1's step slugs map onto v2's (the shared /cart page's Edit button links
// with ?step=delivery, and old bookmarks may carry the others).
const ALIASES: Record<string, StepId> = {
  design: "design",
  graphic: "design",
  card: "card",
  message: "card",
  inside: "inside",
  filling: "inside",
  addons: "inside",
  deliver: "deliver",
  delivery: "deliver",
  sendto: "deliver",
};

export function parseStep(v: string | null | undefined): StepId | null {
  return v ? (ALIASES[v.trim().toLowerCase()] ?? null) : null;
}

export function stepAt(index: number): StepId {
  return STEP_IDS[Math.max(0, Math.min(STEP_IDS.length - 1, index))];
}
