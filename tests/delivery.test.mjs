import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_DELIVERY,
  FEDEX_NEARBY_MAX,
  USPS_WINDOW_MAX,
  fedexNearbyDays,
  resolveDeliveryConfig,
  uspsSpreadLabel,
  uspsWindow,
} from "../src/lib/delivery.ts";

/* The days around a picked date, set in the hub (admin /delivery) separately
 * for before and after it: the USPS promise window, and the days shaded
 * around a FedEx date picked without the paid guarantee. */

const cfg = (over = {}) => ({ ...DEFAULT_DELIVERY, fedexHolidays: [], uspsHolidays: [], ...over });
const sides = (c) => ({
  usps: [c.uspsWindowBeforeDays, c.uspsWindowAfterDays],
  fedex: [c.fedexNearbyBeforeDays, c.fedexNearbyAfterDays],
});

/* --- what the hub sends ------------------------------------------------------ */

test("with nothing from the hub, every side is 2", () => {
  for (const raw of [undefined, {}, { fedexNearbyBeforeDays: null, uspsWindowAfterDays: null }]) {
    assert.deepEqual(sides(resolveDeliveryConfig(raw)), { usps: [2, 2], fedex: [2, 2] });
  }
});

test("before and after are read separately", () => {
  const c = resolveDeliveryConfig({
    uspsWindowBeforeDays: 1,
    uspsWindowAfterDays: 4,
    fedexNearbyBeforeDays: 0,
    fedexNearbyAfterDays: 3,
  });
  assert.deepEqual(sides(c), { usps: [1, 4], fedex: [0, 3] });
});

test("a hub that still sends only the single ± values fills both sides with them", () => {
  const c = resolveDeliveryConfig({ uspsWindowDays: 3, fedexNearbyDays: 1 });
  assert.deepEqual(sides(c), { usps: [3, 3], fedex: [1, 1] });
});

test("a saved side wins over the single value; an unsaved side still uses it", () => {
  const c = resolveDeliveryConfig({
    uspsWindowDays: 3,
    uspsWindowBeforeDays: 1,
    uspsWindowAfterDays: null,
    fedexNearbyDays: 1,
    fedexNearbyBeforeDays: null,
    fedexNearbyAfterDays: 4,
  });
  assert.deepEqual(sides(c), { usps: [1, 3], fedex: [1, 4] });
});

test("a wild value can't shade the month; a malformed one is ignored", () => {
  const big = resolveDeliveryConfig({ fedexNearbyAfterDays: 400, uspsWindowAfterDays: 400 });
  assert.equal(big.fedexNearbyAfterDays, FEDEX_NEARBY_MAX);
  assert.equal(big.uspsWindowAfterDays, USPS_WINDOW_MAX);
  const bad = resolveDeliveryConfig({
    fedexNearbyBeforeDays: -3,
    fedexNearbyAfterDays: "3",
    uspsWindowBeforeDays: 2.9,
    uspsWindowAfterDays: Number.NaN,
  });
  assert.deepEqual(sides(bad), { usps: [2, 2], fedex: [2, 2] });
});

/* --- FedEx: the shaded days --------------------------------------------------- */

test("FedEx: 2 before and 2 after, as it was (the weekend is skipped)", () => {
  // Fri Jan 15 2027
  assert.deepEqual(fedexNearbyDays("2027-01-15", cfg()).sort(), [
    "2027-01-13",
    "2027-01-14",
    "2027-01-18",
    "2027-01-19",
  ]);
});

test("FedEx: a different number each side", () => {
  const c = cfg({ fedexNearbyBeforeDays: 1, fedexNearbyAfterDays: 3 });
  assert.deepEqual(fedexNearbyDays("2027-01-15", c).sort(), [
    "2027-01-14",
    "2027-01-18",
    "2027-01-19",
    "2027-01-20",
  ]);
});

test("FedEx: 0 turns that side off; 0 and 0 shades nothing", () => {
  const afterOnly = cfg({ fedexNearbyBeforeDays: 0, fedexNearbyAfterDays: 2 });
  assert.deepEqual(fedexNearbyDays("2027-01-15", afterOnly).sort(), ["2027-01-18", "2027-01-19"]);
  const none = cfg({ fedexNearbyBeforeDays: 0, fedexNearbyAfterDays: 0 });
  assert.deepEqual(fedexNearbyDays("2027-01-15", none), []);
});

test("FedEx: holidays are skipped, like weekends", () => {
  const days = fedexNearbyDays("2027-01-15", cfg({ fedexHolidays: ["2027-01-18"] })).sort();
  assert.deepEqual(days, ["2027-01-13", "2027-01-14", "2027-01-19", "2027-01-20"]);
});

/* --- USPS: the promised window ------------------------------------------------ */

test("USPS: 2 mailing days either side, as it was (Sunday is not a mailing day)", () => {
  // Fri Jan 15 2027: back to Wed 13; forward Sat 16, (Sun), Mon 18
  assert.deepEqual(uspsWindow("2027-01-15", cfg()), { start: "2027-01-13", end: "2027-01-18" });
});

test("USPS: a different number each side", () => {
  const c = cfg({ uspsWindowBeforeDays: 1, uspsWindowAfterDays: 3 });
  // back to Thu 14; forward Sat 16, Mon 18, Tue 19
  assert.deepEqual(uspsWindow("2027-01-15", c), { start: "2027-01-14", end: "2027-01-19" });
});

test("USPS: 0 before means the window starts on the picked day", () => {
  const c = cfg({ uspsWindowBeforeDays: 0, uspsWindowAfterDays: 2 });
  assert.deepEqual(uspsWindow("2027-01-15", c), { start: "2027-01-15", end: "2027-01-18" });
});

test("USPS: postal holidays are skipped on either side", () => {
  const c = cfg({ uspsHolidays: ["2027-01-14", "2027-01-18"] });
  // back: Wed 13, Tue 12; forward: Sat 16, Tue 19
  assert.deepEqual(uspsWindow("2027-01-15", c), { start: "2027-01-12", end: "2027-01-19" });
});

test("USPS: the quoted transit spread uses the days before, not the days after", () => {
  assert.equal(uspsSpreadLabel(cfg({ uspsTransitDays: 5 })), "3–5");
  assert.equal(
    uspsSpreadLabel(cfg({ uspsTransitDays: 5, uspsWindowBeforeDays: 1, uspsWindowAfterDays: 4 })),
    "4–5",
  );
  assert.equal(uspsSpreadLabel(cfg({ uspsTransitDays: 5, uspsWindowBeforeDays: 0 })), "5");
});
