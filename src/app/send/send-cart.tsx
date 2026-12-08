"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DateCalendar from "@/app/design/date-calendar";
import { trackBeginCheckout } from "@/lib/analytics";
import { readAnalyticsIds } from "@/lib/analytics-ids";
import { type Carrier, type DeliveryConfig } from "@/lib/delivery";
import {
  EMPTY_ADDRESS,
  fillingAllowsAddon,
  loadCart,
  saveCart,
  type DeliveryAddress,
} from "@/lib/flow";
import { formatCents, type HubFilling } from "@/lib/hub";
import { CORPORATE_URL } from "@/lib/links";
import { ADDRESS_LIST_MAX, parseAddressList, type ParsedRow } from "@/lib/multi/address-list";
import {
  cartSignature,
  duplicateGift,
  EMPTY_MULTI,
  giftsFromLine,
  loadMultiCart,
  newClientKey,
  saveMultiCart,
  wireGifts,
  type MultiCart,
  type MultiGift,
} from "@/lib/multi/cart-client";
import type { CartQuote, GiftQuote } from "@/lib/multi/types";
import { previewVariantName } from "@/lib/variant";
import { AddressForm } from "@/v2/design/recipient";
import steps from "@/v2/design/steps.module.css";
import {
  ADDRESS_ORDER,
  emailProblem,
  validateAddress,
  type AddressErrors,
  type AddressField,
} from "@/v2/lib/address";
import { arrivalText, dateProblemText } from "@/v2/lib/dates";
import { designName, excerpt } from "@/v2/lib/order";
import type { V2Addon } from "@/v2/lib/types";
import BoxThumb from "@/v2/ui/box-thumb";
import { Button, ButtonLink, OptionCard } from "@/v2/ui/controls";
import { Callout } from "@/v2/ui/feedback";
import { SelectField, TextArea, TextField } from "@/v2/ui/field";
import { Pencil, Plus, Users } from "@/v2/ui/icons";
import s from "./send.module.css";

/**
 * "Send to several people" — the cart where every piñata has its own
 * recipient, delivery date, speed and message.
 *
 * The page never works out a price: after every change it sends the
 * SELECTION to /api/multi/quote and shows what comes back — each piñata's
 * price, delivery and sales tax, and the total. "Pay" sends the same
 * selection plus the total on screen; the server refuses to charge anything
 * else. Payment is on Stripe's page; the buyer comes back to /send/thanks.
 */

type Props = {
  fillings: HubFilling[];
  addons: V2Addon[];
  cfg: DeliveryConfig;
  uspsOffered: boolean;
  guaranteeCents: number | null;
  fedexCents: number | null;
  uspsCents: number;
  max: number;
  /** Returned from Stripe's page without paying. */
  cameBack: boolean;
};

const MESSAGE_LIMIT = 300;

function addressLine(a: DeliveryAddress): string {
  return `${a.address1}${a.address2 ? `, ${a.address2}` : ""}, ${a.city}, ${a.province} ${a.zip}`;
}

/** What still has to be filled in before a gift can be priced. */
function todo(g: MultiGift): string | null {
  if (!g.address.name.trim() || !g.address.address1.trim()) return "Add who it's for.";
  if (!g.deliveryDate) return "Pick a delivery date.";
  if (!g.message.trim()) return "Write its message.";
  return null;
}

