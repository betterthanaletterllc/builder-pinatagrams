"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DateCalendar from "@/app/design/date-calendar";
import { trackBeginCheckout } from "@/lib/analytics";
import { readAnalyticsIds, readGclid } from "@/lib/analytics-ids";
import { formatYmd, type Carrier, type DeliveryConfig } from "@/lib/delivery";
import {
  EMPTY_ADDRESS,
  fillingAllowsAddon,
  loadCart,
  sameDestination,
  saveCart,
  type DeliveryAddress,
} from "@/lib/flow";
import { formatCents, type HubFilling } from "@/lib/hub";
import { CORPORATE_URL } from "@/lib/links";
import { ADDRESS_LIST_MAX, parseAddressList, type ParsedRow } from "@/lib/multi/address-list";
import { PRIORITY_LABEL } from "@/lib/multi/carrier-label";
import { fedexCannotDeliver } from "@/lib/multi/paper-contract";
import {
  cartSignature,
  discountCodeProblem,
  duplicateGift,
  EMPTY_MULTI,
  giftsFromLine,
  lineFromGift,
  loadMultiCart,
  MULTI_KEY,
  newClientKey,
  confirmPriority,
  needsPriorityOk,
  priorityConfirmed,
  priorityNote,
  retargetMessage,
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
import PriorityDialog from "./priority-dialog";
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
/** Checkout's own words when it's asked to pay for one piñata. */
const SINGLE_TEXT =
  "An order for one person goes through our regular checkout — add another person here, or check this one out on its own.";
/** A total that hasn't come back by then gets "Try again". */
const QUOTE_TIMEOUT_MS = 25_000;

/** Asks whether the payment page last opened from this browser was paid
 *  (the token goes in a header, not the address). */
async function wasPaid(token: string): Promise<boolean> {
  try {
    const r = await fetch("/api/multi/status", {
      headers: { "x-cart-token": token },
      cache: "no-store",
    });
    const j = (r.ok ? await r.json() : null) as { cart?: { status?: string } } | null;
    return j?.cart?.status === "paid";
  } catch {
    return false;
  }
}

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

/** The carrier the address is checked against (Priority takes PO boxes). */
const checkedCarrier = (a: DeliveryAddress, carrier: Carrier, styleName: string): Carrier =>
  priorityNote({ address: a, carrier, styleName }) ? "usps" : carrier;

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
  const [codeError, setCodeError] = useState<string | null>(null);
  const [bringNote, setBringNote] = useState<string | null>(null);
  /** Which cart (its wireKey) the quote on screen was worked out for. */
  const [quoteKey, setQuoteKey] = useState<string | null>(null);
  const [quoteFailed, setQuoteFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  /** A Save that couldn't land (the piñata was removed in another tab). */
  const [goneNote, setGoneNote] = useState<string | null>(null);
  /** "Check out this piñata" couldn't move it to the one-person order. */
  const [moveError, setMoveError] = useState<string | null>(null);
  /** The line made for that move, so a second try doesn't add a second one. */
  const moveLine = useRef<{ giftId: string; lineId: string } | null>(null);
  const inFlight = useRef(false);
  /** The cart's wireKey as last shown (a checkout reply checks it). */
  const wireKeyRef = useRef("");
  /** Where focus goes once a failed Pay has finished (an element id). */
  const focusAfterPay = useRef<string | null>(null);
  /** Copies made with "Send this one to someone else too" that have no
   *  recipient name yet → the name they were copied from. When the name is
   *  first saved, the card's greeting gets it. */
  const copiedFrom = useRef(new Map<string, string>());
  // The cart as it is on screen. Storage is only for keeping it: "Pay" sends
  // THIS, so a save the browser refused can never pay for an older cart.
  const cartRef = useRef<MultiCart>(EMPTY_MULTI);
  const saveFailed = useRef(false);
  const editingRef = useRef<MultiGift | null>(null);
  // Another tab changed the cart while the editor was open: take it on close.
  const otherTab = useRef(false);

  const show = useCallback((c: MultiCart) => {
    cartRef.current = c;
    setCart(c);
  }, []);

  // A payment page was opened from this browser: if it was PAID (the tab
  // was closed before the thank-you page), never offer to pay again.
  const leaveIfPaid = useCallback((c: MultiCart) => {
    const token = c.lastToken;
    if (!token) return;
    void wasPaid(token).then((paid) => {
      if (paid) window.location.replace(`/send/thanks?c=${token}`);
    });
  }, []);

  useEffect(() => {
    const c = loadMultiCart();
    show(c);
    setSingle(loadCart().reduce((n, l) => n + l.qty, 0));
    setReady(true);
    leaveIfPaid(c);
  }, [show, leaveIfPaid]);

  const commit = useCallback((next: MultiCart) => {
    cartRef.current = next;
    setCart(next);
    saveFailed.current = !saveMultiCart(next);
    setSaveProblem(saveFailed.current);
  }, []);
  const setGifts = (gifts: MultiGift[]) => commit({ ...cartRef.current, gifts });

  // Back from Stripe's page, the browser may show this page exactly as it
  // was left — mid-payment. Wake it up with the saved cart (unless the last
  // save failed: then what's on screen is newer).
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      inFlight.current = false;
      setBusy(false);
      if (!saveFailed.current) show(loadMultiCart());
      setSingle(loadCart().reduce((n, l) => n + l.qty, 0));
      leaveIfPaid(cartRef.current);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [show, leaveIfPaid]);

  // Another tab changed the cart: show its version (after the editor closes,
  // if one is open here).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== MULTI_KEY) return;
      if (editingRef.current) otherTab.current = true;
      else show(loadMultiCart());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [show]);
  useEffect(() => {
    editingRef.current = editing;
    if (!editing && otherTab.current) {
      otherTab.current = false;
      show(loadMultiCart());
    }
  }, [editing, show]);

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
      setQuoteFailed(false);
      setPricing(false);
      setQuoteKey(wireKey);
      return;
    }
    const forKey = wireKey;
    const ctrl = new AbortController();
    // Too slow: stop asking and offer "Try again".
    let timedOut = false;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(async () => {
      setPricing(true);
      setQuoteFailed(false);
      giveUp = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, QUOTE_TIMEOUT_MS);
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
        if (timedOut) throw new Error("timed out");
        if (ctrl.signal.aborted) return;
        if (r.ok && j?.quote) {
          setQuote(j.quote);
          setQuoteNote(j.taxError ?? null);
          setQuoteFailed(!!j.taxError);
        } else {
          setQuote(null);
          setQuoteNote(j?.error ?? "We couldn't work out your total just now.");
          setQuoteFailed(r.status >= 500 || r.status === 429 || !j?.error);
        }
        setQuoteKey(forKey);
      } catch {
        if (!ctrl.signal.aborted || timedOut) {
          setQuote(null);
          setQuoteNote(
            timedOut
              ? "Working out your total is taking too long — try again."
              : "We couldn't work out your total just now — check your connection.",
          );
          setQuoteFailed(true);
          setQuoteKey(forKey);
        }
      } finally {
        clearTimeout(giveUp);
        if (!ctrl.signal.aborted || timedOut) setPricing(false);
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      clearTimeout(giveUp);
      ctrl.abort();
    };
    // wireKey stands for `wire`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wireKey, ready, retry]);
  // The total on screen is for the cart on screen, and nothing is being re-asked.
  const quoteCurrent = quoteKey === wireKey && !pricing;
  useEffect(() => {
    wireKeyRef.current = wireKey;
  }, [wireKey]);
  // After a failed Pay, once the page is usable again: focus what to fix.
  useEffect(() => {
    if (busy || !focusAfterPay.current) return;
    const id = focusAfterPay.current;
    focusAfterPay.current = null;
    document.getElementById(id)?.focus();
  }, [busy]);

  const quoteFor = (id: string): GiftQuote | undefined => quote?.gifts.find((g) => g.id === id);

  /* --- editing one gift ------------------------------------------------------ */

  const openEdit = (g: MultiGift) => {
    setEditing({ ...g });
    setGoneNote(null);
    setTouched({});
    setTried(false);
    setConfirmRemove(null);
    requestAnimationFrame(() =>
      document.getElementById(`gift-${g.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }),
    );
  };
  const editErrors: AddressErrors = editing
    ? validateAddress(editing.address, checkedCarrier(editing.address, editing.carrier, editing.styleName), p.uspsOffered, { military: true })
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
    // If another tab changed the cart meanwhile, the edit goes onto its version.
    const fromOtherTab = otherTab.current;
    const base = fromOtherTab ? loadMultiCart() : cartRef.current;
    otherTab.current = false;
    const before = base.gifts.find((g) => g.id === editing.id);
    if (!before) {
      // Removed in another tab: nothing to save it onto.
      copiedFrom.current.delete(editing.id);
      setEditing(null);
      if (fromOtherTab) show(base);
      setGoneNote("That piñata was removed in another tab, so this change wasn't saved.");
      return;
    }
    let saved = editing;
    // A copy getting its person's name for the first time: its card's
    // greeting ("Hi Sam,") gets the new name — unless the message was
    // already changed here.
    const from = copiedFrom.current.get(editing.id);
    if (from !== undefined && editing.address.name.trim()) {
      copiedFrom.current.delete(editing.id);
      if (editing.message === before.message) {
        saved = { ...editing, message: retargetMessage(editing.message, from, editing.address.name) };
      }
    }
    commit({ ...base, gifts: base.gifts.map((g) => (g.id === saved.id ? saved : g)) });
    closeEdit(saved.id);
  };
  /** Close the editor and put focus back on that piñata's "Change". */
  const closeEdit = (id: string) => {
    setEditing(null);
    requestAnimationFrame(() => document.getElementById(`change-${id}`)?.focus());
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
    copiedFrom.current.set(d.id, g.address.name);
    commit({ ...cartRef.current, gifts: [...cartRef.current.gifts, d] });
    openEdit(d);
  };
  const bringSingle = () => {
    if (inFlight.current) return;
    // Only what fits comes over; the rest stays in the one-person order.
    let space = Math.max(0, p.max - cartRef.current.gifts.length);
    const add: MultiGift[] = [];
    const stay = loadCart().flatMap((l) => {
      const take = Math.min(space, l.qty, 25); // giftsFromLine makes 25 at most
      space -= take;
      add.push(...giftsFromLine({ ...l, qty: take }).slice(0, take));
      return take >= l.qty ? [] : [{ ...l, qty: l.qty - take }];
    });
    if (!add.length) return;
    commit({ ...cartRef.current, gifts: [...cartRef.current.gifts, ...add] });
    saveCart(stay);
    const left = stay.reduce((n, l) => n + l.qty, 0);
    setSingle(left);
    setBringNote(
      left > 0
        ? `Brought in ${add.length}. The other ${left} stayed in your other order — one order for several people holds ${p.max} piñatas at most.`
        : null,
    );
  };

  /* --- one piñata: the regular checkout ----------------------------------------- */

  // An order for one person always goes through the regular checkout, never
  // Stripe: the piñata moves to the one-person order, then the buyer goes there.
  const checkOutAlone = async () => {
    if (inFlight.current) return;
    // A payment page opened earlier (with more piñatas on it) must not stay
    // payable once this piñata goes to the regular checkout.
    const earlier = cartRef.current.lastToken;
    if (earlier) {
      inFlight.current = true;
      setBusy(true);
      let res: Response | null = null;
      try {
        res = await fetch("/api/multi/release", { method: "POST", headers: { "x-cart-token": earlier } });
      } catch {
        res = null;
      }
      inFlight.current = false;
      setBusy(false);
      const j = (await res?.json().catch(() => null)) as { code?: string; token?: string; error?: string } | null;
      if (j?.code === "already_paid" && j.token) {
        window.location.assign(`/send/thanks?c=${j.token}`);
        return;
      }
      if (!res?.ok) {
        setMoveError(j?.error ?? "We couldn't close your earlier payment page just now — please try again.");
        return;
      }
      commit({ ...cartRef.current, lastToken: null });
    }
    const now = cartRef.current;
    if (now.gifts.length !== 1) return;
    const g = now.gifts[0];
    setMoveError(null);
    // Another try for the same piñata reuses its line id, so it is never added twice.
    const fresh = lineFromGift(g);
    const line = moveLine.current?.giftId === g.id ? { ...fresh, id: moveLine.current.lineId } : fresh;
    moveLine.current = { giftId: g.id, lineId: line.id };
    const before = loadCart().filter((l) => l.id !== line.id);
    // The one-person order ships to one address: never let it re-address this piñata.
    if (!sameDestination(before, [line])) {
      setMoveError(
        "Your one-person order already goes to a different address, and it can only go to one. Check that order out first, or add another person here.",
      );
      return;
    }
    let moved = false;
    try {
      moved = saveCart([...before, line]);
    } catch {
      moved = false;
    }
    if (!moved) {
      setMoveError("We couldn't move it — please try again.");
      return;
    }
    commit({ ...now, gifts: now.gifts.filter((x) => x.id !== g.id) });
    if (saveFailed.current) {
      // Still in this cart as saved: take it back out of the one-person order.
      try {
        saveCart(before);
      } catch {
        // nothing more we can do
      }
      commit(now);
      setMoveError("We couldn't move it — please try again.");
      return;
    }
    inFlight.current = true;
    setBusy(true);
    window.location.assign("/cart");
  };

  /* --- pay --------------------------------------------------------------------- */

  const emailBad = !cart.email.trim()
    ? "Enter your email — your receipt and shipping updates go there."
    : emailProblem(cart.email);
  const canPay = !!quote?.ready && quote.totalCents !== null && !editing && quoteCurrent;

  const pay = async () => {
    if (inFlight.current || !quote || quote.totalCents === null || !quoteCurrent) return;
    const total = quote.totalCents;
    const keyNow = wireKey;
    setEmailTouched(true);
    if (emailBad) {
      document.getElementById("send-email")?.focus();
      return;
    }
    // (the Priority pop-up is open while any switch is unconfirmed)
    if (cartRef.current.gifts.some(needsPriorityOk)) return;
    inFlight.current = true;
    setBusy(true);
    setPayError(null);
    const attempt = async (again: boolean): Promise<void> => {
      let current = cartRef.current;
      // One piñata never goes to Stripe (another tab may have removed one).
      if (current.gifts.length < 2) {
        focusAfterPay.current = "send-pay-error";
        setPayError(SINGLE_TEXT);
        return;
      }
      const sig = cartSignature(current.gifts, current.email, current.codes, current.marketingOptIn);
      // The same cart re-sends the same key (one payment page, however many
      // taps); a changed cart gets a new key.
      let key = current.clientKey;
      if (!key || current.keyFor !== sig || again) {
        key = newClientKey();
        current = { ...current, clientKey: key, keyFor: sig };
        commit(current);
      }
      // Always name the last payment page opened, so the server closes it
      // before opening another (it ignores it when it's this same cart).
      const replaces = current.lastToken;
      const preview = previewVariantName();
      const gclid = readGclid();
      const analytics = { ...readAnalyticsIds(), ...(gclid ? { gclid } : {}) };
      let res: Response;
      try {
        res = await fetch("/api/multi/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            gifts: wireGifts(current.gifts),
            email: current.email.trim(),
            priorityConfirmed: priorityConfirmed(current.gifts),
            marketingOptIn: current.marketingOptIn === true,
            clientKey: key,
            expectedTotalCents: total,
            ...(current.codes.length ? { discountCodes: current.codes } : {}),
            ...(replaces ? { replacesToken: replaces } : {}),
            ...(Object.keys(analytics).length ? { analytics } : {}),
            ...(preview ? { previewVariant: preview } : {}),
          }),
        });
      } catch {
        focusAfterPay.current = "send-pay-error";
        setPayError("We couldn't reach checkout — check your connection and try again. You haven't been charged.");
        return;
      }
      const j = (await res.json().catch(() => null)) as {
        url?: string;
        token?: string;
        code?: string;
        error?: string;
        quote?: CartQuote;
        giftId?: string;
      } | null;
      if (res.ok && j?.url && j.token && /^https:\/\//.test(j.url)) {
        commit({ ...cartRef.current, lastToken: j.token, lastIds: current.gifts.map((g) => g.id) });
        trackBeginCheckout(total);
        window.location.assign(j.url);
        return new Promise(() => {}); // the page is leaving: stay busy
      }
      if (j?.code === "already_paid" && j.token) {
        window.location.assign(`/send/thanks?c=${j.token}`);
        return new Promise(() => {});
      }
      if (j?.code === "single") {
        // said as the server says it, and never retried
        focusAfterPay.current = "send-pay-error";
        setPayError(j.error ?? SINGLE_TEXT);
        return;
      }
      if ((j?.code === "cart_changed" || j?.code === "expired") && !again) return attempt(true);
      // A new total only counts for the cart it was worked out for: if the
      // cart changed since "Pay" was pressed, the page asks again itself.
      if (j?.quote && wireKeyRef.current === keyNow) {
        setQuote(j.quote);
        setQuoteKey(keyNow);
      }
      if (j?.code === "priority_unconfirmed" && j.giftId) {
        // A switch the server saw unconfirmed (another tab changed the
        // address): forget any OK for it, so the pop-up asks again.
        const base = cartRef.current;
        commit({ ...base, gifts: base.gifts.map((g) => (g.id === j.giftId ? { ...g, priorityOk: undefined } : g)) });
        return;
      }
      focusAfterPay.current = "send-pay-error";
      setPayError(j?.error ?? "We couldn't start your payment just now — nothing was charged. Please try again.");
    };
    await attempt(false);
    inFlight.current = false;
    setBusy(false);
  };

  /* --- render ------------------------------------------------------------------- */

  if (!ready) return <main className={s.wrap} aria-busy="true" />;

  // The Priority pop-up: open while a piñata switched to USPS Priority
  // hasn't been confirmed for its current address — right after the address
  // is entered (or pasted), and again whenever it changes. Only "OK" or
  // "Change the address" closes it.
  const askPriority = !editing && !pasteOpen && !busy ? cart.gifts.find(needsPriorityOk) : undefined;

  const count = cart.gifts.length;
  // The totals show only once every piñata is priced: never a partial sum.
  const shown = quote?.ready ? quote : null;
  // A piñata with a real problem (marked in red), not just unfinished.
  const blocked = cart.gifts.some((g) => !todo(g) && (quoteFor(g.id)?.problems.length ?? 0) > 0);

  return (
    <main className={s.wrap}>
      {askPriority && (
        <PriorityDialog
          key={askPriority.id}
          name={askPriority.address.name}
          where={askPriority.address.address1 ? addressLine(askPriority.address) : ""}
          notice={priorityNote(askPriority) ?? ""}
          guaranteeCents={askPriority.guaranteed ? (p.guaranteeCents ?? 0) : 0}
          dateText={askPriority.deliveryDate ? formatYmd(askPriority.deliveryDate) : ""}
          onOk={() => {
            const base = cartRef.current;
            commit({ ...base, gifts: base.gifts.map((g) => (g.id === askPriority.id ? confirmPriority(g) : g)) });
          }}
          onChange={() => openEdit(askPriority)}
        />
      )}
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

      {goneNote && (
        <Callout tone="warning" role="status">
          <p>{goneNote}</p>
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
          {bringNote && (
            <p className={s.note} role="status">
              {bringNote}
            </p>
          )}
          {single > 0 && (
            <p>
              <Button variant="secondary" onClick={bringSingle} disabled={busy}>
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
            const problems = need ? [] : (q?.problems.map((x) => x.message) ?? []);
            const priced = q && q.problems.length === 0 && !need;
            // FedEx can't reach this address: it goes by Priority, aimed at a day
            const prio = g.carrier !== "usps" && !!(q?.notice || priorityNote(g));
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
                    <h3 id={`gift-title-${g.id}`} className={s.giftTitle} tabIndex={-1}>
                      {i + 1}. {designName(g.graphic)} · {g.styleName}
                    </h3>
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
                          ? prio
                            ? `Aiming for ${arrivalText(g.deliveryDate, g.carrier, p.cfg)} (not guaranteed) · ${PRIORITY_LABEL}`
                            : `Arrives ${arrivalText(g.deliveryDate, g.carrier, p.cfg)} · ${g.carrier === "usps" ? "USPS First Class" : "FedEx"}`
                          : "No delivery date yet"}
                        {g.message ? ` · ${excerpt(g.message, 40)}` : ""}
                      </p>
                    </div>
                  </div>
                </div>

                {!open && !need && q?.notice && (
                  <p className={s.notice} role="status">
                    {q.notice}
                  </p>
                )}

                {!open && need && (
                  <p className={s.todo} role="status">
                    {need}
                  </p>
                )}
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
                        disabled={busy}
                        onClick={() => {
                          if (inFlight.current) return;
                          setConfirmRemove(null);
                          setGifts(cartRef.current.gifts.filter((x) => x.id !== g.id));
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
                      <button
                        type="button"
                        id={`change-${g.id}`}
                        className={steps.linkBtn}
                        onClick={() => openEdit(g)}
                        disabled={!!editing || busy}
                      >
                        <Pencil size={16} /> {need ? "Add details" : "Change"}
                      </button>
                      {room > 0 && (
                        <button
                          type="button"
                          className={steps.linkBtn}
                          onClick={() => duplicate(g)}
                          disabled={!!editing || busy}
                        >
                          <Plus size={16} /> Send this one to someone else too
                        </button>
                      )}
                      <button
                        type="button"
                        className={steps.linkBtn}
                        onClick={() => setConfirmRemove(g.id)}
                        disabled={!!editing || busy}
                      >
                        Remove
                      </button>
                    </div>
                  ))}

                {open && editing && (
                  <div className={s.edit}>
                    <div>
                      <h4>Who&apos;s it for?</h4>
                      <AddressForm
                        address={editing.address}
                        errors={shownErrors}
                        carrier={editing.carrier}
                        onChange={(a) => patch({ address: { ...editing.address, ...a } })}
                        onBlurField={(f) => setTouched((t) => ({ ...t, [f]: true }))}
                        military
                      />
                      {(() => {
                        const note = priorityNote(editing);
                        return note ? (
                          <p className={s.notice} role="status">
                            {note}
                          </p>
                        ) : null;
                      })()}
                    </div>

                    {/* also shown when a saved USPS piñata can no longer go USPS, so it can be moved to FedEx */}
                    {(p.uspsOffered || editing.carrier === "usps") && (
                      <div>
                        <h4>How should it travel?</h4>
                        <fieldset className={`${steps.options} ${steps.twoUp}`}>
                          <legend className={steps.srOnly}>How should it travel?</legend>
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
                            disabled={!p.uspsOffered}
                            disabledReason="Not available right now — choose FedEx"
                          />
                        </fieldset>
                      </div>
                    )}

                    <div>
                      <h4>When should it arrive?</h4>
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
                      {/* (not offered when it goes by Priority: Priority has no guaranteed date) */}
                      {p.guaranteeCents && editing.carrier === "fedex" && !priorityNote(editing) ? (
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
                      <h4>Its message</h4>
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
                      <h4>What&apos;s inside</h4>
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
                      <Button variant="secondary" onClick={() => closeEdit(g.id)}>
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
              <button
                type="button"
                className={steps.linkBtn}
                onClick={() => setPasteOpen((v) => !v)}
                disabled={!!editing || busy}
              >
                <Users size={18} /> Paste or upload a list of addresses
              </button>
            )}
            {single > 0 && room > 0 && (
              <button type="button" className={steps.linkBtn} onClick={bringSingle} disabled={busy}>
                Bring in the {single} piñata{single === 1 ? "" : "s"} from my other order
              </button>
            )}
          </div>
          {bringNote && (
            <p className={s.note} role="status">
              {bringNote}
            </p>
          )}

          {pasteOpen && !editing && (
            <PasteList
              gifts={cart.gifts}
              room={room}
              max={p.max}
              uspsOffered={p.uspsOffered}
              busy={busy}
              onAdd={(next, firstId) => {
                if (inFlight.current) return;
                setGifts(next);
                setPasteOpen(false);
                // to the first person just added
                requestAnimationFrame(() => document.getElementById(`gift-title-${firstId}`)?.focus());
              }}
              onClose={() => setPasteOpen(false)}
            />
          )}

          {count >= 2 && !editing && (
            // Phones: the total and a way to the payment, always in reach
            // (sticks to the bottom until the totals scroll into view).
            <div className={s.payBar}>
              <span>
                <span className={s.muted}>Total </span>
                <strong>{shown && shown.totalCents !== null ? formatCents(shown.totalCents) : "—"}</strong>
              </span>
              <Button
                size="sm"
                onClick={() => {
                  const el = document.getElementById("send-email");
                  el?.scrollIntoView({ behavior: "smooth", block: "center" });
                  el?.focus({ preventScroll: true });
                }}
              >
                Review &amp; pay
              </Button>
            </div>
          )}

          <h2 className={s.h2}>Your total</h2>
          <div className={s.totals} aria-live="polite" aria-busy={!quoteCurrent}>
            <dl style={{ margin: 0 }}>
              <div className={s.kv}>
                <dt>Piñatas ({count})</dt>
                <dd>{shown ? formatCents(shown.merchCents) : "—"}</dd>
              </div>
              <div className={s.kv}>
                <dt>Delivery</dt>
                <dd>{shown ? formatCents(shown.shippingCents) : "—"}</dd>
              </div>
              {shown && shown.discountCents > 0 && (
                <div className={s.kv}>
                  <dt>Discount</dt>
                  <dd>−{formatCents(shown.discountCents)}</dd>
                </div>
              )}
              <div className={s.kv}>
                <dt>Sales tax</dt>
                <dd>{shown && shown.taxCents !== null ? formatCents(shown.taxCents) : "—"}</dd>
              </div>
              <div className={`${s.kv} ${s.grand}`}>
                <dt>Total</dt>
                <dd>{shown && shown.totalCents !== null ? formatCents(shown.totalCents) : "—"}</dd>
              </div>
            </dl>
            <p className={s.note}>
              {!quoteCurrent
                ? "Working out your total…"
                : quoteNote ??
                  (quote?.ready
                    ? "Sales tax is worked out for each delivery address, and only where we collect it."
                    : blocked
                      ? "Fix the piñata marked in red above to see your total."
                      : "The total and sales tax appear once every piñata has its recipient, date and message.")}
            </p>
            {quoteCurrent && quoteFailed && (
              <p className={s.rowBtns} style={{ marginTop: 10 }}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setPricing(true);
                    setRetry((n) => n + 1);
                  }}
                >
                  Try again
                </Button>
              </p>
            )}
          </div>

          <form
            className={s.codeBox}
            onSubmit={(e) => {
              e.preventDefault();
              if (inFlight.current) return;
              const code = codeInput.trim().toUpperCase();
              const now = cartRef.current;
              if (!code || now.codes.includes(code)) {
                setCodeError(null);
                return setCodeInput("");
              }
              const problem = discountCodeProblem(code);
              if (problem) return setCodeError(problem);
              // two at most (one for the piñatas, one for delivery)
              if (now.codes.length >= 2) return setCodeError("Two codes at most — remove one first.");
              commit({ ...now, codes: [code, ...now.codes] });
              setCodeInput("");
              setCodeError(null);
            }}
          >
            {/* the error under the box is read out when it appears */}
            <div aria-live="polite">
              <TextField
                id="send-code"
                label="Discount code"
                optional
                autoComplete="off"
                autoCapitalize="characters"
                maxLength={64}
                value={codeInput}
                error={codeError ?? undefined}
                onChange={(e) => {
                  setCodeInput(e.target.value);
                  setCodeError(null);
                }}
              />
            </div>
            <Button type="submit" variant="secondary" disabled={!codeInput.trim() || busy}>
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
                  disabled={busy}
                  onClick={() => {
                    if (inFlight.current) return;
                    commit({ ...cartRef.current, codes: cartRef.current.codes.filter((c) => c !== code) });
                    setCodeError(null);
                  }}
                >
                  Remove<span className={steps.srOnly}> code {code}</span>
                </button>
              </p>
            );
          })}

          <div className={s.pay}>
            {count >= 2 && (
              <>
            <TextField
              id="send-email"
              label="Your email"
              type="email"
              inputMode="email"
              autoComplete="email"
              // the hint gives way to the error, not repeated under it
              hint={emailTouched && emailBad ? undefined : "For your receipt and a shipping email for each piñata."}
              value={cart.email}
              disabled={busy}
              error={emailTouched && emailBad ? emailBad : undefined}
              onBlur={() => setEmailTouched(true)}
              onChange={(e) => commit({ ...cartRef.current, email: e.target.value })}
            />
            {/* unticked unless the buyer ticks it (round 2, contract D) */}
            <label className={s.check}>
              <input
                type="checkbox"
                checked={cart.marketingOptIn}
                disabled={busy}
                onChange={(e) => commit({ ...cartRef.current, marketingOptIn: e.target.checked })}
              />
              <span>Email me Piñatagrams news and offers. (You can unsubscribe at any time.)</span>
            </label>
              </>
            )}
            {payError && (
              <div id="send-pay-error" tabIndex={-1}>
                <Callout tone="error" role="alert">
                  <p>{payError}</p>
                </Callout>
              </div>
            )}
            {count === 1 ? (
              // One person: the regular checkout, never this payment page.
              <div className={s.single}>
                <p>
                  <strong>Sending to just one person? That goes through our regular checkout.</strong>
                </p>
                {single > 0 && (
                  <p>
                    It will join the {single} piñata{single === 1 ? "" : "s"} already in your one-person order.
                  </p>
                )}
                <p className={s.note}>
                  Sending it to more people? Add them above with &ldquo;Send this one to someone else too&rdquo; or a
                  list of addresses, and pay for them all here.
                </p>
                {moveError && (
                  <p className={s.problem} role="alert">
                    {moveError}
                  </p>
                )}
                <Button size="lg" block busy={busy} disabled={busy || !!editing} onClick={checkOutAlone}>
                  Check out this piñata
                </Button>
              </div>
            ) : (
              <Button size="lg" block busy={busy} disabled={!canPay || busy} onClick={pay}>
                {!quoteCurrent
                  ? "Working out your total…"
                  : quote?.ready && quote.totalCents !== null
                    ? `Pay ${formatCents(quote.totalCents)}`
                    : "Pay"}
              </Button>
            )}
            <p className={s.note}>
              You pay on Stripe&apos;s secure payment page. Gift cards and Shop Pay can&apos;t be used on an order for
              several people — to use one, send to one person at a time. Sending 15 or more?{" "}
              <a href={CORPORATE_URL} className={s.link}>
                See corporate orders.
              </a>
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
  max,
  uspsOffered,
  busy,
  onAdd,
  onClose,
}: {
  gifts: MultiGift[];
  room: number;
  max: number;
  uspsOffered: boolean;
  /** "Pay" is in flight: nothing may change the cart. */
  busy: boolean;
  /** The new cart, and the first piñata that got a person from the list. */
  onAdd: (next: MultiGift[], firstId: string) => void;
  onClose: () => void;
}) {
  const [templateId, setTemplateId] = useState(gifts[0]?.id ?? "");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<ParsedRow[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const template = gifts.find((g) => g.id === templateId) ?? gifts[0];
  const emptyTemplate = template && !template.address.name.trim() && !template.address.address1.trim();
  const capacity = room + (emptyTemplate ? 1 : 0);

  const read = (t: string) => {
    const r = parseAddressList(t);
    setRows(r.rows);
    setUnread(r.unread);
  };
  const good = (rows ?? []).filter((r) => !r.problem);
  const taking = good.slice(0, capacity);
  const takingLines = new Set(taking.map((r) => r.line));
  const leftOut = good.length - taking.length;

  const add = () => {
    if (busy || !template || !taking.length) return;
    let next = [...gifts];
    let list = taking;
    // A piñata still waiting for its recipient takes the first address.
    if (emptyTemplate) {
      next = next.map((g) => (g.id === template.id ? { ...g, address: { ...EMPTY_ADDRESS, ...list[0].address } } : g));
      list = list.slice(1);
    }
    const copies = list.map((r) => duplicateGift(template, r.address));
    // The rows marked "Will ship by USPS Priority" were shown before Add:
    // adding them confirms it, for all of them at once (no pop-up per row).
    const confirm = (g: MultiGift) => (priorityNote(g) ? confirmPriority(g) : g);
    onAdd([...next.map((g) => (g.id === template.id && emptyTemplate ? confirm(g) : g)), ...copies.map(confirm)], emptyTemplate ? template.id : copies[0].id);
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
              setFileNote(null);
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
                if (!f) return;
                if (f.size > 200_000) {
                  setFileNote("That file is too big to read (200 KB at most). Save just the address columns, or paste the rows instead.");
                  return;
                }
                setFileNote(null);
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
        {fileNote && (
          <p className={s.problem} role="alert">
            {fileNote}
          </p>
        )}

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
                      : Object.values(
                          validateAddress(
                            r.address,
                            checkedCarrier(r.address, template?.carrier ?? "fedex", template?.styleName ?? ""),
                            uspsOffered,
                            { military: true },
                          ),
                        );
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
                          {!r.problem && template && priorityNote({ address: r.address, carrier: template.carrier, styleName: template.styleName }) && (
                            <div className={s.noticeSmall}>
                              Will ship by USPS Priority ({fedexCannotDeliver({ ...r.address, state: r.address.province }) === "military" ? "military address" : "PO box"})
                            </div>
                          )}
                          {errs.map((m) => (
                            <div key={m} className={s.problem}>
                              {m}
                              {!r.problem && " (you can fix it after adding)"}
                            </div>
                          ))}
                          {!r.problem && !takingLines.has(r.line) && (
                            <div className={s.problem}>Won&apos;t be added — this order is full.</div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {(leftOut > 0 || unread > 0) && (
              <p className={s.problem}>
                {leftOut > 0 &&
                  `Only ${capacity} more ${capacity === 1 ? "person fits" : "people fit"} in this order (${max} piñatas at most), so ${leftOut} ${leftOut === 1 ? "person was" : "people were"} left out. `}
                {unread > 0 && `The last ${unread} line${unread === 1 ? " was" : "s were"} not read — the list is too long. `}
                Send the rest in another order.
              </p>
            )}
            {taking.length > 0 && taking.some((r) => template && priorityNote({ address: r.address, carrier: template.carrier, styleName: template.styleName })) && (
              <p className={s.noticeSmall}>
                FedEx can&apos;t deliver to the addresses marked above, so those piñatas will ship by USPS Priority Mail
                (not a guaranteed day). Adding them confirms that.
              </p>
            )}
            {taking.length > 0 && (
              <Button onClick={add} disabled={busy}>
                Add {taking.length} {taking.length === 1 ? "person" : "people"}
              </Button>
            )}
            <p className={s.note}>
              Each gets the same piñata, delivery date, speed and message as the one chosen above — change any of them
              afterwards. If a card starts with a greeting like &lsquo;Sam,&rsquo; or &lsquo;Hi Sam,&rsquo;, each copy
              starts with its own person&apos;s first name instead. Check each message before paying.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
