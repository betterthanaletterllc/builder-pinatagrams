import { carrierLabel } from "./carrier-label";
import { receiptFrom, receiptReplyTo, resendApiKey } from "./config";
import type { CartRow, GiftRow } from "./types";

/**
 * The buyer's emails for a cart paid through Stripe, sent through Resend:
 * ONE receipt for the whole cart (every recipient, the full total), one
 * "it has shipped" email per piñata with its tracking link, and a note when
 * a piñata is refunded. These carts never become Shopify orders, so Shopify
 * sends nothing — if the builder doesn't, nobody does.
 *
 * Only the BUYER is ever emailed. Recipients are not: the gift is a surprise.
 */

const usd = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type ReceiptEmail = { subject: string; text: string; html: string };

/** A name on one line: nothing typed into a form can break an email's
 *  subject (or a payment page's line) across lines. */
export const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim();

export function receiptEmail(cart: CartRow, gifts: GiftRow[], confirmUrl: string): ReceiptEmail {
  const n = gifts.length;
  const subject = `Your Piñatagrams order ${cart.ref} — ${n} piñata${n === 1 ? "" : "s"} on the way`;
  const block = (g: GiftRow) => {
    const a = g.recipient;
    const where = `${a.address1}${a.address2 ? `, ${a.address2}` : ""}, ${a.city}, ${a.province} ${a.zip}`;
    const rows = [
      ...g.summary.rows,
      ...(g.discount_cents > 0 ? [{ label: g.summary.discountLabel || "Discount", cents: -g.discount_cents }] : []),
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
      `   Arrives ${g.summary.arrives} (${carrierLabel(g.carrier, g.summary)})`,
      ...(g.summary.notice ? [`   ${g.summary.notice}`] : []),
      ...rows.map((r) => `   ${r.label}: ${usd(r.cents)}`),
      `   Total for this piñata: ${usd(g.total_cents)}`,
      "",
    ]),
    `Piñatas: ${usd(cart.merch_cents)}`,
    `Delivery: ${usd(cart.shipping_cents)}`,
    ...(cart.discount_cents > 0 ? [`Discount (${cart.discount_codes}): ${usd(-cart.discount_cents)}`] : []),
    `Sales tax: ${usd(cart.tax_cents)}`,
    `Total paid: ${usd(cart.total_cents)}`,
    "",
    "Each piñata ships on its own. We'll email you its tracking link when it ships.",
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
<p style="margin:0 0 8px;font-size:14px">Arrives ${esc(g.summary.arrives)} · ${esc(carrierLabel(g.carrier, g.summary))}</p>${g.summary.notice ? `<p style="margin:0 0 8px;font-size:13px;color:#8a4b00">${esc(g.summary.notice)}</p>` : ""}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0">
${rows.map((r) => `<tr><td ${cell}>${esc(r.label)}</td><td ${cell} align="right">${usd(r.cents)}</td></tr>`).join("")}
<tr><td ${cell}><strong>Total for this piñata</strong></td><td ${cell} align="right"><strong>${usd(g.total_cents)}</strong></td></tr>
</table></div>`,
  )
  .join("\n")}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0">
<tr><td ${cell}>Piñatas</td><td ${cell} align="right">${usd(cart.merch_cents)}</td></tr>
<tr><td ${cell}>Delivery</td><td ${cell} align="right">${usd(cart.shipping_cents)}</td></tr>
${cart.discount_cents > 0 ? `<tr><td ${cell}>Discount (${esc(cart.discount_codes)})</td><td ${cell} align="right">${usd(-cart.discount_cents)}</td></tr>` : ""}
<tr><td ${cell}>Sales tax</td><td ${cell} align="right">${usd(cart.tax_cents)}</td></tr>
<tr><td ${cell}><strong>Total paid</strong></td><td ${cell} align="right"><strong>${usd(cart.total_cents)}</strong></td></tr>
</table>
<p style="font-size:14px">Each piñata ships on its own. We'll email you its tracking link when it ships.</p>
<p style="font-size:14px"><a href="${esc(confirmUrl)}" style="color:#3b4cca">See your order</a></p>
</div></body></html>`;
  return { subject, text, html };
}