export default function SendCart(p: Props) {
  const [cart, setCart] = useState<MultiCart>(EMPTY_MULTI);
  const [ready, setReady] = useState(false);
  const [single, setSingle] = useState(0);
  const [editing, setEditing] = useState<MultiGift | null>(null);
  const [touched, setTouched] = useState<Partial<Record<AddressField, boolean>>>({});
  const [tried, setTried] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [quote, setQuote] = useState<CartQuote | null>(null);
  const [quoteNote, setQuoteNote] = useState<string | null>(null);
  const [pricing, setPricing] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [emailTouched, setEmailTouched] = useState(false);
  const [saveProblem, setSaveProblem] = useState(false);
  const [codeInput, setCodeInput] = useState("");
  const inFlight = useRef(false);

  useEffect(() => {
    const c = loadMultiCart();
    setCart(c);
    setSingle(loadCart().reduce((n, l) => n + l.qty, 0));
    setReady(true);
    // A payment page was opened from this browser: if it was PAID (the tab
    // was closed before the thank-you page), never offer to pay again.
    if (c.lastToken) {
      fetch(`/api/multi/status?c=${encodeURIComponent(c.lastToken)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { cart?: { status?: string } } | null) => {
          if (j?.cart?.status === "paid") window.location.replace(`/send/thanks?c=${c.lastToken}`);
        })
        .catch(() => {});
    }
  }, []);

  const commit = useCallback((next: MultiCart) => {
    setCart(next);
    setSaveProblem(!saveMultiCart(next));
  }, []);
  const setGifts = (gifts: MultiGift[]) => commit({ ...cart, gifts });

  /* --- prices: always the server's ---------------------------------------- */

  const wire = useMemo(() => wireGifts(cart.gifts), [cart.gifts]);
  // A code's limits can depend on who is buying: the email rides along once
  // it looks like one (not on every keystroke).
  const quoteEmail = emailProblem(cart.email) ? "" : cart.email.trim().toLowerCase();
  const wireKey = useMemo(
    () => JSON.stringify([wire, cart.codes, cart.codes.length ? quoteEmail : ""]),
    [wire, cart.codes, quoteEmail],
  );
  useEffect(() => {
    if (!ready) return;
    if (wire.length === 0) {
      setQuote(null);
      setQuoteNote(null);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setPricing(true);
      try {
        const preview = previewVariantName();
        const r = await fetch("/api/multi/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            gifts: wire,
            ...(cart.codes.length ? { discountCodes: cart.codes, email: quoteEmail } : {}),
            ...(preview ? { previewVariant: preview } : {}),
          }),
          signal: ctrl.signal,
        });
        const j = (await r.json().catch(() => null)) as {
          quote?: CartQuote;
          error?: string;
          taxError?: string;
        } | null;
        if (r.ok && j?.quote) {
          setQuote(j.quote);
          setQuoteNote(j.taxError ?? null);
        } else {
          setQuote(null);
          setQuoteNote(j?.error ?? "We couldn't price your order just now — try again in a moment.");
        }
      } catch {
        if (!ctrl.signal.aborted) {
          setQuote(null);
          setQuoteNote("We couldn't price your order just now — check your connection.");
        }
      } finally {
        if (!ctrl.signal.aborted) setPricing(false);
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
    // wireKey stands for `wire`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wireKey, ready]);

  const quoteFor = (id: string): GiftQuote | undefined => quote?.gifts.find((g) => g.id === id);

  /* --- editing one gift ------------------------------------------------------ */

  const openEdit = (g: MultiGift) => {
    setEditing({ ...g });
    setTouched({});
    setTried(false);
    setConfirmRemove(null);
    requestAnimationFrame(() =>
      document.getElementById(`gift-${g.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }),
    );
  };
  const editErrors: AddressErrors = editing
    ? validateAddress(editing.address, editing.carrier, p.uspsOffered)
    : {};
  const editDateProblem = editing ? dateProblemText(editing.deliveryDate, p.cfg, editing.carrier) : null;
  const editMessageProblem = editing && !editing.message.trim() ? "Write a message for the card." : null;
  const shownErrors: AddressErrors = Object.fromEntries(
    Object.entries(editErrors).filter(([k]) => tried || touched[k as AddressField]),
  );
  const saveEdit = () => {
    if (!editing) return;
    setTried(true);
    const first = ADDRESS_ORDER.find((k) => editErrors[k]);
    if (first || editDateProblem || editMessageProblem) {
      const id = first ? `pg-addr-${first === "address1" ? "street" : first}` : editDateProblem ? "send-date" : "send-message";
      const el = document.getElementById(id);
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : el?.querySelector("input"))?.focus();
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    setGifts(cart.gifts.map((g) => (g.id === editing.id ? editing : g)));
    setEditing(null);
  };
  const patch = (x: Partial<MultiGift>) => setEditing((e) => (e ? { ...e, ...x } : e));
  const setCarrier = (c: Carrier) =>
    // the guarantee is FedEx only; a date picked for one carrier may not
    // work for the other — the calendar and the error under it say so
    patch({ carrier: c, ...(c === "usps" ? { guaranteed: false } : {}) });

  /* --- adding ----------------------------------------------------------------- */

  const room = p.max - cart.gifts.length;
  const duplicate = (g: MultiGift) => {
    if (room <= 0) return;
    const d = duplicateGift(g);
    commit({ ...cart, gifts: [...cart.gifts, d] });
    openEdit(d);
  };
  const bringSingle = () => {
    const lines = loadCart();
    const add = lines.flatMap(giftsFromLine).slice(0, Math.max(0, room));
    if (!add.length) return;
    commit({ ...cart, gifts: [...cart.gifts, ...add] });
    saveCart([]);
    setSingle(0);
  };

  /* --- pay --------------------------------------------------------------------- */

  const emailBad = !cart.email.trim()
    ? "Enter your email — your receipt and shipping updates go there."
    : emailProblem(cart.email);
  const canPay = !!quote?.ready && quote.totalCents !== null && !editing;

  const pay = async () => {
    if (inFlight.current || !quote || quote.totalCents === null) return;
    setEmailTouched(true);
    if (emailBad) {
      document.getElementById("send-email")?.focus();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setPayError(null);
    const attempt = async (again: boolean): Promise<void> => {
      const current = loadMultiCart();
      const sig = cartSignature(current.gifts, current.email, current.codes);
      // The same cart re-sends the same key (one payment page, however many
      // taps); a changed cart gets a new key and closes the old page.
      let key = current.clientKey;
      let replaces: string | null = null;
      if (!key || current.keyFor !== sig || again) {
        key = newClientKey();
        replaces = current.lastToken;
        saveMultiCart({ ...current, clientKey: key, keyFor: sig });
      }
      const preview = previewVariantName();
      const analytics = readAnalyticsIds();
      let res: Response;
      try {
        res = await fetch("/api/multi/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            gifts: wireGifts(current.gifts),
            email: current.email.trim(),
            clientKey: key,
            expectedTotalCents: quote.totalCents,
            ...(current.codes.length ? { discountCodes: current.codes } : {}),
            ...(replaces ? { replacesToken: replaces } : {}),
            ...(Object.keys(analytics).length ? { analytics } : {}),
            ...(preview ? { previewVariant: preview } : {}),
          }),
        });
      } catch {
        setPayError("We couldn't reach checkout — check your connection and try again. You haven't been charged.");
        return;
      }
      const j = (await res.json().catch(() => null)) as {
        url?: string;
        token?: string;
        code?: string;
        error?: string;
        quote?: CartQuote;
      } | null;
      if (res.ok && j?.url && j.token && /^https:\/\//.test(j.url)) {
        const now = loadMultiCart();
        saveMultiCart({ ...now, lastToken: j.token, lastIds: current.gifts.map((g) => g.id) });
        trackBeginCheckout(quote.totalCents);
        window.location.assign(j.url);
        return new Promise(() => {}); // the page is leaving: stay busy
      }
      if (j?.code === "already_paid" && j.token) {
        window.location.assign(`/send/thanks?c=${j.token}`);
        return new Promise(() => {});
      }
      if ((j?.code === "cart_changed" || j?.code === "expired") && !again) return attempt(true);
      if (j?.quote) setQuote(j.quote);
      setPayError(j?.error ?? "We couldn't start your payment just now — nothing was charged. Please try again.");
    };
    await attempt(false);
    inFlight.current = false;
    setBusy(false);
  };

  /* --- render ------------------------------------------------------------------- */

  if (!ready) return <main className={s.wrap} aria-busy="true" />;

  const count = cart.gifts.length;
  return (
    <main className={s.wrap}>
      <h1>Send to several people</h1>
      <p className={s.lead}>
        Each piñata goes to its own person, on its own day, with its own message. You pay once.
      </p>

      {p.cameBack && count > 0 && (
        <Callout tone="info">
          <p>You haven&apos;t been charged. Your piñatas are still here — change anything, then pay when you&apos;re ready.</p>
        </Callout>
      )}
      {saveProblem && (
        <Callout tone="warning" role="alert">
          <p>
            Your browser couldn&apos;t save that change — it will be lost if you leave this page. Designs with big
            photos take the most room.
          </p>
        </Callout>
      )}

      {count === 0 ? (
        <div className={s.stack}>
          <Callout tone="info">
            <p>
              Nothing here yet. Design a piñata, and on the last step choose{" "}
              <strong>“Sending to several people?”</strong> — it lands here, ready for its recipient.
            </p>
          </Callout>
          {single > 0 && (
            <p>
              <Button variant="secondary" onClick={bringSingle}>
                <Users size={18} /> Bring in the {single} piñata{single === 1 ? "" : "s"} from my order
              </Button>
            </p>
          )}
          <p>
            <ButtonLink href="/design">Design a piñata</ButtonLink>
          </p>
        </div>
      ) : (
        <>
          <h2 className={s.h2}>
            Your piñatas ({count} of up to {p.max})
          </h2>
          {cart.gifts.map((g, i) => {
            const q = quoteFor(g.id);
            const open = editing?.id === g.id;
            const need = todo(g);
            const problems = need ? [need] : (q?.problems.map((x) => x.message) ?? []);
            const priced = q && q.problems.length === 0 && !need;
            return (
              <section
                key={g.id}
                id={`gift-${g.id}`}
                className={s.gift}
                data-problem={problems.length > 0 || undefined}
                aria-label={`Piñata ${i + 1}`}
              >
                <div className={s.giftHead}>
                  <BoxThumb boxImageUrl={g.boxImageUrl} logoZone={g.logoZone} graphic={g.graphic} size={64} />
                  <div>
                    <p className={s.giftTitle}>
                      {i + 1}. {designName(g.graphic)} · {g.styleName}
                    </p>
                    {/* recipient, address, message: kept out of session replay */}
                    <div className="ph-sensitive" data-ph-mask>
                      {g.address.name ? (
                        <p className={s.giftMeta}>
                          <strong>For {g.address.name}</strong>
                          {g.address.address1 && (
                            <>
                              <br />
                              <span className={s.muted}>{addressLine(g.address)}</span>
                            </>
                          )}
                        </p>
                      ) : (
                        <p className={s.giftMeta}>
                          <strong>Who is this one for?</strong>
                        </p>
                      )}
                      <p className={`${s.giftMeta} ${s.muted}`}>
                        {g.deliveryDate
                          ? `Arrives ${arrivalText(g.deliveryDate, g.carrier, p.cfg)} · ${g.carrier === "usps" ? "USPS First Class" : "FedEx"}`
                          : "No delivery date yet"}
                        {g.message ? ` · ${excerpt(g.message, 40)}` : ""}
                      </p>
                    </div>
                  </div>
                </div>

                {!open && problems.map((m) => (
                  <p key={m} className={s.problem} role="status">
                    {m}
                  </p>
                ))}

                {!open && priced && (
                  <dl className={s.rows}>
                    {q.rows.map((r) => (
                      <div key={r.label} className={s.kv}>
                        <dt>{r.label}</dt>
                        <dd>{r.cents === 0 ? "Free" : formatCents(r.cents)}</dd>
                      </div>
                    ))}
                    {q.discountCents > 0 && (
                      <div className={s.kv}>
                        <dt>Discount</dt>
                        <dd>−{formatCents(q.discountCents)}</dd>
                      </div>
                    )}
                    <div className={s.kv}>
                      <dt>{q.taxCents === null ? "Sales tax" : q.taxCents > 0 ? q.taxLabel || "Sales tax" : "Sales tax"}</dt>
                      <dd>{q.taxCents === null ? "—" : q.taxCents > 0 ? formatCents(q.taxCents) : "None"}</dd>
                    </div>
                    <div className={`${s.kv} ${s.kvTotal}`}>
                      <dt>This piñata</dt>
                      <dd>{q.totalCents === null ? "—" : formatCents(q.totalCents)}</dd>
                    </div>
                  </dl>
                )}

                {!open &&
                  (confirmRemove === g.id ? (
                    <div className={s.actions} role="group" aria-label="Remove this piñata?">
                      <span>Remove this piñata?</span>
                      <button
                        type="button"
                        className={steps.linkBtn}
                        onClick={() => {
                          setConfirmRemove(null);
                          setGifts(cart.gifts.filter((x) => x.id !== g.id));
                        }}
                      >
                        Remove
                      </button>
                      <button type="button" className={steps.linkBtn} onClick={() => setConfirmRemove(null)}>
                        Keep it
                      </button>
                    </div>
                  ) : (
                    <div className={s.actions}>
                      <button type="button" className={steps.linkBtn} onClick={() => openEdit(g)} disabled={!!editing}>
                        <Pencil size={16} /> {need ? "Add details" : "Change"}
                      </button>
                      {room > 0 && (
                        <button type="button" className={steps.linkBtn} onClick={() => duplicate(g)} disabled={!!editing}>
                          <Plus size={16} /> Send this one to someone else too
                        </button>
                      )}
                      <button type="button" className={steps.linkBtn} onClick={() => setConfirmRemove(g.id)} disabled={!!editing}>
                        Remove
                      </button>
                    </div>
                  ))}

                {open && editing && (
                  <div className={s.edit}>
                    <div>
                      <h3>Who&apos;s it for?</h3>
                      <AddressForm
                        address={editing.address}
                        errors={shownErrors}
                        carrier={editing.carrier}
                        onChange={(a) => patch({ address: { ...editing.address, ...a } })}
                        onBlurField={(f) => setTouched((t) => ({ ...t, [f]: true }))}
                      />
                    </div>

                    {p.uspsOffered && (
                      <div>
                        <h3>How should it travel?</h3>
                        <fieldset className={`${steps.options} ${steps.twoUp}`}>
                          <OptionCard
                            name={`carrier-${g.id}`}
                            value="fedex"
                            checked={editing.carrier === "fedex"}
                            onChange={() => setCarrier("fedex")}
                            title="FedEx"
                            description="Expected to arrive on the exact date you pick"
                            aside={p.fedexCents === null ? "—" : formatCents(p.fedexCents)}
                          />
                          <OptionCard
                            name={`carrier-${g.id}`}
                            value="usps"
                            checked={editing.carrier === "usps"}
                            onChange={() => setCarrier("usps")}
                            title="USPS First Class"
                            description="Arrives within 2–3 business days of your selected date"
                            aside={formatCents(p.uspsCents)}
                          />
                        </fieldset>
                      </div>
                    )}

                    <div>
                      <h3>When should it arrive?</h3>
                      <div id="send-date" className={steps.calendar} tabIndex={-1}>
                        <DateCalendar
                          key={`${g.id}-${editing.carrier}`}
                          value={editing.deliveryDate}
                          onChange={(ymd) => patch({ deliveryDate: ymd })}
                          cfg={p.cfg}
                          carrier={editing.carrier}
                          showNearby={!editing.guaranteed}
                        />
                      </div>
                      {editing.deliveryDate && !editDateProblem && (
                        <p className={s.giftMeta}>Arrives {arrivalText(editing.deliveryDate, editing.carrier, p.cfg)}</p>
                      )}
                      {(tried || editing.deliveryDate) && editDateProblem && (
                        <p className={s.problem} role="status">
                          {editDateProblem}
                        </p>
                      )}
                      {p.guaranteeCents && editing.carrier === "fedex" ? (
                        <label className={s.check}>
                          <input
                            type="checkbox"
                            checked={editing.guaranteed}
                            onChange={(e) => patch({ guaranteed: e.target.checked })}
                          />
                          Guaranteed delivery date (+{formatCents(p.guaranteeCents)})
                        </label>
                      ) : null}
                    </div>

                    <div className="ph-sensitive" data-ph-mask>
                      <h3>Its message</h3>
                      <TextArea
                        id="send-message"
                        label="Message on the card"
                        hideLabel
                        rows={5}
                        maxLength={MESSAGE_LIMIT}
                        value={editing.message}
                        error={tried && editMessageProblem ? editMessageProblem : undefined}
                        hint={`${editing.message.length} of ${MESSAGE_LIMIT} characters · up to 9 lines print`}
                        onChange={(e) => patch({ message: e.target.value })}
                      />
                    </div>

                    <div>
                      <h3>What&apos;s inside</h3>
                      <SelectField
                        label="Filling"
                        value={editing.filling}
                        onChange={(e) => {
                          const rec = p.fillings.find((f) => f.label === e.target.value);
                          patch({
                            filling: e.target.value,
                            addons: editing.addons.filter((id) => fillingAllowsAddon(rec, id)),
                          });
                        }}
                      >
                        {!p.fillings.some((f) => f.label === editing.filling) && (
                          <option value={editing.filling}>{editing.filling || "Choose…"}</option>
                        )}
                        {p.fillings.map((f) => (
                          <option key={f.id} value={f.label}>
                            {f.label}
                            {f.priceCents > 0 ? ` (+${formatCents(f.priceCents)})` : ""}
                          </option>
                        ))}
                      </SelectField>
                      <div className={s.checks}>
                        {p.addons
                          .filter((a) => fillingAllowsAddon(p.fillings.find((f) => f.label === editing.filling), a.id))
                          .map((a) => (
                            <label key={a.id} className={s.check}>
                              <input
                                type="checkbox"
                                checked={editing.addons.includes(a.id)}
                                onChange={(e) =>
                                  patch({
                                    addons: e.target.checked
                                      ? [...editing.addons, a.id]
                                      : editing.addons.filter((x) => x !== a.id),
                                  })
                                }
                              />
                              {a.label} (+{formatCents(a.priceCents)})
                            </label>
                          ))}
                      </div>
                      <p className={s.note}>
                        To change the design or the body, remove this piñata and design a new one.
                      </p>
                    </div>

                    <div className={s.rowBtns}>
                      <Button onClick={saveEdit}>Save this piñata</Button>
                      <Button variant="secondary" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </section>
            );
          })}

          <div className={s.actions}>
            <a className={steps.linkBtn} href="/design">
              <Plus size={18} /> Design another piñata
            </a>
            {room > 0 && (
              <button type="button" className={steps.linkBtn} onClick={() => setPasteOpen((v) => !v)} disabled={!!editing}>
                <Users size={18} /> Paste or upload a list of addresses
              </button>
            )}
            {single > 0 && room > 0 && (
              <button type="button" className={steps.linkBtn} onClick={bringSingle}>
                Bring in the {single} piñata{single === 1 ? "" : "s"} from my other order
              </button>
            )}
          </div>

          {pasteOpen && !editing && (
            <PasteList
              gifts={cart.gifts}
              room={room}
              uspsOffered={p.uspsOffered}
              onAdd={(next) => {
                setGifts(next);
                setPasteOpen(false);
              }}
              onClose={() => setPasteOpen(false)}
            />
          )}

          <h2 className={s.h2}>Your total</h2>
          <div className={s.totals} aria-live="polite" aria-busy={pricing}>
            <dl style={{ margin: 0 }}>
              <div className={s.kv}>
                <dt>Piñatas ({count})</dt>
                <dd>{quote ? formatCents(quote.merchCents) : "—"}</dd>
              </div>
              <div className={s.kv}>
                <dt>Delivery</dt>
                <dd>{quote ? formatCents(quote.shippingCents) : "—"}</dd>
              </div>
              {quote && quote.discountCents > 0 && (
                <div className={s.kv}>
                  <dt>Discount</dt>
                  <dd>−{formatCents(quote.discountCents)}</dd>
                </div>
              )}
              <div className={s.kv}>
                <dt>Sales tax</dt>
                <dd>{quote && quote.taxCents !== null ? formatCents(quote.taxCents) : "—"}</dd>
              </div>
              <div className={`${s.kv} ${s.grand}`}>
                <dt>Total</dt>
                <dd>{quote && quote.totalCents !== null ? formatCents(quote.totalCents) : "—"}</dd>
              </div>
            </dl>
            <p className={s.note}>
              {quote?.ready
                ? "Sales tax is worked out for each delivery address, and only where we collect it."
                : quoteNote ??
                  (pricing
                    ? "Working out your total…"
                    : "The total and sales tax appear once every piñata has its recipient, date and message.")}
            </p>
          </div>

          <form
            className={s.codeBox}
            onSubmit={(e) => {
              e.preventDefault();
              const code = codeInput.trim().toUpperCase().slice(0, 64);
              if (!code || cart.codes.includes(code)) return setCodeInput("");
              // newest first, two at most (one for the piñatas, one for delivery)
              commit({ ...cart, codes: [code, ...cart.codes].slice(0, 2) });
              setCodeInput("");
            }}
          >
            <TextField
              id="send-code"
              label="Discount code"
              optional
              autoComplete="off"
              autoCapitalize="characters"
              maxLength={64}
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value)}
            />
            <Button type="submit" variant="secondary" disabled={!codeInput.trim()}>
              Apply
            </Button>
          </form>
          {cart.codes.map((code) => {
            const line = quote?.codes.find((c) => c.code === code);
            return (
              <p key={code} className={s.codeLine} role="status">
                <span>
                  <strong>{code}</strong>
                  {line
                    ? line.cents > 0
                      ? ` — ${formatCents(line.cents)} off`
                      : ` — ${line.note}`
                    : quote?.ready === false && cart.gifts.length > 0
                      ? " — applied once every piñata is complete"
                      : ""}
                </span>
                <button
                  type="button"
                  className={steps.linkBtn}
                  onClick={() => commit({ ...cart, codes: cart.codes.filter((c) => c !== code) })}
                >
                  Remove<span className={steps.srOnly}> code {code}</span>
                </button>
              </p>
            );
          })}

          <div className={s.pay}>
            <TextField
              id="send-email"
              label="Your email"
              type="email"
              inputMode="email"
              autoComplete="email"
              hint="For your receipt and a shipping email for each piñata."
              value={cart.email}
              error={emailTouched && emailBad ? emailBad : undefined}
              onBlur={() => setEmailTouched(true)}
              onChange={(e) => commit({ ...cart, email: e.target.value })}
            />
            {payError && (
              <Callout tone="error" role="alert">
                <p>{payError}</p>
              </Callout>
            )}
            <Button size="lg" block busy={busy} disabled={!canPay || busy} onClick={pay}>
              {quote?.ready && quote.totalCents !== null ? `Pay ${formatCents(quote.totalCents)}` : "Pay"}
            </Button>
            <p className={s.note}>
              You pay on Stripe&apos;s secure page, by card. Gift cards and Shop Pay can&apos;t be used on an order for
              several people — to use one, send to one person at a time. Sending 15 or more?{" "}
              <a href={CORPORATE_URL}>See corporate orders.</a>
            </p>
          </div>
        </>
      )}
    </main>
  );
}

