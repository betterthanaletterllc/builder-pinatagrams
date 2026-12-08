/** How a piñata travels, in words. No imports: the browser loads this too. */
export function carrierLabel(carrier: string, summary?: { carrierLabel?: string } | null): string {
  if (summary?.carrierLabel) return summary.carrierLabel;
  return carrier === "usps" ? "USPS First Class" : "FedEx";
}

export const PRIORITY_LABEL = "USPS Priority Mail";

/** What the buyer is told when a FedEx piñata goes by Priority instead
 *  (the owner's wording, 2026-12-08). Shown on the cart page, in the
 *  receipt, on the confirmation page, and in the email after Paper switches one. */
export function priorityNotice(why: "po_box" | "military" | "other", reasonText = ""): string {
  // A reason Paper gave that the builder has no words for: Paper's own sentence.
  const said = reasonText.replace(/\s+/g, " ").trim().slice(0, 200);
  if (why === "other" && said) {
    return `${/[.!?]$/.test(said) ? said : `${said}.`} So this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.`;
  }
  const where = why === "po_box" ? "PO boxes" : why === "military" ? "military addresses" : "this address";
  return `FedEx can't deliver to ${where}, so this piñata will ship by USPS Priority Mail. Priority isn't a guaranteed delivery date.`;
}
