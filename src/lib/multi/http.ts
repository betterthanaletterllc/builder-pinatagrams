import { flowFromHeaders } from "../flow-version";
import { normalizeHost } from "../variant";

/** What the several-recipient routes read off a request, in one place. */
export function requestInfo(req: Request, previewVariant: unknown) {
  const reqHost = normalizeHost(req.headers.get("host"));
  const local = /^(localhost|127\.0\.0\.1)$/.test(reqHost);
  return {
    reqHost,
    // Where Stripe sends the buyer back: the storefront they are on. (Vercel
    // only routes hostnames attached to the project.)
    origin: local ? new URL(req.url).origin : `https://${reqHost}`,
    flow: flowFromHeaders(req.headers),
    // Production ignores a previewed profile completely, like checkout.
    previewVariant:
      process.env.VERCEL_ENV !== "production" && typeof previewVariant === "string"
        ? previewVariant
        : null,
  };
}
