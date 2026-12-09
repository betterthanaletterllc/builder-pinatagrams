/** How a piñata travels, in words. No imports: the browser loads this too. */
export function carrierLabel(carrier: string, summary?: { carrierLabel?: string } | null): string {
  if (summary?.carrierLabel) return summary.carrierLabel;
  return carrier === "usps" ? "USPS First Class" : "FedEx";
}

export const PRIORITY_LABEL = "USPS Priority Mail";

/** A piñata's arrival in words: an exact "Arrives …" for what was bought,
 *  "Aiming for … (not guaranteed)" for one that ships by USPS instead of
 *  FedEx (Priority has no guaranteed day). */
export function arrivalPhrase(arrives: string, switched: boolean): string {
  return switched ? `Aiming for ${arrives} (not guaranteed)` : `Arrives ${arrives}`;
}

/** Paper's `service` on a carrier change ("USPS Priority Mail", "USPS First
 *  Class Mail"…), as the buyer reads it. Missing or odd: plain "USPS"
 *  (never a Priority it didn't say). */
export function serviceLabel(service: string | undefined | null): string {
  const s = (service ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return /^USPS\b/i.test(s) ? s : "USPS";
}

/** What the buyer is told when Paper moves a FedEx piñata to USPS: why
 *  (a PO box, a military address, or Paper's own sentence) and by what. */
export function switchNotice(why: "po_box" | "military" | "other", reasonText: string, label: string): string {
  if (label === PRIORITY_LABEL) return priorityNotice(why, reasonText);
  const said = reasonText.replace(/\s+/g, " ").trim().slice(0, 200);
  const first =
    why === "other"
      ? said
        ? `${/[.!?]$/.test(said) ? said : `${said}.`} So this piñata will ship by ${label} instead of FedEx.`
        : `This piñata will ship by ${label} instead of FedEx.`
      : `FedEx can't deliver to ${why === "po_box" ? "PO boxes" : "military addresses"}, so this piñata will ship by ${label}.`;
  return `${first} ${label} isn't a guaranteed delivery date.`;
}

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
