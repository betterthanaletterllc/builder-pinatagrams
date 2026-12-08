import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { multiBackendReady } from "@/lib/multi/config";
import { STAFF_COOKIE, staffConfigured, staffSessionValid } from "@/lib/multi/staff-auth";
import { SignIn } from "./staff-ui";
import s from "./staff.module.css";

/**
 * Everything under /staff/multi sits behind this: no staff key set = closed
 * to everyone; not signed in = the sign-in box and nothing else.
 */
export async function StaffGate({ children }: { children: ReactNode }) {
  if (!staffConfigured()) {
    return (
      <main className={s.wrap}>
        <h1>Group orders</h1>
        <p className={s.sub}>
          The staff pages are closed: set <code>MULTI_STAFF_KEY</code> (12 characters or more) in the builder&apos;s
          environment, then come back.
        </p>
      </main>
    );
  }
  const signedIn = staffSessionValid((await cookies()).get(STAFF_COOKIE)?.value);
  if (!signedIn) {
    return (
      <main className={s.wrap}>
        <h1>Group orders</h1>
        <p className={s.sub}>Staff only.</p>
        <SignIn />
      </main>
    );
  }
  if (!multiBackendReady()) {
    return (
      <main className={s.wrap}>
        <h1>Group orders</h1>
        <p className={s.sub}>
          Not set up yet: the database (<code>BUILDER_DATABASE_URL</code>) and Stripe (<code>STRIPE_SECRET_KEY</code>)
          must be set before there is anything to show.
        </p>
      </main>
    );
  }
  return <>{children}</>;
}
