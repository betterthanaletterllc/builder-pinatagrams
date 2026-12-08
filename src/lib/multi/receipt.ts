import { receiptFrom, receiptReplyTo, resendApiKey } from "./config";
import type { CartRow, GiftRow } from "./types";

/**
 * The buyer's ONE receipt for the whole cart, sent through Resend.
 *
 * Shopify is told not to send its own confirmation for these orders (a
 * five-recipient cart would get five, each with one piñata's total). This
 * one lists every recipient and the full total. Shopify's SHIPPING emails
 * are untouched: the buyer still hears, per piñata, when it ships.
 */

const usd = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type ReceiptEmail = { subject: string; text: string; html: string };

export function receiptEmail(cart: CartRow, gifts: GiftRow[], confirmUrl: string): ReceiptEmail {
  const n = gifts.length;
  const subject = `Your Piñatagrams order ${cart.ref} — ${n} piñata${n === 1 ? "" : "s"} on the way`;
  const block = (g: GiftRow) => {
    const a = g.recipient;
    const where = `${a.address1}${a.address2 ? `, ${a.address2}` : ""}, ${a.city}, ${a.province} ${a.zip}`;
    const rows = [
      ...g.summary.rows,
      ...(g.tax_cents > 0 ? [{ label: g.summary.taxLabel || "Sales tax", cents: g.tax_cents }] : []),
    ];
    return { g, a, where, rows };
  };
  const blocks = gifts.map(block);

  const text = [
    `Thank you! We've received your payment of ${usd(cart.total_cents)}.`,
    `Order reference: ${cart.ref}`,
    "",
    ...blocks.flatMap(({ g, a, where, rows }) => [
      `${g.position}. For ${a.name}`,
      `   ${where}`,
      `   ${g.summary.title}`,
      `   Arrives ${g.summary.arrives} (${g.carrier === "usps" ? "USPS First Class" : "FedEx"})`,
      ...rows.map((r) => `   ${r.label}: ${usd(r.cents)}`),
      `   Total for this piñata: ${usd(g.total_cents)}`,
      "",
    ]),
    `Piñatas: ${usd(cart.merch_cents)}`,
    `Delivery: ${usd(cart.shipping_cents)}`,
    `Sales tax: ${usd(cart.tax_cents)}`,
    `Total paid: ${usd(cart.total_cents)}`,
    "",
    "Each piñata ships on its own. You'll get a shipping email with tracking for each one.",
    `See your order any time: ${confirmUrl}`,
  ].join("\n");

  const cell = 'style="padding:4px 0;font-size:14px;color:#1f2a44"';
  const html = `<!doctype html><html><body style="margin:0;background:#faf6ee;font-family:Arial,Helvetica,sans-serif;color:#1f2a44">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<h1 style="font-size:22px;margin:0 0 8px">Thank you!</h1>
<p style="font-size:15px;margin:0 0 4px">We've received your payment of <strong>${usd(cart.total_cents)}</strong>.</p>
<p style="font-size:14px;margin:0 0 20px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong></p>
${blocks
  .map(
    ({ g, a, where, rows }) => `<div style="background:#ffffff;border:1px solid #e6dfd0;border-radius:10px;padding:14px 16px;margin:0 0 12px">
<p style="margin:0 0 2px;font-size:16px"><strong>${g.position}. For ${esc(a.name)}</strong></p>
<p style="margin:0 0 8px;font-size:13px;color:#55607a">${esc(where)}</p>
<p style="margin:0 0 2px;font-size:14px">${esc(g.summary.title)}</p>
<p style="margin:0 0 8px;font-size:14px">Arrives ${esc(g.summary.arrives)} · ${g.carrier === "usps" ? "USPS First Class" : "FedEx"}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0">
${rows.map((r) => `<tr><td ${cell}>${esc(r.label)}</td><td ${cell} align="right">${usd(r.cents)}</td></tr>`).join("")}
<tr><td ${cell}><strong>Total for this piñata</strong></td><td ${cell} align="right"><strong>${usd(g.total_cents)}</strong></td></tr>
</table></div>`,
  )
  .join("\n")}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0">
<tr><td ${cell}>Piñatas</td><td ${cell} align="right">${usd(cart.merch_cents)}</td></tr>
<tr><td ${cell}>Delivery</td><td ${cell} align="right">${usd(cart.shipping_cents)}</td></tr>
<tr><td ${cell}>Sales tax</td><td ${cell} align="right">${usd(cart.tax_cents)}</td></tr>
<tr><td ${cell}><strong>Total paid</strong></td><td ${cell} align="right"><strong>${usd(cart.total_cents)}</strong></td></tr>
</table>
<p style="font-size:14px">Each piñata ships on its own. You'll get a shipping email with tracking for each one.</p>
<p style="font-size:14px"><a href="${esc(confirmUrl)}" style="color:#3b4cca">See your order</a></p>
</div></body></html>`;
  return { subject, text, html };
}

export function refundEmail(cart: CartRow, gift: GiftRow, cents: number): ReceiptEmail {
  const subject = `Refund for your Piñatagrams order ${cart.ref}`;
  const line = `We've refunded ${usd(cents)} for the piñata for ${gift.recipient.name} (${gift.summary.title}).`;
  const tail = "It goes back to the card you paid with; banks usually show it within 5–10 business days.";
  return {
    subject,
    text: `${line}\n${tail}\n\nOrder reference: ${cart.ref}`,
    html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><p>${esc(line)}</p><p>${tail}</p><p style="color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong></p></div></body></html>`,
  };
}

export type MailPort = {
  /** Resolves with Resend's message id; throws when it wasn't accepted. */
  send(to: string, mail: ReceiptEmail, idempotencyKey: string): Promise<string>;
};

export const realMail: MailPort = {
  async send(to, mail, idempotencyKey) {
    const key = resendApiKey();
    const from = receiptFrom();
    if (!key || !from) throw new Error("RESEND_API_KEY / MULTI_RECEIPT_FROM are not set");
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        // Resend keeps the key for 24 hours: a retry inside that window
        // can't send the same receipt twice.
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        ...(receiptReplyTo() ? { reply_to: receiptReplyTo() } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { id?: string; message?: string } | null;
    if (!res.ok || !json?.id) {
      throw new Error(`Resend refused the email (HTTP ${res.status}): ${json?.message ?? "no detail"}`);
    }
    return json.id;
  },
};

let override: MailPort | null = null;
export function setMailForTests(m: MailPort | null): void {
  override = m;
}
export function mail(): MailPort {
  return override ?? realMail;
}
