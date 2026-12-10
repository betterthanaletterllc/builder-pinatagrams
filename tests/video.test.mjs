import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clampSticker,
  cleanVideo,
  defaultSticker,
  frontArtKey,
  frontArtReady,
  isBlobArtUrl,
  isCodeSvg,
  isVideoUrl,
  LABEL_IN,
  STICKER_ASPECT,
  STICKER_MAX,
  STICKER_MIN,
  stickerBox,
  VIDEO_MAX_BYTES,
  videoFileProblem,
  videoStoredAs,
} from "../src/lib/video.ts";

const HOST = "https://yrfds6n4iwscziqm.public.blob.vercel-storage.com";
const VIDEO = `${HOST}/builder-video/abc/message-x7Kq.mp4`;
const ART = `${HOST}/builder-art/abc/front.png`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33"><rect width="33" height="33" fill="#fff"/><path d="M4 4h7v7h-7z"/></svg>`;
const good = () => ({
  videoUrl: VIDEO,
  codeId: "qr_8k2jw5n3x7c1v9b4m6d0",
  link: "https://anyqr.co/k7m2qp9x",
  svg: SVG,
  placement: "front",
  x: 0.5,
  y: 0.5,
  size: 0.14,
});

test("only videos in our own builder-video folder count as videos", () => {
  assert.equal(isVideoUrl(VIDEO), true);
  for (const bad of [
    `${HOST}/builder-art/abc/front.png`,
    "https://other.public.blob.vercel-storage.com/builder-video/a.mp4",
    `http://yrfds6n4iwscziqm.public.blob.vercel-storage.com/builder-video/a.mp4`,
    `${HOST}.evil.com/builder-video/a.mp4`,
    "builder-video/a.mp4",
    "",
    null,
    42,
  ]) {
    assert.equal(isVideoUrl(bad), false, String(bad));
  }
  assert.equal(isBlobArtUrl(ART), true);
  assert.equal(isBlobArtUrl(VIDEO), false);
});

test("the code image must be a plain SVG with no script in it", () => {
  assert.equal(isCodeSvg(SVG), true);
  assert.equal(isCodeSvg(`<?xml version="1.0"?>${SVG}`), true);
  assert.equal(isCodeSvg(SVG.replace("<rect", "<script>x()</script><rect")), false);
  assert.equal(isCodeSvg(SVG.replace("<rect", '<rect onload="x()"')), false);
  assert.equal(isCodeSvg(SVG.replace("<rect", "<foreignObject/><rect")), false);
  assert.equal(isCodeSvg("<html><svg></svg></html>"), false);
  assert.equal(isCodeSvg(""), false);
  assert.equal(isCodeSvg(null), false);
});

test("the tile never leaves the label and never gets too small to scan", () => {
  for (const p of [
    { x: -5, y: -5, size: 0 },
    { x: 9, y: 9, size: 9 },
    { x: 0.5, y: 0.5, size: 0.14 },
    { x: Number.NaN, y: undefined, size: "big" },
    {},
  ]) {
    const c = clampSticker(p);
    assert.ok(c.size >= STICKER_MIN && c.size <= STICKER_MAX, `size ${c.size}`);
    const b = stickerBox(c);
    assert.ok(b.left > 0 && b.top > 0, "has a margin at the top left");
    assert.ok(b.left + b.w < 1 && b.top + b.h < 1, "has a margin at the bottom right");
    // the tile keeps its shape in inches whatever the label's proportions
    const ratio = (b.h * LABEL_IN.h) / (b.w * LABEL_IN.w);
    assert.ok(Math.abs(ratio - STICKER_ASPECT) < 1e-9, `shape ${ratio}`);
  }
  // 0.9 in is the floor: about 270 dots at 300 per inch
  assert.ok(Math.abs(STICKER_MIN * LABEL_IN.w - 0.9) < 1e-9);
  // the biggest tile still fits the label's height
  assert.ok(STICKER_MAX * LABEL_IN.w * STICKER_ASPECT < LABEL_IN.h);
});

test("a new code starts in the bottom-right corner", () => {
  const d = defaultSticker();
  assert.ok(d.x > 0.85 && d.y > 0.75);
  assert.deepEqual(clampSticker(d), d, "already within the limits");
});

