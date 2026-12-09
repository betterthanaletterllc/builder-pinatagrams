import { formatYmd } from "../delivery";
import { arrivalPhrase, carrierLabel } from "./carrier-label";
import { businessAddress, receiptFrom, receiptReplyTo, resendApiKey } from "./config";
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

export const BUSINESS_NAME = "Better Than A Letter LLC";

const ymd = (v: Date | string | null | undefined) =>
  !v ? "" : typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);

/**
 * Until when a mistake in an address or a message can still be fixed: a
 * few days before the earliest piñata ships (FedEx 2Day and Priority ship a
 * few days ahead, USPS First Class about a week), as "Thu, Dec 10". "" when that
 * is today or past: then "reply right away".
 */
export function fixByDate(
  gifts: (Pick<GiftRow, "delivery_date" | "carrier" | "refund_status"> & { summary?: { carrierLabel?: string } })[],
  nowMs = Date.now(),
): string {
  const days = gifts
    .filter((g) => g.refund_status === "none")
    .map((g) => {
      const d = ymd(g.delivery_date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
      // USPS First Class ships about a week ahead; FedEx and Priority (a
      // FedEx piñata sent by USPS instead) a few days
      const firstClass = g.carrier === "usps" && !g.summary?.carrierLabel;
      const t = new Date(`${d}T12:00:00Z`).getTime() - (firstClass ? 7 : 4) * 86_400_000;
      return t;
    })
    .filter((t): t is number => t !== null);
  if (!days.length) return "";
  const by = Math.min(...days);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const byYmd = new Date(by).toISOString().slice(0, 10);
  return byYmd <= today ? "" : formatYmd(byYmd);
}

const mistakeLine = (fixBy: string) =>
  fixBy
    ? `Spotted a mistake in an address or message? Reply to this email before ${fixBy} and we'll fix it.`
    : "Spotted a mistake in an address or message? Reply to this email right away and we'll do our best to fix it.";

/** The line at the foot of every email: who sent it, from where. */
function footerText(): string {
  return [BUSINESS_NAME, businessAddress()].filter(Boolean).join(" · ");
}
const footerHtml = () =>
  `<p style="font-size:12px;color:#55607a;margin:24px 0 0;border-top:1px solid #e6dfd0;padding-top:12px">${esc(footerText())}</p>`;

/** The receipt's frame: background, brand, heading. */
function frame(heading: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;background:#faf6ee;font-family:Arial,Helvetica,sans-serif;color:#1f2a44">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<p style="margin:0 0 16px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#55607a"><strong>Piñatagrams</strong></p>
<h1 style="font-size:22px;margin:0 0 8px">${esc(heading)}</h1>
${body}
${footerHtml()}
</div></body></html>`;
}

export function receiptEmail(cart: CartRow, gifts: GiftRow[], confirmUrl: string): ReceiptEmail {
  const n = gifts.length;
  // Not "on the way": nothing has shipped when the payment goes through.
  const subject = `Order confirmed: ${cart.ref} (${n} piñata${n === 1 ? "" : "s"})`;
  const fixBy = fixByDate(gifts);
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
      `   ${arrivalPhrase(g.summary.arrives, !!g.summary.carrierLabel)} (${carrierLabel(g.carrier, g.summary)})`,
      ...(g.summary.message ? [`   Card message: "${oneLine(g.summary.message)}"`] : []),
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
    mistakeLine(fixBy),
    `See your order any time: ${confirmUrl}`,
    "",
    footerText(),
  ].join("\n");

  const cell = 'style="padding:4px 0;font-size:14px;color:#1f2a44"';
  const html = frame(
    "Thank you!",
    `<p style="font-size:15px;margin:0 0 4px">We've received your payment of <strong>${usd(cart.total_cents)}</strong>.</p>
<p style="font-size:14px;margin:0 0 20px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong></p>
${blocks
  .map(
    ({ g, a, where, rows }) => `<div style="background:#ffffff;border:1px solid #e6dfd0;border-radius:10px;padding:14px 16px;margin:0 0 12px">
<p style="margin:0 0 2px;font-size:16px"><strong>${g.position}. For ${esc(a.name)}</strong></p>
<p style="margin:0 0 8px;font-size:13px;color:#55607a">${esc(where)}</p>
<p style="margin:0 0 2px;font-size:14px">${esc(g.summary.title)}</p>
<p style="margin:0 0 8px;font-size:14px">${esc(arrivalPhrase(g.summary.arrives, !!g.summary.carrierLabel))} · ${esc(carrierLabel(g.carrier, g.summary))}</p>${g.summary.notice ? `<p style="margin:0 0 8px;font-size:13px;color:#8a4b00">${esc(g.summary.notice)}</p>` : ""}${g.summary.message ? `<p style="margin:0 0 8px;font-size:14px;font-style:italic;white-space:pre-line">&ldquo;${esc(g.summary.message)}&rdquo;</p>` : ""}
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
<p style="font-size:14px"><strong>${esc(mistakeLine(fixBy))}</strong></p>
<p style="font-size:14px"><a href="${esc(confirmUrl)}" style="color:#3b4cca">See your order</a></p>`,
  );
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

export function refundEmail(cart: CartRow, gift: GiftRow, cents: number, stillShips = false): ReceiptEmail {
  const subject = `Refund for your Piñatagrams order ${cart.ref}`;
  const line = `We've refunded ${usd(cents)} for the piñata for ${oneLine(gift.recipient.name)} (${gift.summary.title}).`;
  // Say plainly what happens to the piñata itself.
  const fate = stillShips
    ? "It had already shipped, so it will still arrive. Keep it, with our apologies."
    : "This piñata has been cancelled and won't be delivered.";
  const tail = "The money goes back to the card you paid with; banks usually show it within 5–10 business days.";
  return {
    subject,
    text: `${line}\n${fate}\n${tail}\n\nOrder reference: ${cart.ref}\n\n${footerText()}`,
    html: frame(
      "Your refund",
      `<p style="font-size:15px">${esc(line)}</p><p style="font-size:15px"><strong>${esc(fate)}</strong></p><p style="font-size:14px">${esc(tail)}</p><p style="font-size:13px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong></p>`,
    ),
  };
}

/** Phase 3: a change Paper asked to be paid for, charged (to the saved
 *  card, or through the payment page). `what` is Paper's description, the
 *  words meant for the buyer. */
export function chargeReceiptEmail(cart: CartRow, gift: GiftRow, totalCents: number, taxCents: number, what: string): ReceiptEmail {
  const subject = `Receipt for a change to your Piñatagrams order ${cart.ref}`;
  const line = `We've charged ${usd(totalCents)}${taxCents > 0 ? ` (including ${usd(taxCents)} sales tax)` : ""} for the change you asked us to make to the piñata for ${oneLine(gift.recipient.name)}.`;
  const change = what ? `The change: ${oneLine(what)}` : "";
  return {
    subject,
    text: `${line}\n${change ? `${change}\n` : ""}\nOrder reference: ${cart.ref} (${gift.ref})\n\n${footerText()}`,
    html: frame(
      "Thanks — that's paid",
      `<p style="font-size:15px">${esc(line)}</p>${change ? `<p style="font-size:15px">${esc(change)}</p>` : ""}<p style="font-size:13px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p>`,
    ),
  };
}

/** Phase 3: a link to pay for the change on Stripe's page — the saved card
 *  couldn't be charged, or no card was saved. */
export function chargeLinkEmail(cart: CartRow, gift: GiftRow, totalCents: number, what: string, url: string, hadCard: boolean): ReceiptEmail {
  const subject = `Payment needed for a change to your Piñatagrams order ${cart.ref}`;
  const line = `The change you asked us to make to the piñata for ${oneLine(gift.recipient.name)} costs ${usd(totalCents)}${hadCard ? ", and we couldn't charge your saved card for it" : ""}.`;
  const change = what ? `The change: ${oneLine(what)}` : "";
  const ask = "Please pay on Stripe's secure page within 23 hours. We make the change once it's paid.";
  return {
    subject,
    text: `${line}\n${change ? `${change}\n` : ""}\n${ask}\n${url}\n\nOrder reference: ${cart.ref} (${gift.ref})\n\n${footerText()}`,
    html: frame(
      "Payment needed for your change",
      `<p style="font-size:15px">${esc(line)}</p>${change ? `<p style="font-size:15px">${esc(change)}</p>` : ""}<p style="font-size:15px">${esc(ask)}</p><p><a href="${esc(url)}" style="color:#3b4cca;font-weight:bold">Pay ${usd(totalCents)}</a></p><p style="font-size:13px;color:#55607a">Order reference: <strong>${esc(cart.ref)}</strong> (${esc(gift.ref)})</p>`,
    ),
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