export function shippedEmail(
  cart: CartRow,
  gift: GiftRow,
  opts: { kind?: "first" | "added" | "replaced" } = {},
): ReceiptEmail {
  const kind = opts.kind ?? "first";
  const a = { ...gift.recipient, name: oneLine(gift.recipient.name), city: oneLine(gift.recipient.city) };
  const carrier = gift.tracking_carrier
    ? /usps/i.test(gift.tracking_carrier)
      ? "USPS"
      : /fedex/i.test(gift.tracking_carrier)
        ? "FedEx"
        : gift.tracking_carrier
    : gift.carrier === "usps"
      ? "USPS"
      : "FedEx";
  const subject =
    kind === "replaced"
      ? `New tracking number for your piñata for ${a.name}`
      : kind === "added"
        ? `Tracking number for your piñata for ${a.name}`
        : `Your piñata for ${a.name} has shipped`;
  const line =
    kind === "replaced"
      ? `The tracking number for the piñata for ${a.name} in ${a.city}, ${a.province} has changed. Please use this one (${carrier}); the earlier one no longer works.`
      : kind === "added"
        ? `Here is the tracking number for the piñata for ${a.name} in ${a.city}, ${a.province} (${carrier}).`
        : `The piñata for ${a.name} in ${a.city}, ${a.province} is on its way with ${carrier}.`;
  const track = gift.tracking_number ? `Tracking number: ${gift.tracking_number}` : "";
  const url = gift.tracking_url && /^https:\/\//.test(gift.tracking_url) ? gift.tracking_url : "";
  return {
    subject,
    text: [line, `Expected: ${gift.summary.arrives}`, track, url ? `Track it: ${url}` : "", "", `Order reference: ${cart.ref} (${gift.ref})`]
      .filter((l, i) => l !== "" || i === 4)
      .join("\n"),
    html: `<!doctype html><html><body style="margin:0;background:#faf6ee;font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><h1 style="font-size:22px;margin:0 0 8px">${kind === "replaced" ? "New tracking number" : kind === "added" ? "Your tracking number" : "It's on its way!"}</h1><p style="font-size:15px">${esc(line)}</p><p style="font-size:14px">Expected: ${esc(gift.summary.arrives)}</p>${track ? `<p style="font-size:14px">${esc(track)}</p>` : ""}${url ? `<p style="font-size:15px"><a href="${esc(url)}" style="color:#3b4cca">Track this piñata</a></p>` : ""}<p style="font-size:13px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p></div></body></html>`,
  };
}

/** Paper moved a FedEx piñata to USPS Priority after payment (a PO box or
 *  military address FedEx can't reach): tell the buyer, once, why. */
export function carrierChangedEmail(cart: CartRow, gift: GiftRow): ReceiptEmail {
  const a = { name: oneLine(gift.recipient.name), city: oneLine(gift.recipient.city), province: gift.recipient.province };
  const notice = gift.summary.notice ?? "";
  const by = gift.summary.carrierLabel ?? "USPS";
  const subject = `Your piñata for ${a.name} will ship by ${by}`;
  const line = `The piñata for ${a.name} in ${a.city}, ${a.province} will ship by ${by} instead of FedEx.`;
  return {
    subject,
    text: [line, notice, "", `Order reference: ${cart.ref} (${gift.ref})`].join("\n"),
    html: `<!doctype html><html><body style="margin:0;background:#faf6ee;font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><h1 style="font-size:22px;margin:0 0 8px">A change to how one piñata travels</h1><p style="font-size:15px">${esc(line)}</p><p style="font-size:15px">${esc(notice)}</p><p style="font-size:13px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p></div></body></html>`,
  };
}

export function refundEmail(cart: CartRow, gift: GiftRow, cents: number): ReceiptEmail {
  const subject = `Refund for your Piñatagrams order ${cart.ref}`;
  const line = `We've refunded ${usd(cents)} for the piñata for ${oneLine(gift.recipient.name)} (${gift.summary.title}).`;
  const tail = "It goes back to the card you paid with; banks usually show it within 5–10 business days.";
  return {
    subject,
    text: `${line}\n${tail}\n\nOrder reference: ${cart.ref}`,
    html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><p>${esc(line)}</p><p>${tail}</p><p style="color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong></p></div></body></html>`,
  };
}

/** Phase 3: a change Paper asked to be paid for, charged to the saved card. */
export function chargeReceiptEmail(cart: CartRow, gift: GiftRow, cents: number, reason: string): ReceiptEmail {
  const subject = `Receipt for a change to your Piñatagrams order ${cart.ref}`;
  const line = `We've charged ${usd(cents)} to your card for the change you asked us to make to the piñata for ${oneLine(gift.recipient.name)} (${gift.summary.title}).`;
  const what = reason ? `The change: ${oneLine(reason)}` : "";
  return {
    subject,
    text: `${line}\n${what ? `${what}\n` : ""}\nOrder reference: ${cart.ref} (${gift.ref})`,
    html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><p>${esc(line)}</p>${what ? `<p>${esc(what)}</p>` : ""}<p style="color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p></div></body></html>`,
  };
}

/** Phase 3: the saved card couldn't be charged (or there is none): a link
 *  to pay for the change on Stripe's page. */
export function chargeLinkEmail(cart: CartRow, gift: GiftRow, cents: number, reason: string, url: string): ReceiptEmail {
  const subject = `Payment needed for a change to your Piñatagrams order ${cart.ref}`;
  const line = `The change you asked us to make to the piñata for ${oneLine(gift.recipient.name)} (${gift.summary.title}) costs ${usd(cents)}, and we couldn't charge your saved card for it.`;
  const what = reason ? `The change: ${oneLine(reason)}` : "";
  const ask = "Please pay on Stripe's secure page within 23 hours:";
  return {
    subject,
    text: `${line}\n${what ? `${what}\n` : ""}\n${ask}\n${url}\n\nOrder reference: ${cart.ref} (${gift.ref})`,
    html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2a44"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><p>${esc(line)}</p>${what ? `<p>${esc(what)}</p>` : ""}<p>${esc(ask)}</p><p><a href="${esc(url)}" style="color:#3b4cca;font-weight:bold">Pay ${usd(cents)}</a></p><p style="color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p></div></body></html>`,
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
      // "refused" = Resend read it and said no (the same send would be
      // refused again). A busy or broken Resend is "not accepted": the same
      // send, with the same key, is simply tried again.
      const definite = res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status);
      throw new Error(
        `Resend ${definite ? "refused" : "did not accept"} the email (HTTP ${res.status}): ${json?.message ?? "no detail"}`,
      );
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
