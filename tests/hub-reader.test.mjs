import assert from "node:assert/strict";
import { test } from "node:test";
import { getCatalog, getReviews, hubReader } from "../src/lib/hub.ts";

/* How pages read the hub: reuse a recent answer, never wait long on a slow
 * hub once there is a copy to show, one request at a time per URL. */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reader = (over = {}) =>
  hubReader({ label: "hub thing", maxAgeMs: 60_000, maxKeys: 2, ...over });

test("a recent answer is reused without asking the hub again", async () => {
  const read = reader();
  let calls = 0;
  const load = async () => `answer ${++calls}`;
  assert.equal((await read("k", load)).value, "answer 1");
  const again = await read("k", load);
  assert.equal(again.value, "answer 1");
  assert.equal(again.late, undefined);
  assert.equal(calls, 1);
});

test("once it is no longer recent, the hub is asked and its answer shown", async () => {
  const read = reader();
  let calls = 0;
  const load = async () => `answer ${++calls}`;
  await read("k", load);
  const next = await read("k", load, { freshMs: 0 });
  assert.equal(next.value, "answer 2");
  assert.equal(next.late, undefined);
});

test("a slow hub is not waited on: the copy in hand is served, then refreshed", async () => {
  const read = reader();
  await read("k", async () => "old");
  let finished = false;
  const slow = async () => {
    await sleep(150);
    finished = true;
    return "new";
  };
  const t0 = Date.now();
  const got = await read("k", slow, { freshMs: 0, patienceMs: 20 });
  assert.equal(got.value, "old");
  assert.match(got.late, /no answer within 20ms/);
  assert.ok(Date.now() - t0 < 120, "the page waited for the slow hub");
  // the request carried on and refreshed the copy
  await sleep(200);
  assert.equal(finished, true);
  const after = await read("k", async () => "unused");
  assert.equal(after.value, "new");
  assert.equal(after.late, undefined);
});

test("a hub that answers in time is always shown, copy or not", async () => {
  const read = reader();
  await read("k", async () => "old");
  const got = await read("k", async () => (await sleep(10), "new"), { freshMs: 0, patienceMs: 200 });
  assert.equal(got.value, "new");
  assert.equal(got.late, undefined);
});

test("a failing hub falls back to the copy and says why", async () => {
  const read = reader();
  await read("k", async () => "old");
  const got = await read(
    "k",
    async () => {
      throw new Error("hub thing: HTTP 503");
    },
    { freshMs: 0 },
  );
  assert.equal(got.value, "old");
  assert.equal(got.late, "hub thing: HTTP 503");
});

test("with no copy there is nothing to fall back on: it waits, and a failure is thrown", async () => {
  const read = reader();
  const got = await read("k", async () => (await sleep(60), "first"), { patienceMs: 5 });
  assert.equal(got.value, "first");
  await assert.rejects(
    read("other", async () => {
      throw new Error("down");
    }),
    /down/,
  );
});

test("a copy past its maximum age is never served", async () => {
  const read = reader({ maxAgeMs: 0 });
  await read("k", async () => "old");
  await sleep(5);
  await assert.rejects(
    read(
      "k",
      async () => {
        throw new Error("down");
      },
      { freshMs: 0 },
    ),
    /down/,
  );
});

test("page views that arrive together share one request", async () => {
  const read = reader();
  let calls = 0;
  const load = async () => {
    calls++;
    await sleep(30);
    return "answer";
  };
  const all = await Promise.all([read("k", load), read("k", load), read("k", load)]);
  assert.deepEqual(all.map((r) => r.value), ["answer", "answer", "answer"]);
  assert.equal(calls, 1);
});

test("each URL keeps its own copy, and only so many are kept", async () => {
  const read = reader(); // maxKeys 2
  await read("a", async () => "A");
  await read("b", async () => "B");
  assert.equal((await read("a", async () => "A2")).value, "A");
  await read("c", async () => "C"); // pushes out the oldest ("a")
  assert.equal((await read("a", async () => "A3")).value, "A3");
});

/* --- through the real readers ----------------------------------------------- */

async function withHub(respond, run) {
  const real = globalThis.fetch;
  globalThis.fetch = async (...args) => respond(...args);
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const style = (id) => ({ id, name: id, inStock: true, imageUrl: null, boxImageUrl: null });

test("getCatalog: a second page view right after the first does not call the hub", async () => {
  const host = "reader-test-a.example";
  let calls = 0;
  const respond = () => (calls++, ok({ bodyStyles: [style("googly")], asOf: "x" }));
  await withHub(respond, () => getCatalog({ host }));
  const second = await withHub(respond, () => getCatalog({ host }));
  assert.equal(calls, 1);
  assert.equal(second.stale, undefined);
  assert.deepEqual(second.bodyStyles.map((s) => s.id), ["googly"]);
});

test("getCatalog: a hub slower than the page will wait serves the copy, marked stale", async () => {
  const host = "reader-test-b.example";
  await withHub(() => ok({ bodyStyles: [style("googly")], asOf: "x" }), () => getCatalog({ host }));
  const t0 = Date.now();
  const got = await withHub(
    async () => (await sleep(150), ok({ bodyStyles: [style("pink")], asOf: "y" })),
    () => getCatalog({ host }, { freshMs: 0, patienceMs: 20 }),
  );
  assert.ok(Date.now() - t0 < 120);
  assert.match(got.stale.reason, /no answer within 20ms/);
  assert.deepEqual(got.bodyStyles.map((s) => s.id), ["googly"]);
  await sleep(200); // let the background request finish before the test ends
});

test("getReviews: null when the hub fails and there is no copy; the copy when there is one", async () => {
  const reviews = { aggregate: { rating: 4.8, count: 10 }, scope: { label: "all" }, reviews: [] };
  const down = () => ({ ok: false, status: 500, json: async () => ({}) });
  assert.equal(await withHub(down, () => getReviews({ limit: 7 })), null);
  assert.deepEqual(await withHub(() => ok(reviews), () => getReviews({ limit: 8 })), reviews);
  assert.deepEqual(await withHub(down, () => getReviews({ limit: 8 })), reviews);
});