/** Paste or upload addresses; each becomes a copy of the chosen piñata. */
function PasteList({
  gifts,
  room,
  uspsOffered,
  onAdd,
  onClose,
}: {
  gifts: MultiGift[];
  room: number;
  uspsOffered: boolean;
  onAdd: (next: MultiGift[]) => void;
  onClose: () => void;
}) {
  const [templateId, setTemplateId] = useState(gifts[0]?.id ?? "");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<ParsedRow[] | null>(null);
  const [tooMany, setTooMany] = useState(false);
  const template = gifts.find((g) => g.id === templateId) ?? gifts[0];
  const emptyTemplate = template && !template.address.name.trim() && !template.address.address1.trim();
  const capacity = room + (emptyTemplate ? 1 : 0);

  const read = (t: string) => {
    const r = parseAddressList(t);
    setRows(r.rows);
    setTooMany(r.tooMany);
  };
  const good = (rows ?? []).filter((r) => !r.problem);
  const taking = good.slice(0, capacity);

  const add = () => {
    if (!template || !taking.length) return;
    let next = [...gifts];
    let list = taking;
    // A piñata still waiting for its recipient takes the first address.
    if (emptyTemplate) {
      next = next.map((g) => (g.id === template.id ? { ...g, address: { ...EMPTY_ADDRESS, ...list[0].address } } : g));
      list = list.slice(1);
    }
    onAdd([...next, ...list.map((r) => duplicateGift(template, r.address))]);
  };

  return (
    <section className={s.gift} aria-label="Paste a list of addresses">
      <div className={s.stack}>
        <SelectField
          label="Which piñata should each person get?"
          value={template?.id ?? ""}
          onChange={(e) => setTemplateId(e.target.value)}
        >
          {gifts.map((g, i) => (
            <option key={g.id} value={g.id}>
              {i + 1}. {designName(g.graphic)} · {g.styleName}
              {g.address.name ? ` (like ${g.address.name}'s)` : ""}
            </option>
          ))}
        </SelectField>
        <div className="ph-sensitive" data-ph-mask>
          <TextArea
            label="Addresses — one person per line"
            className={s.textarea}
            placeholder={"Name, Street, City, State ZIP\nName, Street, Apt, City, State ZIP"}
            hint={`Or paste rows from a spreadsheet with a header row (name, address, apt, city, state, zip). Up to ${ADDRESS_LIST_MAX} at a time.`}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setRows(null);
            }}
          />
        </div>
        <div className={s.rowBtns}>
          <Button variant="secondary" onClick={() => read(text)} disabled={!text.trim()}>
            Read the list
          </Button>
          <label className={steps.linkBtn}>
            Upload a .csv file
            <input
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/plain"
              className={steps.srOnly}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f || f.size > 200_000) return;
                const t = await f.text();
                setText(t);
                read(t);
              }}
            />
          </label>
          <button type="button" className={steps.linkBtn} onClick={onClose}>
            Close
          </button>
        </div>

        {rows && (
          <div className="ph-sensitive" data-ph-mask>
            {rows.length === 0 ? (
              <p className={s.problem}>We couldn&apos;t find any addresses in that.</p>
            ) : (
              <table className={s.preview}>
                <tbody>
                  {rows.map((r) => {
                    const errs = r.problem
                      ? [r.problem]
                      : Object.values(validateAddress(r.address, template?.carrier ?? "fedex", uspsOffered));
                    return (
                      <tr key={r.line}>
                        <td>
                          <strong>{r.address.name || `Line ${r.line}`}</strong>
                          {!r.problem && (
                            <>
                              <br />
                              <span className={s.muted}>{addressLine(r.address)}</span>
                            </>
                          )}
                          {errs.map((m) => (
                            <div key={m} className={s.problem}>
                              {m}
                              {!r.problem && " (you can fix it after adding)"}
                            </div>
                          ))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {(tooMany || good.length > taking.length) && (
              <p className={s.problem}>
                Only {taking.length} more {taking.length === 1 ? "person fits" : "people fit"} in this order.
              </p>
            )}
            {taking.length > 0 && (
              <Button onClick={add}>
                Add {taking.length} {taking.length === 1 ? "person" : "people"}
              </Button>
            )}
            <p className={s.note}>
              Each gets the same piñata, delivery date, speed and message as the one chosen above — change any of them
              afterwards.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
