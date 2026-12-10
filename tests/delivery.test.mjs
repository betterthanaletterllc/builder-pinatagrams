import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_DELIVERY,
  FEDEX_NEARBY_MAX,
  fedexNearbyDays,
  resolveDeliveryConfig,
} from "../src/lib/delivery.ts";

/* The days shaded around a FedEx date picked without the paid guarantee:
 * how many each side comes from the hub (admin /delivery). */

const cfg = (over = {}) => ({ ...DEFAULT_DELIVERY, fedexHolidays: [], ...over });

test("with no setting from the hub it is 2 business days each side, as before", () => {
  assert.equal(resolveDeliveryConfig(undefined).fedexNearbyDays, 2);
  assert.equal(resolveDeliveryConfig({}).fedexNearbyDays, 2);
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: null }).fedexNearbyDays, 2);
  // Fri Jan 15 2027: Wed + Thu before, Mon + Tue after (the weekend is skipped)
  assert.deepEqual(fedexNearbyDays("2027-01-15", cfg()).sort(), [
    "2027-01-13",
    "2027-01-14",
    "2027-01-18",
    "2027-01-19",
  ]);
});

test("the hub's number is what gets shaded", () => {
  const three = resolveDeliveryConfig({ fedexNearbyDays: 3 });
  assert.equal(three.fedexNearbyDays, 3);
  assert.deepEqual(fedexNearbyDays("2027-01-15", cfg({ fedexNearbyDays: 3 })).sort(), [
    "2027-01-12",
    "2027-01-13",
    "2027-01-14",
    "2027-01-18",
    "2027-01-19",
    "2027-01-20",
  ]);
  assert.deepEqual(fedexNearbyDays("2027-01-15", cfg({ fedexNearbyDays: 1 })).sort(), [
    "2027-01-14",
    "2027-01-18",
  ]);
});

test("0 turns the shading off", () => {
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: 0 }).fedexNearbyDays, 0);
  assert.deepEqual(fedexNearbyDays("2027-01-15", cfg({ fedexNearbyDays: 0 })), []);
});

test("FedEx holidays are skipped, like weekends", () => {
  const days = fedexNearbyDays("2027-01-15", cfg({ fedexHolidays: ["2027-01-18"] })).sort();
  assert.deepEqual(days, ["2027-01-13", "2027-01-14", "2027-01-19", "2027-01-20"]);
});

test("a wild value from the hub can't shade the whole month", () => {
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: 400 }).fedexNearbyDays, FEDEX_NEARBY_MAX);
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: -3 }).fedexNearbyDays, 2);
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: "3" }).fedexNearbyDays, 2);
  assert.equal(resolveDeliveryConfig({ fedexNearbyDays: 2.9 }).fedexNearbyDays, 2);
});
