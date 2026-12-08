import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { multiBackendReady } from "@/lib/multi/config";
import { getDb } from "@/lib/multi/db";
import { cartStatus } from "@/lib/multi/status";
import { rateLimit } from "@/lib/rate-limit";
import { param } from "@/v2/lib/server";
import Thanks from "./thanks";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata: Metadata = {
  title: "Your order — Piñatagrams",
  robots: { index: false, follow: false },
  // The address of this page is the key to it: never hand it to another site.
  referrer: "no-referrer",
};

/**
 * Where Stripe sends the buyer after paying — one confirmation for the whole
 * cart, every recipient on it. Opened by the unguessable token in the link
 * (also in the receipt email). Loading it is itself a nudge: a payment whose
 * webhook hasn't arrived is noticed here, and missing orders are retried.
 *
 * Works whatever the switch says, so a paid cart stays visible.
 */
export default async function ThanksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!multiBackendReady()) notFound();
  const token = param(await searchParams, "c") ?? "";
  // Asking Stripe and Paper on the visitor's behalf is rationed (the same
  // ration the page's own polling gets): reloading in a loop reads our own
  // tables only.
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  const nudge = rateLimit(`multi-nudge:${ip}`, 6, 60_000);
  const cart = await cartStatus(await getDb(), token, { nudge });
  if (!cart) notFound();
  return <Thanks token={token} initial={cart} />;
}
