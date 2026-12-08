/**
 * The ONE rule for a phone number a carrier can use — read by the cart page
 * (lib/multi/cart-client) and by checkout on the server, so the two can
 * never disagree. No imports: the browser loads this too.
 *
 * At least 10 digits BEFORE any extension (an area code), at most 32
 * characters (Paper's limit), made of digits, spaces and + ( ) . -, then an
 * optional extension (1–6 digits) written x / ext / ext. in any case.
 */
export const PHONE_MAX = 32;

export function phoneOk(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const t = v.trim();
  if (!t || t.length > PHONE_MAX) return false;
  const m = /^([\d +().-]+?)\s*(?:(?:x|ext\.?)\s*(\d{1,6}))?$/i.exec(t);
  if (!m) return false;
  return m[1].replace(/\D/g, "").length >= 10;
}
