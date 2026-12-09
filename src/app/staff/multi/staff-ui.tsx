"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import s from "./staff.module.css";

const NAME_KEY = "pinatagrams-staff-name";

async function post(url: string, body: unknown, method = "POST"): Promise<{ ok: boolean; text: string }> {
  try {
    const r = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = (await r.json().catch(() => null)) as { message?: string; error?: string } | null;
    return { ok: r.ok, text: (r.ok ? j?.message : j?.error) ?? (r.ok ? "Done." : `Something went wrong (${r.status}).`) };
  } catch {
    return { ok: false, text: "Couldn't reach the server — check your connection." };
  }
}

/** The staff member's name, remembered on this computer. */
function useStaffName(): [string, (v: string) => void] {
  const [name, setName] = useState("");
  useEffect(() => {
    try {
      setName(localStorage.getItem(NAME_KEY) ?? "");
    } catch {}
  }, []);
  return [
    name,
    (v) => {
      setName(v);
      try {
        localStorage.setItem(NAME_KEY, v);
      } catch {}
    },
  ];
}

export function SignIn() {
  const router = useRouter();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  return (
    <form
      className={s.card}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const r = await post("/api/staff/multi/login", { key });
        setBusy(false);
        if (r.ok) router.refresh();
        else setMsg(r.text);
      }}
    >
      <label htmlFor="staff-key">Staff key</label>
      <div className={s.row}>
        <input
          id="staff-key"
          className={s.input}
          type="password"
          autoComplete="current-password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <button className={s.btn} disabled={busy || !key}>
          Sign in
        </button>
      </div>
      {msg && <p className={s.err} role="alert">{msg}</p>}
    </form>
  );
}

export function SignOut() {
  const router = useRouter();
  return (
    <button
      className={`${s.btn} ${s.btnPlain}`}
      onClick={async () => {
        await post("/api/staff/multi/login", {}, "DELETE");
        router.refresh();
      }}
    >
      Sign out
    </button>
  );
}

/** Retry, resend the receipt, clear a flag — for one cart. */
export function CartActions({ cartId, flagged, paid }: { cartId: string; flagged: boolean; paid: boolean }) {
  const router = useRouter();
  const [name, setName] = useStaffName();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (what: string) => {
    setBusy(true);
    setMsg(null);
    const r = await post("/api/staff/multi/retry", { cartId, actor: name, what, note });
    setBusy(false);
    setMsg(r);
    router.refresh();
  };
  if (!paid) return null;
  return (
    <div className={s.card}>
      <div className={s.row}>
        <label htmlFor="staff-name">Your name</label>
        <input id="staff-name" className={s.input} value={name} onChange={(e) => setName(e.target.value)} />
        <button className={s.btn} disabled={busy || !name.trim() || flagged} onClick={() => run("retry")}>
          Try again
        </button>
        <button className={`${s.btn} ${s.btnPlain}`} disabled={busy || !name.trim() || flagged} onClick={() => run("receipt")}>
          Send the receipt again
        </button>
      </div>
      {flagged && (
        <div className={s.row}>
          <input
            className={s.input}
            style={{ flex: 1 }}
            placeholder="What you checked (kept on the log)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button className={`${s.btn} ${s.btnPlain}`} disabled={busy || !name.trim() || !note.trim()} onClick={() => run("clear")}>
            I&apos;ve checked this — clear the flag
          </button>
        </div>
      )}
      <p className={s.small}>
        “Try again” finishes whatever is missing: sending the order to Paper, the tax record, the receipt. It never
        sends a piñata to Paper twice.
      </p>
      {msg && <p className={`${s.msg} ${msg.ok ? "" : s.err}`} role="status">{msg.text}</p>}
    </div>
  );
}

/** Refund one piñata. Asks before it does anything. */
export function RefundButton({
  giftId,
  label,
  amount,
  started,
}: {
  giftId: string;
  label: string;
  amount: string;
  started: boolean;
}) {
  const router = useRouter();
  const [name, setName] = useStaffName();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [approver, setApprover] = useState("");
  const [shipped, setShipped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!open) {
    return (
      <button className={`${s.btn} ${s.btnPlain}`} onClick={() => setOpen(true)}>
        {started ? "Finish the refund" : "Refund this piñata"}
      </button>
    );
  }
  return (
    <div>
      <p className={s.small}>
        Refund <strong>{amount}</strong> for {label}: cancels this piñata in Paper (if it hasn&apos;t been labelled or
        shipped), sends the money back through Stripe, and emails the buyer.
      </p>
      <div className={s.row}>
        <input className={s.input} placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
        <input
          className={s.input}
          style={{ flex: 1 }}
          placeholder="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>
      <div className={s.row}>
        <input
          className={s.input}
          placeholder="Approved by (a second person, over $500)"
          aria-label="Approved by"
          value={approver}
          onChange={(e) => setApprover(e.target.value)}
        />
      </div>
      <label className={s.small}>
        <input type="checkbox" checked={shipped} onChange={(e) => setShipped(e.target.checked)} /> Refund even if it has
        already shipped
      </label>
      <div className={s.row}>
        <button
          className={`${s.btn} ${s.btnDanger}`}
          disabled={busy || !name.trim() || (!reason.trim() && !started)}
          onClick={async () => {
            setBusy(true);
            setMsg(null);
            const r = await post("/api/staff/multi/refund", {
              giftId,
              actor: name,
              reason: reason || "continuing an earlier refund",
              evenIfShipped: shipped,
              ...(approver.trim() ? { approver } : {}),
            });
            setBusy(false);
            setMsg(r);
            router.refresh();
          }}
        >
          Refund {amount}
        </button>
        <button className={`${s.btn} ${s.btnPlain}`} disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {msg && <p className={`${s.msg} ${msg.ok ? "" : s.err}`} role="status">{msg.text}</p>}
    </div>
  );
}

/** Send one piñata's shipped email again, on purpose (it was held because
 *  nobody can be sure whether the first one went). */
export function ResendShippedButton({ cartId, giftId }: { cartId: string; giftId: string }) {
  const router = useRouter();
  const [name, setName] = useStaffName();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <div className={s.row}>
      <input className={s.input} placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
      <button
        className={`${s.btn} ${s.btnPlain}`}
        disabled={busy || !name.trim()}
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          const r = await post("/api/staff/multi/retry", { cartId, giftId, actor: name, what: "shipped" });
          setBusy(false);
          setMsg(r);
          router.refresh();
        }}
      >
        Send the shipped email again
      </button>
      {msg && <span className={`${s.msg} ${msg.ok ? "" : s.err}`} role="status">{msg.text}</span>}
    </div>
  );
}

/** The share setting's kill switch (lib/multi/single-share). */
export function SingleKill({ killed }: { killed: boolean }) {
  const router = useRouter();
  const [name, setName] = useStaffName();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const flip = async (on: boolean) => {
    setBusy(true);
    const r = await post("/api/staff/multi/single-kill", { on, actor: name });
    setBusy(false);
    setMsg(r.text);
    if (r.ok) router.refresh();
  };
  return (
    <div className={s.row}>
      <input
        className={s.input}
        placeholder="Your name"
        aria-label="Your name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      {killed ? (
        <button className={s.btn} disabled={busy || !name.trim()} onClick={() => flip(false)}>
          Let the share setting work again
        </button>
      ) : (
        <button className={`${s.btn} ${s.btnDanger}`} disabled={busy || !name.trim()} onClick={() => flip(true)}>
          Send every single piñata to Shopify now
        </button>
      )}
      {msg && <p className={s.msg} role="status">{msg}</p>}
    </div>
  );
}
