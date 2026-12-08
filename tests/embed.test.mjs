import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  EMBED_HEADER,
  EMBED_SOURCE,
  EMBED_VERSION,
  embedDesignMessage,
  embedFrameAncestors,
  embedMessage,
  embedParentOrigins,
  embedParentWords,
  embedToolFor,
  isEmbedPath,
  isEmbedRequest,
  pickEmbedStyle,
  readInit,
} from "../src/lib/embed.ts";

const PAPER = "https://paper.betterthanaletter.com";
const PORTAL = "https://my.betterthanaletter.com";

test("only /embed and what is under it is the embed", () => {
  for (const p of ["/embed", "/embed/design", "/embed/design/"]) assert.equal(isEmbedPath(p), true, p);
  for (const p of ["/", "/design", "/embedded", "/api/art/upload", "/cart", "/design/embed"]) {
    assert.equal(isEmbedPath(p), false, p);
  }
});

test("in production only Paper and the corporate portal may frame it", () => {
  assert.deepEqual(embedParentOrigins(true), [PAPER, PORTAL]);
  assert.equal(embedFrameAncestors(true), `frame-ancestors ${PAPER} ${PORTAL}`);
});

test("off production their dev servers may too, and nothing wider", () => {
  assert.deepEqual(embedParentOrigins(false), [
    PAPER,
    PORTAL,
    "http://localhost:3000",
    "http://localhost:3007",
  ]);
  const policy = embedFrameAncestors(false);
  assert.equal(policy.includes("*"), false);
  assert.equal(policy.includes("'self'"), false);
});

test("each page names its tool; the inside card is a tool of its own", () => {
  assert.equal(embedToolFor("/embed/design", null), "front");
  assert.equal(embedToolFor("/embed/design", "front"), "front");
  assert.equal(embedToolFor("/embed/design", "inside"), "inside");
  assert.equal(embedToolFor("/embed/sample", "inside"), "sample");
  assert.equal(embedToolFor("/embed", null), null);
  assert.equal(embedToolFor("/embed/other", null), null);
});

test("an app frames only the tools it was granted", () => {
  // both apps: the front label, the inside card, and step one of the
  // journey (Paper's samples; the portal's first order step)
  for (const tool of ["front", "inside", "sample"]) {
    assert.deepEqual(embedParentOrigins(true, tool), [PAPER, PORTAL], tool);
  }
  assert.equal(embedFrameAncestors(true, "sample"), `frame-ancestors ${PAPER} ${PORTAL}`);
  // a page that is no tool can't be framed at all
  assert.equal(embedFrameAncestors(true, null), "frame-ancestors 'none'");
});

test("the layout reads the middleware's header, and only the value 1 counts", () => {
  const h = (v) => ({ get: (name) => (name === EMBED_HEADER ? v : null) });
  assert.equal(isEmbedRequest(h("1")), true);
  assert.equal(isEmbedRequest(h("0")), false);
  assert.equal(isEmbedRequest(h(null)), false);
  assert.equal(isEmbedRequest(h("true")), false);
});

test("an init is read only from an allowed origin, in this version", () => {
  const init = { source: EMBED_SOURCE, v: EMBED_VERSION, type: "init", design: { version: 2 } };
  assert.deepEqual(readInit(PAPER, init, [PAPER])?.design, { version: 2 });
  assert.equal(readInit("https://evil.example", init, [PAPER]), null);
  assert.equal(readInit(PAPER, { ...init, v: 2 }, [PAPER]), null);
  assert.equal(readInit(PAPER, { ...init, source: "someone-else" }, [PAPER]), null);
  assert.equal(readInit(PAPER, { ...init, type: "design" }, [PAPER]), null);
  assert.equal(readInit(PAPER, "init", [PAPER]), null);
  assert.equal(readInit(PAPER, null, [PAPER]), null);
});

test("an init without a design means a blank label", () => {
  const init = { source: EMBED_SOURCE, v: EMBED_VERSION, type: "init" };
  assert.equal(readInit(PAPER, init, [PAPER])?.design, null);
});

