/**
 * Pages of the several-recipient cart that must stay out of analytics and
 * session replay entirely: the staff pages (customers' names, addresses and
 * money), and the buyer's confirmation page, whose address carries the
 * private token that opens it — a page view would copy that token into
 * every analytics tool. No imports: the browser loads this too.
 */
export function isPrivatePath(pathname: string): boolean {
  return (
    pathname === "/staff" ||
    pathname.startsWith("/staff/") ||
    pathname === "/send/thanks" ||
    pathname.startsWith("/send/thanks/")
  );
}
