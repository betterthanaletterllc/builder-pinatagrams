/**
 * Made-up hub + Shopify data for the checkout tests. Nothing here is a real
 * price, person or address.
 */

export const HUB = "https://hub.test";
export const SHOP = "test-shop";
/** Tests run with the clock stopped here (a Tuesday, noon in Chicago). */
export const NOW = new Date("2026-12-08T18:00:00Z");
/** Reachable by FedEx and by USPS from NOW. */
export const FEDEX_DATE = "2026-12-15";
export const USPS_DATE = "2026-12-17";

const style = (id: string, name: string, inStock = true) => ({
  id,
  name,
  imageUrl: `https://hub.test/bodies/${id}.png`,
  boxImageUrl: `https://hub.test/catalog/boxes/${id}.png`,
  logoZone: { x: 0.2, y: 0.6, w: 0.6, h: 0.3 },
  inStock,
});

export const BLOB_HOST = "https://yrfds6n4iwscziqm.public.blob.vercel-storage.com";
export const SHA_A = "a".repeat(64);
export const SHA_B = "b".repeat(64);

export type VariantName = "default" | "version-b" | "all-in";

const VARIANTS: Record<VariantName, Record<string, unknown>> = {
  default: { name: "default", pricing: "flat", carriers: ["fedex"], resolvedVia: "host" },
  "version-b": {
    name: "version-b",
    pricing: "tiered",
    carriers: ["fedex", "usps"],
    resolvedVia: "host",
  },
  "all-in": {
    name: "all-in",
    pricing: "flat",
    carriers: ["fedex"],
    flatPrice: { unitCents: 4000, shipCents: 1000 },
    guaranteeCents: 700,
    resolvedVia: "host",
  },
};

export function catalog(variant: VariantName) {
  return {
    bodyStyles: [
      style("googly", "Googly"),
      style("standard", "Standard"),
      style("pink-uni", "Pink Uni"),
      style("camo", "Camo", false),
      style("chonky", "Chonky"),
    ],
    addons: [{ id: "double-candy", label: "Double Candy", priceCents: 499, sku: "DOUBLE-FILLING" }],
    fillings: [
      { id: "candy", label: "Candy", blurb: "", priceCents: 0, imageUrl: null, addons: "all" },
      { id: "dog-treats", label: "Dog Treats", blurb: "", priceCents: 150, imageUrl: null, addons: "all" },
      { id: "realsy-dates", label: "Realsy Dates", blurb: "", priceCents: 0, imageUrl: null, addons: "none" },
    ],
    pricing: {
      graphicLibraryUpchargeCents: 200,
      graphicCustomUpchargeCents: 500,
      uspsShipPerUnitCents: 650,
    },
    hubGraphics: [
      {
        design: "H0001",
        title: "Internal title, never shown",
        category: "team",
        bodyStyles: ["googly"],
        art: `${BLOB_HOST}/library/graphics/H0001.png`,
        artSha256: SHA_B,
        thumb: `${BLOB_HOST}/library/graphics/H0001-thumb.png`,
      },
    ],
    variant: VARIANTS[variant],
    asOf: "2026-12-08T17:00:00.000Z",
  };
}

export const PRICE = {
  productId: "pinata",
  qty: 1,
  unitPriceCents: 3499,
  shipPerUnitCents: 1000,
  unitDeliveredCents: 4499,
  orderTotalCents: 4499,
  moq: 1,
  meetsMoq: true,
  needsQuote: false,
  notes: [],
  asOf: "2026-12-08T17:00:00.000Z",
};

/** The Custom Built Piñatagram product's variants, by SKU. */
export const CUSTOM_VARIANTS = [
  { id: "gid://shopify/ProductVariant/1001", sku: "CUSTOM-GOOGLY" },
  { id: "gid://shopify/ProductVariant/1002", sku: "CUSTOM-STANDARD" },
  { id: "gid://shopify/ProductVariant/1003", sku: "CUSTOM-PINK UNICORN" },
];
export const ADDON_VARIANTS = [{ id: "gid://shopify/ProductVariant/2001", sku: "DOUBLE-FILLING" }];

export const ADDRESS_A = {
  name: "Sam Rivera",
  address1: "100 Example St",
  address2: "",
  city: "Austin",
  province: "TX",
  zip: "78701",
  phone: "",
};
export const ADDRESS_B = {
  name: "Grandma",
  address1: "22 Sample Ave",
  address2: "Apt 4",
  city: "Tulsa",
  province: "OK",
  zip: "74103",
  phone: "",
};

export const LIBRARY_GRAPHIC = {
  type: "shopify" as const,
  design: "HBD01",
  title: "Happy Birthday Confetti",
  thumb: "https://cdn.shopify.com/s/files/1/0000/0001/files/HBD01.png",
  art: "https://cdn.shopify.com/s/files/1/0000/0001/files/HBD01_front.png",
};
export const CLASSIC = {
  type: "shopify" as const,
  design: "STANDARD",
  title: "Classic Piñatagrams",
  thumb: "https://cdn.shopify.com/s/files/1/1116/8788/files/CLASSIC_STANDARD.png?v=1751310452",
  art: "https://cdn.shopify.com/s/files/1/1116/8788/files/STANDARD_front.png?v=1728860086",
};
// As it travels to the server: the design document and preview are
// stripped before the POST (lib/checkout-client forTheWire).
export const CUSTOM_GRAPHIC = {
  type: "custom" as const,
  design: null as unknown as import("@/lib/design-document").DesignDocument,
  preview: "",
  art: `${BLOB_HOST}/builder-art/11111111-1111-4111-8111-111111111111/front.png`,
  designUrl: `${BLOB_HOST}/builder-art/11111111-1111-4111-8111-111111111111/design.json`,
  artSha256: SHA_A,
};
export const HUB_GRAPHIC = {
  type: "hub" as const,
  design: "H0001",
  title: "whatever the client says",
  thumb: null,
  art: "https://evil.example/not-used.png",
  artSha256: "not-used",
};

export function line(over: Record<string, unknown> = {}) {
  return {
    id: "l1",
    styleId: "googly",
    styleName: "Googly",
    boxImageUrl: null,
    logoZone: null,
    graphic: LIBRARY_GRAPHIC,
    message: "Happy birthday!\nFrom: Alex",
    filling: "Candy",
    addons: [],
    deliveryDate: FEDEX_DATE,
    address: ADDRESS_A,
    qty: 1,
    ...over,
  };
}
