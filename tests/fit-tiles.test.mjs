import assert from "node:assert/strict";
import { test } from "node:test";
import { fitTiles } from "../src/lib/fit-tiles.ts";

/* "Choose your piñata" on a desktop: every piñata in view, as large as the
 * window allows. The sizes below are the grid's room on real windows
 * (width inside the page's gutters, height between its heading and the bar). */

const base = { gap: 12, padX: 14, extra: 40, minArt: 92, maxArt: 240 };
const fit = (count, width, height) => fitTiles({ ...base, count, width, height });
const fits = (r, count, width, height) => {
  assert.ok(r.cols * r.rows >= count, "every tile has a cell");
  assert.ok(r.cols * r.tileW + (r.cols - 1) * base.gap <= width + 0.5, "fits the width");
  assert.ok(r.rows * (r.artH + base.extra) + (r.rows - 1) * base.gap <= height + 0.5, "fits the height");
};

test("19 piñatas on common desktop windows: all in view, in even rows", () => {
  for (const [w, h] of [
    [990, 450], // 1024 × 700
    [1240, 470], // 1280 × 720
    [1322, 520], // 1366 × 768
    [1392, 650], // 1440 × 900
    [1680, 830], // 1920 × 1080
  ]) {
    const r = fit(19, w, h);
    assert.ok(r, `${w}×${h} fits`);
    fits(r, 19, w, h);
    // never a nearly empty last row (9 + 9 + 1)
    const last = 19 - r.cols * (r.rows - 1);
    assert.ok(last >= r.cols - 2, `${w}×${h}: last row holds ${last} of ${r.cols}`);
  }
});

test("a bigger window gives bigger pictures, up to the cap", () => {
  const small = fit(19, 990, 450);
  const mid = fit(19, 1392, 650);
  const big = fit(19, 1680, 830);
  const huge = fit(19, 1680, 1200);
  assert.ok(small.artH < mid.artH && mid.artH < big.artH);
  assert.equal(huge.artH, 240);
});

test("a short, wide window uses fewer rows; a tall, narrow one more", () => {
  assert.equal(fit(19, 1600, 300).rows, 2);
  assert.ok(fit(19, 700, 1100).rows >= 4);
});

test("a tile is never much wider than its picture", () => {
  const r = fit(4, 1600, 300);
  assert.ok(r.tileW <= r.artH * 1.3 + base.padX);
});

test("too small to show them all at a useful size: null (the page scrolls)", () => {
  assert.equal(fit(19, 990, 240), null);
  assert.equal(fit(60, 990, 450), null);
});

test("one tile, and nonsense input", () => {
  assert.deepEqual(fit(1, 500, 500), { cols: 1, rows: 1, artH: 240, tileW: 326 });
  assert.equal(fit(0, 500, 500), null);
  assert.equal(fit(5, 0, 500), null);
  assert.equal(fit(5, 500, Number.NaN), null);
});
