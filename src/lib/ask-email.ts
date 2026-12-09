/**
 * Round 2, contract D: ask the buyer's email on the builder before the
 * Shopify checkout too, so both checkouts capture it. One optional field on
 * the journey's last step; it pre-fills Shopify's checkout (POST
 * /api/checkout already takes an optional `email`). Never required: an
 * empty or mistyped field never stops a checkout.
 *
 * Switch: ASK_EMAIL_BEFORE_CHECKOUT=on. Off (the default), the journey's
 * data and page are exactly what they were.
 */
export const askEmailBeforeCheckout = () => /^(on|true|1)$/i.test((process.env.ASK_EMAIL_BEFORE_CHECKOUT ?? "").trim());

/** What the journey sends to checkout: the email if it is one, else nothing. */
export function checkoutEmail(asked: boolean, typed: string, problem: (e: string) => string | null): string | null {
  if (!asked) return null;
  const t = typed.trim();
  // checkout keeps 120 characters; and two dots in a row is never an address
  return t && t.length <= 120 && !t.includes("..") && !problem(t) ? t : null;
}
