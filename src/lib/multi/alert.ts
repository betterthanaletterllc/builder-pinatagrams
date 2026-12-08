import { alertEmail } from "./config";
import { mail } from "./receipt";

/**
 * A short email to the person named in MULTI_ALERT_EMAIL (if anyone is):
 * "a paid group order needs you". References and links only — never a
 * recipient's name, address or message, and never another system's raw
 * error text (it could repeat one). Best effort: it never throws and never
 * holds an order up. `key` keeps the same news from being sent twice.
 */
export async function alertStaff(key: string, subject: string, lines: string[]): Promise<boolean> {
  const to = alertEmail();
  if (!to) return false;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const link = (l: string) => (/^https:\/\/\S+$/.test(l) ? `<a href="${esc(l)}">${esc(l)}</a>` : esc(l));
  try {
    await mail().send(
      to,
      {
        subject,
        text: `${lines.join("\n")}\n`,
        html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44">${lines
          .map((l) => `<p style="margin:0 0 8px">${link(l)}</p>`)
          .join("")}</body></html>`,
      },
      key.slice(0, 200),
    );
    return true;
  } catch (e) {
    console.error(`multi: couldn't send a staff alert: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

export const staffUrl = (host: string, cartId: string) => `https://${host}/staff/multi/${cartId}`;