test("the messages the embed sends carry the source and version", () => {
  assert.deepEqual(embedMessage("ready"), { source: EMBED_SOURCE, v: 1, type: "ready" });
  assert.deepEqual(embedMessage("close"), { source: EMBED_SOURCE, v: 1, type: "close" });
  assert.deepEqual(
    embedDesignMessage({
      artUrl: "https://x.public.blob.vercel-storage.com/builder-art/abc/front.jpg",
      sha256: "a".repeat(64),
      designUrl: "https://x.public.blob.vercel-storage.com/builder-art/abc/design.json",
      preview: "data:image/png;base64,AAAA",
    }),
    {
      source: EMBED_SOURCE,
      v: 1,
      type: "design",
      art: {
        url: "https://x.public.blob.vercel-storage.com/builder-art/abc/front.jpg",
        sha256: "a".repeat(64),
      },
      designUrl: "https://x.public.blob.vercel-storage.com/builder-art/abc/design.json",
      preview: "data:image/png;base64,AAAA",
    },
  );
});

test("the box shown is the body asked for, by id or by printed name", () => {
  const styles = [
    { id: "classic", name: "Classic" },
    { id: "googly", name: "Googly" },
    { id: "green", name: "Green Machine" },
  ];
  assert.equal(pickEmbedStyle(styles, "green")?.id, "green");
  assert.equal(pickEmbedStyle(styles, "GREEN MACHINE")?.id, "green");
  assert.equal(pickEmbedStyle(styles, " Classic ")?.id, "classic");
  // unknown or missing: the usual default, else the first there is
  assert.equal(pickEmbedStyle(styles, "no-such-body")?.id, "googly");
  assert.equal(pickEmbedStyle(styles, null)?.id, "googly");
  assert.equal(pickEmbedStyle(styles.slice(0, 1), undefined)?.id, "classic");
  assert.equal(pickEmbedStyle([], "green"), null);
});

test("a body is also found by the name Paper has for it, where the hub's differs", async () => {
  const { embedBodyToken: bodyToken } = await import("../src/lib/embed.ts");
  // Paper reads a body from a line's SKU ("CUSTOM-WHITE UNICORN") and asks
  // for it in lower case; the hub calls that style white-uni, "White Uni".
  const styles = [
    { id: "googly", name: "Googly" },
    { id: "white-uni", name: "White Uni" },
    { id: "pink-uni", name: "Pink Uni" },
    { id: "star-spangled", name: "Star Spangled" },
  ];
  assert.equal(pickEmbedStyle(styles, "white unicorn")?.id, "white-uni");
  assert.equal(pickEmbedStyle(styles, "PINK UNICORN")?.id, "pink-uni");
  assert.equal(pickEmbedStyle(styles, "star spangled")?.id, "star-spangled");
  // every style is found by its own token — the one the sample page sends Paper
  for (const s of styles) assert.equal(pickEmbedStyle(styles, bodyToken(s.id))?.id, s.id, s.id);
  // a body nobody has is still the default
  assert.equal(pickEmbedStyle(styles, "unicorn")?.id, "googly");
});

test("the embed module imports nothing: the edge middleware loads it", () => {
  const source = readFileSync(new URL("../src/lib/embed.ts", import.meta.url), "utf8");
  assert.equal(/^\s*import\s/m.test(source), false);
});

test("the middleware sets the framing rule on the embed only", () => {
  const source = readFileSync(new URL("../src/middleware.ts", import.meta.url), "utf8");
  // one place sets a Content-Security-Policy, and it is inside `if (embed)`
  assert.equal(source.split("Content-Security-Policy").length - 1, 1);
  const at = source.indexOf("Content-Security-Policy");
  const guard = source.lastIndexOf("if (embed) {", at);
  assert.ok(guard !== -1 && at - guard < 400, "the header is set inside the embed branch");
  assert.ok(source.includes('headers.set(EMBED_HEADER, embed ? "1" : "0")'));
});

