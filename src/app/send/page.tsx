import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { resolveDeliveryConfig } from "@/lib/delivery";
import { resolveFillings } from "@/lib/flow";
import { getCatalog, resolveBuilderPricing, type HubCatalog } from "@/lib/hub";
import { MULTI_MAX_GIFTS, multiEnabled } from "@/lib/multi/config";
import { priceForVariant, resolveVariantProfile } from "@/lib/variant";
import HubDown from "@/v2/chrome/hub-down";
import { b2cPrice, param, requestContext, toV2Addons } from "@/v2/lib/server";
import SendCart from "./send-cart";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Send to several people — Piñatagrams",
  robots: { index: false, follow: false },
};

/**
 * /send — one cart, several recipients: each piñata has its own person,
 * delivery date, speed and message, and the buyer pays once (on Stripe).
 *
 * Exists only while MULTI_ADDRESS_CHECKOUT is on and fully set up; otherwise
 * this address is a 404 like any other unknown page.
 */
export default async function SendPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!multiEnabled()) notFound();
  const sp = await searchParams;
  const { host, previewVariant } = await requestContext(param(sp, "variant"));
  let catalog: HubCatalog;
  try {
    catalog = await getCatalog({ host, previewVariant });
  } catch {
    return <HubDown />;
  }
  const variant = resolveVariantProfile(catalog.variant);
  const price = priceForVariant(await b2cPrice(), variant);
  return (
    <SendCart
      fillings={resolveFillings(catalog.fillings)}
      addons={toV2Addons(catalog.addons)}
      cfg={resolveDeliveryConfig(catalog.delivery)}
      uspsOffered={variant.carriers.includes("usps")}
      guaranteeCents={variant.guaranteeCents}
      fedexCents={price?.shipPerUnitCents ?? null}
      uspsCents={resolveBuilderPricing(catalog.pricing).uspsShipPerUnitCents}
      max={MULTI_MAX_GIFTS}
      cameBack={param(sp, "back") === "1"}
    />
  );
}
