import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askEmailBeforeCheckout, checkoutEmail } from "@/lib/ask-email";
import { emailProblem } from "@/v2/lib/address";

/**
 * Round 2, contract D: the buyer's email is asked on the builder before the
 * Shopify checkout too (one optional field on the journey's last step),
 * behind ASK_EMAIL_BEFORE_CHECKOUT. It pre-fills Shopify's checkout and
 * never stops one.
 */

afterEach(() => vi.unstubAllEnvs());

describe("the switch", () => {
  it("is off unless set to on / true / 1", () => {
    expect(askEmailBeforeCheckout()).toBe(false);
    for (const v of ["on", "true", "1", "ON"]) {
      vi.stubEnv("ASK_EMAIL_BEFORE_CHECKOUT", v);
      expect(askEmailBeforeCheckout(), v).toBe(true);
    }
    vi.stubEnv("ASK_EMAIL_BEFORE_CHECKOUT", "off");
    expect(askEmailBeforeCheckout()).toBe(false);
  });
});

describe("what goes to checkout", () => {
  it("the email when it is one; nothing when the field is off, empty or mistyped (checkout goes on)", () => {
    expect(checkoutEmail(false, "buyer@example.com", emailProblem)).toBeNull();
    expect(checkoutEmail(true, "", emailProblem)).toBeNull();
    expect(checkoutEmail(true, "buyer@", emailProblem)).toBeNull();
    expect(checkoutEmail(true, "  buyer@example.com ", emailProblem)).toBe("buyer@example.com");
    // what checkout itself would refuse is never sent: over 120 characters, two dots in a row
    expect(checkoutEmail(true, `${"a".repeat(110)}@example.com`, emailProblem)).toBeNull();
    expect(checkoutEmail(true, "jane@gmail..com", emailProblem)).toBeNull();
  });
});

describe("off, the journey is exactly as it was", () => {
  const page = readFileSync("src/v2/design/design-page-v2.tsx", "utf8");
  const flow = readFileSync("src/v2/design/design-flow-v2.tsx", "utf8");
  const step = readFileSync("src/v2/design/step-deliver.tsx", "utf8");
  it("the page's data only gains askEmail when the switch is on", () => {
    expect(page).toContain("...(askEmailBeforeCheckout() ? { askEmail: true as const } : {}),");
  });
  it("the field is only drawn, and the email only sent, when asked", () => {
    expect(flow).toContain("const email = checkoutEmail(!!data.askEmail, prefs.email, emailProblem);");
    // checkout refusing the email: tried once more without it
    expect(flow).toContain("if (!res.ok && email && /email/i.test(res.error)) res = await go(null);");
    expect(flow).toMatch(/email=\{\s*data\.askEmail\s*\?/);
    expect(step).toContain("{p.email && (");
  });
});