test("analytics are off on the embed", () => {
  const source = readFileSync(new URL("../src/lib/analytics.ts", import.meta.url), "utf8");
  const fn = source.slice(source.indexOf("export function analyticsEnabled"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.ok(body.includes("if (isEmbedPath(window.location.pathname)) return false;"));
});

/* --- /embed/sample: the journey's step one, and "this piñata" ----------------- */

const {
  embedBodyToken,
  embedBoxFor,
  embedChoiceMessage,
  embedGraphicFor,
} = await import("../src/lib/embed.ts");

test("the body is named as checkout names it in a line's SKU", () => {
  assert.equal(embedBodyToken("googly"), "GOOGLY");
  assert.equal(embedBodyToken("checkered"), "CHECKERED");
  assert.equal(embedBodyToken("white-uni"), "WHITE UNICORN");
  assert.equal(embedBodyToken("pink-uni"), "PINK UNICORN");
  // spaces, never hyphens: Paper's parser splits a SKU on its LAST hyphen
  assert.equal(embedBodyToken("some-new-style"), "SOME NEW STYLE");

  // The hub's catalog states it (bodyStyles[].sku); the table above is only the
  // fallback while the live hub lacks it
  assert.equal(embedBodyToken("pink-uni", { sku: "CUSTOM-PINK UNICORN" }), "PINK UNICORN");
  assert.equal(embedBodyToken("rose-uni", { sku: "CUSTOM-ROSE UNICORN" }), "ROSE UNICORN");
  assert.equal(embedBodyToken("rose-uni", { sku: "" }), "ROSE UNI");

  // Checkout holds the other copy of the fallback (in lib/order-core, shared
  // by both checkouts); the two must not drift until both are deleted.
  const checkout = readFileSync(new URL("../src/lib/order-core.ts", import.meta.url), "utf8");
  const table = /const LEGACY_SKU_SUFFIX: Record<string, string> = \{([^}]*)\};/.exec(checkout);
  assert.ok(table, "checkout's table of special body names was not found");
  const special = [...table[1].matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map(([, id, name]) => [id, name]);
  assert.ok(special.length >= 2);
  for (const [id, name] of special) assert.equal(embedBodyToken(id), name, id);
  assert.match(checkout, /styleId\.toUpperCase\(\)\.replace\(\/-\/g, " "\)/);
});

test("a pick is reported in the journey's three shapes, and not before it can be", () => {
  // A store design: its print file on the store's CDN.
  assert.deepEqual(
    embedGraphicFor({ type: "shopify", design: "HBD01", title: "Confetti Birthday", art: "https://cdn.shopify.com/s/files/1/1116/8788/files/HBD01_front.png" }),
    { kind: "shopify", design: "HBD01", title: "Confetti Birthday", art: "https://cdn.shopify.com/s/files/1/1116/8788/files/HBD01_front.png" },
  );
  assert.equal(embedGraphicFor({ type: "shopify", design: "HBD01", title: "x", art: null }), null);

  // A hub graphic: its print file and the sha256 of it.
  assert.deepEqual(
    embedGraphicFor({ type: "hub", design: "H0001", title: "Logo", art: "https://x.public.blob.vercel-storage.com/library/graphics/H0001.png", artSha256: "a".repeat(64) }),
    { kind: "hub", design: "H0001", title: "Logo", art: { url: "https://x.public.blob.vercel-storage.com/library/graphics/H0001.png", sha256: "a".repeat(64) } },
  );
  assert.equal(embedGraphicFor({ type: "hub", design: "H0001", title: "Logo", art: "https://x/y.png", artSha256: null }), null);

  // A design made in the editor: only once its print file is staged.
  assert.equal(embedGraphicFor({ type: "custom" }), null);
  assert.equal(embedGraphicFor({ type: "custom", art: "https://x/front.png", artSha256: null }), null);
  assert.deepEqual(
    embedGraphicFor({ type: "custom", art: "https://x/front.png", artSha256: "b".repeat(64), designUrl: "https://x/design.json" }),
    { kind: "custom", art: { url: "https://x/front.png", sha256: "b".repeat(64) }, designUrl: "https://x/design.json" },
  );
});

test("the choice message names the body, the front and the card the message prints on", () => {
  const graphic = { kind: "shopify", design: "HBD01", title: "Confetti Birthday", art: "https://cdn.shopify.com/a.png" };
  assert.deepEqual(
    embedChoiceMessage({
      style: { id: "pink-uni", name: "Pink Unicorn" },
      graphic,
      messageCard: "https://cdn.shopify.com/card.svg",
      preview: "https://cdn.shopify.com/thumb.png",
      seq: 3,
    }),
    {
      source: EMBED_SOURCE,
      v: EMBED_VERSION,
      type: "choice",
      seq: 3,
      style: { id: "pink-uni", name: "Pink Unicorn", body: "PINK UNICORN" },
      graphic,
      messageCard: "https://cdn.shopify.com/card.svg",
      preview: "https://cdn.shopify.com/thumb.png",
      // no box was given: the framing page shows the pick in words
      box: null,
    },
  );
});

test("a pick carries the box it was shown on, so Paper can keep showing the design on the box", () => {
  const zone = { x: 0.17, y: 0.64, w: 0.65, h: 0.32 };
  const style = { id: "googly", name: "Googly", boxImageUrl: "https://hub.example/catalog/boxes/googly.webp", logoZone: zone };
  assert.deepEqual(embedBoxFor(style), { photo: style.boxImageUrl, zone });
  // a copy, not the style's own object
  assert.notEqual(embedBoxFor(style).zone, zone);

  const graphic = { kind: "shopify", design: "HBD01", title: "Confetti Birthday", art: "https://cdn.shopify.com/a.png" };
  const message = embedChoiceMessage({
    style,
    graphic,
    messageCard: null,
    preview: "https://cdn.shopify.com/thumb.png",
    box: embedBoxFor(style),
    seq: 1,
  });
  assert.deepEqual(message.box, { photo: style.boxImageUrl, zone });
  // the style's own fields never ride along: only id, name and the body token
  assert.deepEqual(message.style, { id: "googly", name: "Googly", body: "GOOGLY" });

  // No photo, no placement, or a placement that is not on the photo: no box at all.
  assert.equal(embedBoxFor({ boxImageUrl: null, logoZone: zone }), null);
  assert.equal(embedBoxFor({ boxImageUrl: style.boxImageUrl, logoZone: null }), null);
  for (const bad of [
    { ...zone, w: 0 },
    { ...zone, x: -0.1 },
    { ...zone, x: 0.6 },
    { ...zone, y: 0.9 },
    { ...zone, h: Number.NaN },
    { ...zone, w: "0.65" },
  ]) {
    assert.equal(embedBoxFor({ boxImageUrl: style.boxImageUrl, logoZone: bad }), null, JSON.stringify(bad));
  }

  // The sample page sends it with every pick.
  const page = readFileSync(new URL("../src/app/embed/sample/embed-sample.tsx", import.meta.url), "utf8");
  assert.match(page, /box: embedBoxFor\(style\)/);
  // …and no longer says where on Paper's page to look: Paper moved it.
  assert.doesNotMatch(page, /just under this box/);
});

test("the sample page is under /embed, so it gets the framing rule and no chrome", () => {
  assert.equal(isEmbedPath("/embed/sample"), true);
  const page = readFileSync(new URL("../src/app/embed/sample/embed-sample.tsx", import.meta.url), "utf8");
  // It is built from the journey's own step-one components, not copies of them.
  for (const part of ["@/v2/design/stage", "@/v2/design/step-design", "@/v2/design/sheets", "@/v2/design/editor-view"]) {
    assert.ok(page.includes(part), `the sample page no longer uses ${part}`);
  }
  // No cart, no checkout, no analytics calls.
  for (const banned of ["saveCart", "startCheckout", "trackV2", "trackAddToCart"]) {
    assert.equal(page.includes(banned), false, `the sample page uses ${banned}`);
  }
});

test("the sample page keeps the box on screen after the pick is sent", () => {
  const page = readFileSync(new URL("../src/app/embed/sample/embed-sample.tsx", import.meta.url), "utf8");
  // Once past its guard for "no body styles at all", the page returns ONE
  // tree: the editor, or the step with the Stage. Nothing about a sent pick
  // can swap the Stage for a flat picture of the label.
  const body = page.slice(page.indexOf("export default function EmbedSample"));
  // every place the component hands back something to draw, however nested
  const screens = body.match(/\breturn\s*\(?\s*</g) ?? [];
  assert.equal(screens.length, 1, "the page has more than one screen");
  assert.equal(body.split("<Stage").length - 1, 1, "the Stage is drawn in exactly one place");
  // The Stage's only alternative is the editor, never a "sent" state…
  assert.match(body, /\{editor \? \(\s*<EditorView[\s\S]*?\) : \(\s*<div className=\{f\.layout\}>/);
  // …and the page draws no picture of its own: no <img>, no flat preview.
  assert.equal(/<img\b/.test(body), false, "the page draws a flat picture");
  assert.equal(page.includes("embed.module.css"), false, "the flat-preview styles are back");
});

/* --- "held" and "pick-state": the two pages keep each other honest ------------- */

const embed = await import("../src/lib/embed.ts");
const { embedPickKey, embedPickState, embedPickStateMessage, readHeld } = embed;

test("a pick is its body and its front; a design changed since is another pick", () => {
  const store = { type: "shopify", design: "HBD01" };
  assert.equal(embedPickKey("googly", store), embedPickKey("googly", { ...store, title: "any" }));
  assert.notEqual(embedPickKey("googly", store), embedPickKey("tropical", store));
  assert.notEqual(embedPickKey("googly", store), embedPickKey("googly", { type: "shopify", design: "HBD05" }));
  // a hub graphic and a store design that share a code are still different picks
  assert.notEqual(embedPickKey("googly", store), embedPickKey("googly", { type: "hub", design: "HBD01" }));

  const made = { type: "custom", artSha256: "a".repeat(64) };
  assert.equal(embedPickKey("googly", made), embedPickKey("googly", { ...made }));
  assert.notEqual(embedPickKey("googly", made), embedPickKey("googly", { type: "custom", artSha256: "b".repeat(64) }));
  // a design whose print file is not staged yet is never the one that was sent
  assert.notEqual(embedPickKey("googly", made), embedPickKey("googly", { type: "custom", artSha256: null }));
  assert.notEqual(embedPickKey("googly", made), embedPickKey("googly", { type: "custom" }));
});

test("what is showing is told against what was sent", () => {
  const sent = embedPickKey("googly", { type: "shopify", design: "HBD01" });
  const other = embedPickKey("camo", { type: "shopify", design: "HBD01" });
  assert.equal(embedPickState({ sentKey: null, nowKey: sent, waiting: false }), "none");
  assert.equal(embedPickState({ sentKey: sent, nowKey: sent, waiting: false }), "current");
  assert.equal(embedPickState({ sentKey: sent, nowKey: other, waiting: false }), "changed");
  // the button was pressed and the design is still saving: that wins, sent before or not
  assert.equal(embedPickState({ sentKey: null, nowKey: other, waiting: true }), "saving");
  assert.equal(embedPickState({ sentKey: sent, nowKey: other, waiting: true }), "saving");
  assert.deepEqual(embedPickStateMessage("changed"), {
    source: EMBED_SOURCE,
    v: EMBED_VERSION,
    type: "pick-state",
    state: "changed",
  });
});

test("only the framing page's own answer about a numbered pick is read", () => {
  const held = { source: EMBED_SOURCE, v: EMBED_VERSION, type: "held", seq: 2, state: "kept" };
  assert.deepEqual(readHeld(PAPER, held, [PAPER]), { seq: 2, state: "kept" });
  assert.deepEqual(readHeld(PAPER, { ...held, state: "failed" }, [PAPER]), { seq: 2, state: "failed" });
  assert.deepEqual(readHeld(PAPER, { ...held, state: "released" }, [PAPER]), { seq: 2, state: "released" });
  assert.equal(readHeld("https://evil.example", held, [PAPER]), null);
  assert.equal(readHeld(PAPER, { ...held, v: 2 }, [PAPER]), null);
  assert.equal(readHeld(PAPER, { ...held, source: "someone-else" }, [PAPER]), null);
  assert.equal(readHeld(PAPER, { ...held, type: "init" }, [PAPER]), null);
  for (const seq of [0, -1, 1.5, "2", null, undefined, Number.NaN]) {
    assert.equal(readHeld(PAPER, { ...held, seq }, [PAPER]), null, String(seq));
  }
  for (const state of ["ok", "", null, undefined, true]) {
    assert.equal(readHeld(PAPER, { ...held, state }, [PAPER]), null, String(state));
  }
  assert.equal(readHeld(PAPER, "held", [PAPER]), null);
  assert.equal(readHeld(PAPER, null, [PAPER]), null);
  // an "init" is not a "held", and the other way round
  assert.equal(readInit(PAPER, held, [PAPER]), null);
});

test("an open editor is something else until its design is used — once something was sent", () => {
  const sent = embedPickKey("googly", { type: "shopify", design: "HBD01" });
  assert.equal(embedPickState({ sentKey: sent, nowKey: sent, waiting: false, editing: true }), "changed");
  assert.equal(embedPickState({ sentKey: sent, nowKey: sent, waiting: false, editing: false }), "current");
  // with nothing sent there is nothing to be different from
  assert.equal(embedPickState({ sentKey: null, nowKey: sent, waiting: false, editing: true }), "none");
  // and a pick waiting for its print file is still "saving"
  assert.equal(embedPickState({ sentKey: sent, nowKey: sent, waiting: true, editing: true }), "saving");
});

test("only the answer about the latest pick changes what is remembered as sent", () => {
  const { embedSentAfterHeld } = embed;
  const sent = { key: "googly|shopify:HBD01", seq: 3, held: "sent" };
  assert.deepEqual(embedSentAfterHeld(sent, { seq: 3, state: "kept" }), { ...sent, held: "kept" });
  assert.deepEqual(embedSentAfterHeld(sent, { seq: 3, state: "failed" }), { ...sent, held: "failed" });
  // a failed pick that Paper then manages to keep (its "Try again") is kept
  assert.deepEqual(
    embedSentAfterHeld({ ...sent, held: "failed" }, { seq: 3, state: "kept" }),
    { ...sent, held: "kept" },
  );
  // let go again: nothing is sent any more
  assert.equal(embedSentAfterHeld(sent, { seq: 3, state: "released" }), null);
  // an answer about an older (or any other) pick changes nothing
  for (const state of ["kept", "failed", "released"]) {
    assert.equal(embedSentAfterHeld(sent, { seq: 2, state }), sent, state);
    assert.equal(embedSentAfterHeld(sent, { seq: 4, state }), sent, state);
  }
  // and with nothing sent there is nothing to answer
  assert.equal(embedSentAfterHeld(null, { seq: 1, state: "kept" }), null);
});

test("a choice is numbered when it is sent, and unnumbered otherwise", () => {
  const graphic = { kind: "shopify", design: "HBD01", title: "Confetti Birthday", art: "https://cdn.shopify.com/a.png" };
  const base = { style: { id: "googly", name: "Googly" }, graphic, messageCard: null, preview: null };
  assert.equal(embedChoiceMessage({ ...base, seq: 7 }).seq, 7);
  assert.equal(embedChoiceMessage(base).seq, null);
});

/* --- /embed/design?side=inside: the card inside the box ------------------------ */

const { embedEditorStyle, embedSide } = await import("../src/lib/embed.ts");

test("only ?side=inside makes the inside card; anything else is the front label", () => {
  assert.equal(embedSide("inside"), "inside");
  assert.equal(embedSide(" Inside "), "inside");
  for (const other of [null, undefined, "", "front", "outside", "insides", "1"]) {
    assert.equal(embedSide(other), "front", String(other));
  }
});

test("the inside card's editor previews in the open box, never on the front's box photo", () => {
  const style = { id: "googly", name: "Googly", boxImageUrl: "https://x/box.png", logoZone: { x: 0.2 }, inStock: true };
  const zone = { x: 0.3, y: 0.7, w: 0.4, h: 0.2 };
  // the hub's open-box photo and where the card sits in it
  assert.deepEqual(embedEditorStyle(style, "inside", { interiorUrl: "https://x/open.jpg", messageZone: zone }), {
    ...style,
    boxImageUrl: "https://x/open.jpg",
    logoZone: zone,
  });
  // no hub interior (or half of one): the builder's own open-box photo
  for (const interior of [null, undefined, { interiorUrl: null, messageZone: zone }, { interiorUrl: "https://x/o.jpg", messageZone: null }]) {
    const got = embedEditorStyle(style, "inside", interior);
    assert.equal(got.boxImageUrl, "/box-open.jpg");
    assert.deepEqual(got.logoZone, { x: 0.25, y: 0.795, w: 0.5, h: 0.145 });
  }
  // the front label's editor gets the style untouched, and nothing is changed in place
  assert.equal(embedEditorStyle(style, "front"), style);
  assert.equal(style.boxImageUrl, "https://x/box.png");

  const page = readFileSync(new URL("../src/app/embed/design/page.tsx", import.meta.url), "utf8");
  assert.ok(page.includes("embedEditorStyle(style, side, interior)"), "the page hands the inside card its open box");
  assert.ok(page.includes("embedParentOrigins(!previewOverridesAllowed(), side)"), "the page talks only to apps granted its side");
});

test("the pick page names the app that framed it", () => {
  assert.equal(embedParentWords(PAPER).sent, "Sent to Paper ✓");
  assert.equal(embedParentWords(PORTAL).sent, "Added to your order ✓");
  assert.equal(embedParentWords("http://localhost:3007").app, "your order");
  // before the framing page has spoken: Paper's words, as always
  assert.equal(embedParentWords(null).app, "Paper");
});