test("a saved video message reads back clean, or not at all", () => {
  const v = cleanVideo(good());
  assert.ok(v);
  assert.equal(v.placement, "front");
  assert.equal(v.art, undefined);
  assert.equal(cleanVideo({ ...good(), placement: "inside" }).placement, "inside");
  assert.equal(cleanVideo({ ...good(), placement: "sideways" }).placement, "front");
  // out-of-range positions come back clamped, never refused
  const far = cleanVideo({ ...good(), x: 40, y: -3, size: 2 });
  assert.deepEqual({ x: far.x, y: far.y, size: far.size }, clampSticker({ x: 40, y: -3, size: 2 }));

  for (const bad of [
    null,
    "video",
    {},
    { ...good(), videoUrl: "https://example.com/a.mp4" },
    { ...good(), codeId: "k7m2qp9x" },
    { ...good(), codeId: "qr_../../x" },
    { ...good(), link: "javascript:alert(1)" },
    { ...good(), link: "http://anyqr.co/x" },
    { ...good(), svg: "<svg><script/></svg>" },
  ]) {
    assert.equal(cleanVideo(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
  // a local build's stand-in platform hands out localhost links
  const local = { ...good(), link: "http://localhost:4010/k7m2qp9x" };
  assert.equal(cleanVideo(local), null);
  assert.ok(cleanVideo(local, { allowLocal: true }));
});

test("print art only rides along when it is ours and hashed", () => {
  const sha = "a".repeat(64);
  const key = frontArtKey(ART, good());
  const full = cleanVideo({ ...good(), art: ART, artSha256: sha.toUpperCase(), artKey: key });
  assert.equal(full.art, ART);
  assert.equal(full.artSha256, sha, "hash is lowercased");
  assert.equal(cleanVideo({ ...good(), art: "https://evil.example/x.png", artSha256: sha, artKey: key }).art, undefined);
  assert.equal(cleanVideo({ ...good(), art: ART, artSha256: "nope", artKey: key }).art, undefined);
  assert.equal(cleanVideo({ ...good(), art: VIDEO, artSha256: sha, artKey: key }).art, undefined);
});

test("the label's print file is only current for the label and spot it was made from", () => {
  const sha = "b".repeat(64);
  const v = cleanVideo({ ...good(), art: ART, artSha256: sha, artKey: frontArtKey("https://cdn.shopify.com/a.png", good()) });
  assert.equal(frontArtReady(v, "https://cdn.shopify.com/a.png"), true);
  assert.equal(frontArtReady(v, "https://cdn.shopify.com/other.png"), false, "a new design needs a new file");
  assert.equal(frontArtReady({ ...v, x: 0.3 }, "https://cdn.shopify.com/a.png"), false, "a moved code needs a new file");
  assert.equal(frontArtReady({ ...v, size: 0.2 }, "https://cdn.shopify.com/a.png"), false, "a resized code needs a new file");
  assert.equal(frontArtReady(v, null), false);
  assert.equal(frontArtReady({ ...v, placement: "inside" }, "https://cdn.shopify.com/a.png"), false);
  assert.equal(frontArtReady(cleanVideo(good()), "https://cdn.shopify.com/a.png"), false, "no file yet");
});

test("a picked file is refused with words when it can't be used", () => {
  const mp4 = { type: "video/mp4", size: 40e6, name: "IMG_0001.mp4" };
  assert.equal(videoFileProblem(mp4, 45), null);
  assert.equal(videoFileProblem(mp4, null), null, "length unknown: the size cap still applies");
  assert.equal(videoFileProblem({ type: "video/quicktime", size: 40e6, name: "IMG.MOV" }, 119.8), null);
  assert.equal(videoFileProblem({ type: "", size: 40e6, name: "clip.mov" }, 10), null, "no type, known ending");
  assert.match(videoFileProblem({ type: "image/png", size: 1e6, name: "a.png" }, null), /isn't a video/);
  assert.match(videoFileProblem({ type: "", size: 1e6, name: "a.exe" }, null), /isn't a video/);
  assert.match(videoFileProblem({ ...mp4, size: VIDEO_MAX_BYTES + 1 }, 30), /too big/);
  assert.match(videoFileProblem({ ...mp4, size: 0 }, 30), /empty/);
  assert.match(videoFileProblem(mp4, 190), /too long/);
});

test("iPhone videos are stored as MP4 so Android plays them", () => {
  const mp4 = { ext: "mp4", contentType: "video/mp4" };
  assert.deepEqual(videoStoredAs({ type: "video/quicktime", name: "IMG_0042.MOV" }), mp4);
  assert.deepEqual(videoStoredAs({ type: "video/quicktime", name: "" }), mp4, "no name: by type");
  assert.deepEqual(videoStoredAs({ type: "", name: "clip.mov" }), mp4, "no type: by ending");
  assert.deepEqual(videoStoredAs({ type: "video/x-m4v", name: "clip.m4v" }), mp4);
  assert.deepEqual(videoStoredAs({ type: "video/mp4", name: "clip.mp4" }), mp4);
  assert.deepEqual(videoStoredAs({ type: "video/webm", name: "clip.webm" }), { ext: "webm", contentType: "video/webm" });
  assert.deepEqual(videoStoredAs({ type: "video/webm" }), { ext: "webm", contentType: "video/webm" });
});
