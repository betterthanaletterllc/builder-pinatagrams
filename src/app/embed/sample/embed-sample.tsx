"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { designKey, type DesignDocument } from "@/lib/design-document";
import {
  designSaveState,
  designSavesVersion,
  saveDesignArt,
  subscribeDesignSaves,
} from "@/lib/design-upload";
import {
  embedBoxFor,
  embedChoiceMessage,
  embedGraphicFor,
  embedMessage,
  embedParentWords,
  embedPickKey,
  embedPickState,
  embedPickStateMessage,
  embedSentAfterHeld,
  readHeld,
  readInit,
  type EmbedSent,
} from "@/lib/embed";
import type { DesignAssets, GraphicChoice } from "@/lib/flow";
import type {
  BuilderPricing,
  HubBodyStyle,
  HubGraphicCategory,
  HubGraphicEntry,
} from "@/lib/hub";
import StepCard from "@/v2/design/step-card";
import StepInside from "@/v2/design/step-inside";
import { composeMessage } from "@/v2/lib/message";
import { defaultSticker } from "@/lib/video";
import { Button } from "@/v2/ui/controls";
import ActionBar from "@/v2/design/action-bar";
import EditorView from "@/v2/design/editor-view";
import f from "@/v2/design/flow.module.css";
import { BodySheet, LibrarySheet, loadLibrary, ZoomSheet } from "@/v2/design/sheets";
import Stage, { messageCardFor } from "@/v2/design/stage";
import PinataStrip from "@/v2/design/pinata-strip";
import StepDesign, { sameGraphic } from "@/v2/design/step-design";
import { bodyGroup } from "@/v2/lib/defaults";
import {
  libraryViewFor,
  occasionDef,
  occasionForPick,
  type OccasionId,
} from "@/v2/lib/occasions";
import { designName } from "@/v2/lib/order";
import type { BoxInterior, OccasionStrip } from "@/v2/lib/types";
import BoxThumb, { previewArt } from "@/v2/ui/box-thumb";
import { Callout } from "@/v2/ui/feedback";

/**
 * Step one of the journey, framed inside Paper (lib/embed): the Stage with
 * its body chip and style arrows, "Pick your design" with its occasion
 * chips, grid, search and library, and "Make your own" opening the editor —
 * each the journey's own component, wired here the way the journey wires
 * them. Only the edges differ:
 *
 *  - nothing is priced, stored or tracked: no cart, no draft kept in the
 *    browser, no analytics (lib/analytics is off on /embed/);
 *  - the one button says "Use this piñata", and instead of moving on to the
 *    card it tells the page that framed it what was picked: the body, the
 *    front (a store design, a hub graphic, or a design made here — staged
 *    exactly as for an order), the card the message prints on, and the box
 *    it is showing on (the photo and where the label sits). In here the
 *    step stays as it is afterwards — the box with the design on it, the
 *    grid, everything — saying what was sent, so it can be changed and sent
 *    again. Paper, for its part, folds this frame away once a piñata is
 *    picked and shows the pick on that box itself; "Change" there brings
 *    this page back exactly as it was left;
 *  - the two pages keep each other honest: Paper answers each pick ("held":
 *    kept it, could not take it, let it go again), and this page tells Paper
 *    when what is showing is no longer what it was sent ("pick-state").
 *
 * Opened on its own (no frame) it still works, so it can be looked at — the
 * pick just isn't sent anywhere.
 */

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

type SheetState =
  | { kind: "body" }
  | { kind: "zoom" }
  | { kind: "library"; occasion: OccasionId | null; search?: boolean }
  | null;


export default function EmbedSample({
  parents,
  styles,
  box,
  pricing,
  hubGraphics,
  hubCategories,
  strips,
  hubStrip,
  libraryCount,
  library,
  allowCustom,
  startStyleId,
  startGraphic,
  startOccasion,
}: {
  /** The origins allowed to frame this page and to talk to it. */
  parents: string[];
  /** Every body style the builder offers, in stock or not: a sample can be
   *  of a style that has sold out. */
  styles: HubBodyStyle[];
  box: BoxInterior | null;
  pricing: BuilderPricing;
  hubGraphics: HubGraphicEntry[];
  hubCategories: HubGraphicCategory[];
  strips: OccasionStrip[];
  hubStrip: GraphicChoice[];
  libraryCount: number;
  library: "all" | "birthday" | "none";
  allowCustom: boolean;
  startStyleId: string;
  startGraphic: GraphicChoice;
  startOccasion: OccasionId | null;
}) {
  const [portal, setPortal] = useState(false);
  const [step, advance] = useState<"design" | "card" | "inside">("design");
  const [parts, setParts] = useState({ to: "", body: "", from: "" });
  const [notice, say] = useState<string | null>(null);
  const [fill, setFill] = useState("Candy");
  const [qr, setQr] = useState<"front"|"inside"|null>(null);
  const [styleId, setStyleId] = useState(startStyleId);
  const [graphic, setGraphic] = useState<GraphicChoice>(startGraphic);
  const [occasion, setOccasion] = useState<OccasionId | null>(startOccasion);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [editor, setEditor] = useState<{ retry: boolean; text: string | null } | null>(null);
  // "Use this piñata" was pressed while a design made here was still saving.
  const [wanted, setWanted] = useState(false);
  // The pick last sent to the framing page, or null (none yet, or let go again).
  const [sent, setSent] = useState<EmbedSent | null>(null);
  const seq = useRef(0);
  const [framed, setFramed] = useState(true);
  const parentOrigin = useRef<string | null>(null);
  // Who framed this page (Paper, the corporate portal), in its own words.
  const [words, setWords] = useState(() => embedParentWords(null));
  const libraryScroll = useRef(0);
  // Re-render when a print upload changes state (saving / failed / saved).
  useSyncExternalStore(subscribeDesignSaves, designSavesVersion, () => 0);

  const style = useMemo(
    () => styles.find((s) => s.id === styleId) ?? styles[0],
    [styles, styleId],
  );

  const post = useCallback(
    (message: unknown) => {
      if (window.parent === window) return;
      // A message addressed to an origin the parent isn't is simply not
      // delivered, so before the parent has spoken it goes to each of them.
      const targets = parentOrigin.current ? [parentOrigin.current] : parents;
      for (const origin of targets) window.parent.postMessage(message, origin);
    },
    [parents],
  );

  useEffect(() => {
    if (window.parent === window) {
      setFramed(false);
      return;
    }
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== window.parent) return;
      // The framing page's answer to "ready" says which origin it is.
      if (readInit(ev.origin, ev.data, parents)) {
        parentOrigin.current = ev.origin;
        if ((ev.origin === "https://my.betterthanaletter.com" || ev.origin === "http://localhost:3007") && ev.data.mode === "product-v1") {
          setPortal(true);
          setQr(ev.data.placement === "front" || ev.data.placement === "inside" ? ev.data.placement : null);
        }
        setWords(embedParentWords(ev.origin));
      }
      // What it did with a pick: only the answer about the latest one counts.
      const held = readHeld(ev.origin, ev.data, parents);
      if (held) {
        parentOrigin.current = ev.origin;
        setWords(embedParentWords(ev.origin));
        setSent((s) => embedSentAfterHeld(s, held));
      }
    };
    window.addEventListener("message", onMessage);
    for (const origin of parents) window.parent.postMessage({...embedMessage("ready"),productMode:"product-v1"}, origin);
    return () => window.removeEventListener("message", onMessage);
  }, [parents]);

  /* --- a design made here: its print file is staged in the background --------- */

  const customJob =
    graphic.type === "custom" ? designSaveState(designKey(graphic.design)) : null;
  const landed = customJob?.status === "saved" ? customJob.assets : null;
  useEffect(() => {
    if (!landed) return;
    setGraphic((g) =>
      g.type === "custom" && !(g.art && g.artSha256) ? { ...g, ...landed } : g,
    );
  }, [landed]);
  const reported = embedGraphicFor(graphic);
  const saving = graphic.type === "custom" && !reported && customJob?.status !== "failed";
  const failed = graphic.type === "custom" && !reported && customJob?.status === "failed";

  const send = useCallback(() => {
    const picked = embedGraphicFor(graphic);
    if (!picked || !style) return;
    const preview = graphic.type === "custom" ? graphic.preview || null : previewArt(graphic, 720);
    seq.current += 1;
    post(
      { ...embedChoiceMessage({
        style: { id: style.id, name: style.name },
        graphic: picked,
        messageCard: messageCardFor(graphic),
        preview,
        // the box it is showing on, so Paper can keep showing it there
        box: embedBoxFor(style),
        seq: seq.current,
      }), ...(portal ? { product: { message: composeMessage(parts), fill: fill === "Candy" ? "filled" : "empty", placement: qr } } : {}) },
    );
    setWanted(false);
    setSent({ key: embedPickKey(style.id, graphic), seq: seq.current, held: "sent" });
  }, [graphic, post, style, portal, parts, fill, qr]);

  // Pressed while saving: it goes the moment the print file is staged.
  useEffect(() => {
    if (wanted && reported) send();
  }, [wanted, reported, send]);

  const use = () => {
    if (reported) send();
    else setWanted(true);
  };

  // The framing page is told how what is showing stands against what it was
  // sent, so it can ask before using a pick that is no longer on screen.
  const nowKey = style ? embedPickKey(style.id, graphic) : "";
  const pickState = embedPickState({
    sentKey: sent?.key ?? null,
    nowKey,
    waiting: wanted && saving,
    editing: editor !== null,
  });
  useEffect(() => {
    post(embedPickStateMessage(pickState));
  }, [pickState, post]);

  /* --- choices (as the journey makes them) -------------------------------------- */

  const wearable = (id: string) => {
    if (graphic.type !== "hub") return true;
    const rec = hubGraphics.find((h) => h.design === graphic.design);
    return !rec || rec.bodyStyles === "all" || rec.bodyStyles.includes(id);
  };

  // The next/previous style in the body sheet's order (everyday first, then
  // occasions), skipping any this design isn't offered on; wraps around.
  const orderedStyles = [
    ...styles.filter((b) => bodyGroup(b.id) === "everyday"),
    ...styles.filter((b) => bodyGroup(b.id) === "occasions"),
  ].filter((b) => b.id === styleId || wearable(b.id));
  const swipeStyle = (dir: 1 | -1) => {
    const ordered = orderedStyles;
    if (ordered.length < 2) return;
    const at = ordered.findIndex((b) => b.id === styleId);
    const next = ordered[(at + dir + ordered.length) % ordered.length];
    if (next && next.id !== styleId) setStyleId(next.id);
  };

  const pick = (g: GraphicChoice) => {
    setGraphic(g);
    setWanted(false);
  };

  const closeLibrary = () => {
    setSheet(null);
    // the library restores ITS scroll on the page behind; put ours back
    requestAnimationFrame(() => window.scrollTo(0, libraryScroll.current));
  };

  const onEditorSave = (design: DesignDocument, preview: string, assets: DesignAssets) => {
    pick({
      type: "custom",
      // stamp the CURRENT body (it can change while the editor is open)
      design: { ...design, bodyStyleId: styleId },
      preview,
      art: assets.art,
      designUrl: assets.designUrl,
      artSha256: assets.artSha256,
    });
    setEditor(null);
  };

  // The background print upload finished while the editor was still open.
  const onEditorAssets = (assets: DesignAssets, docJson: string) => {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(docJson);
    } catch {
      return;
    }
    setGraphic((g) =>
      g.type === "custom" &&
      JSON.stringify({ ...doc, bodyStyleId: g.design.bodyStyleId }) === JSON.stringify(g.design)
        ? { ...g, ...assets }
        : g,
    );
  };

  useEffect(() => { if (portal) window.scrollTo(0, 0); }, [portal, step]);
  if (!style) return null;
  const preview = qr ? { ...defaultSticker(), videoUrl: "", link: "", codeId: "", placement: qr, svg: '<svg data-btal-draft="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges"><path fill="#ffffff" d="M0 0h29v29H0z"/><path stroke="#000000" d="M4 4.5h7m7 0h7M4 5.5h1m5 0h1m2 0h1m1 0h2m1 0h1m5 0h1M4 6.5h1m1 0h3m1 0h1m1 0h2m2 0h1m1 0h1m1 0h3m1 0h1M4 7.5h1m1 0h3m1 0h1m1 0h1m1 0h1m3 0h1m1 0h3m1 0h1M4 8.5h1m1 0h3m1 0h1m1 0h2m1 0h2m1 0h1m1 0h3m1 0h1M4 9.5h1m5 0h1m1 0h2m2 0h1m1 0h1m5 0h1M4 10.5h7m1 0h1m1 0h1m1 0h1m1 0h7M12 11.5h1m2 0h2M4 12.5h1m1 0h5m3 0h1m1 0h1m1 0h5M8 13.5h2m1 0h2m1 0h1m1 0h1m5 0h1M5 14.5h2m1 0h1m1 0h2m1 0h3m2 0h1m2 0h1m1 0h2M4 15.5h1m1 0h3m3 0h2m3 0h2M4 16.5h3m3 0h1m1 0h2m1 0h1m1 0h1M12 17.5h1m1 0h1m1 0h1m1 0h2m1 0h1m2 0h1M4 18.5h7m3 0h1m1 0h2m1 0h3m2 0h1M4 19.5h1m5 0h1m1 0h3m1 0h1m1 0h1M4 20.5h1m1 0h3m1 0h1m1 0h2m1 0h4m1 0h3m1 0h1M4 21.5h1m1 0h3m1 0h1m1 0h2m2 0h1m2 0h2M4 22.5h1m1 0h3m1 0h1m1 0h1m2 0h2m1 0h1m2 0h1M4 23.5h1m5 0h1m2 0h1m2 0h1m2 0h4m1 0h1M4 24.5h7m1 0h1m1 0h1m1 0h2"/></svg>' } : null;
  const next = () => {
    if (step === "design") advance("card");
    else if (step === "card") {
      if (!parts.body.trim()) return say("Write a message first.");
      say(null);
      advance("inside");
    } else if (reported && (!isSent || refused)) send();
  };


  // No header here, so nothing for the pinned Stage to sit under.
  const frame = { "--pg-header-h": "0px" } as CSSProperties;

  // The pick on screen is the one that was sent — or has been changed since.
  const isSent = sent !== null && sent.key === nowKey;
  const changedSinceSent = sent !== null && !isSent;
  // Paper answered that it could not take it (its own page says why).
  const refused = isSent && sent.held === "failed";
  const caption = step === "design" ? "Next: your message" : step === "card" ? "Next: treats" : isSent && !refused ? "Saving…" : "Save product";

  return (
    <main className={f.flow} style={frame}>
      {editor ? (
        <EditorView
          style={style}
          graphic={graphic}
          retry={editor.retry}
          startText={editor.text}
          onClose={() => setEditor(null)}
          onSave={onEditorSave}
          onAssets={onEditorAssets}
        />
      ) : (
        <div className={f.layout}>
          <div className={f.stageCol}>
            <div className={f.stagePin} data-step={step}>
              <Stage
                step={step}
                style={style}
                graphic={graphic}
                message={composeMessage(parts)}
                video={preview}
                filling={step === "inside" ? fill : null}
                box={box}
                onSwipe={step === "design" ? swipeStyle : undefined}
                onZoom={step === "design" ? () => setSheet({ kind: "zoom" }) : undefined}
              />
              {step === "design" && <PinataStrip
                styles={orderedStyles}
                current={style.id}
                onPick={(b) => setStyleId(b.id)}
                onOpen={() => setSheet({ kind: "body" })}
              />}
            </div>
          </div>

          <div className={f.panel}>
            <div className={f.panelBody}>
              {!framed && (
                <div style={{ marginBottom: 12 }}>
                  <Callout tone="info">
                    This is the page staff open from Paper to start a sample. Opened on its own it
                    works the same, but the pick isn&apos;t sent anywhere.
                  </Callout>
                </div>
              )}
              {step !== "design" && <Button variant="secondary" size="sm" onClick={() => advance(step === "inside" ? "card" : "design")}>← Back</Button>}
              {step === "card" ? <>
                <StepCard portalDraft parts={parts} occasion={occasion} startersOverlay notice={notice} onNotice={say} onParts={(v) => { setParts(v); say(null); }} />
                <Button variant="secondary" onClick={() => post({ ...embedMessage("ready"), type: "product-qr" })}>
                  {qr ? "Change QR code" : "Add a QR code"}
                </Button>
                {qr && <p>Preview only · {qr === "front" ? "Front" : "Back (inside flap)"}</p>}
              </> : step === "inside" ?
                <StepInside fillings={["Candy", "Empty"].map(label => ({ id: label.toLowerCase(), label, priceCents: 0, blurb: "", imageUrl: null, addons: "none" as const }))}
                  addons={[]} filling={fill} selectedAddons={[]} onFilling={item => setFill(item.label)} onAddon={() => {}} notice={null} allIn />
              : <StepDesign
                graphic={graphic}
                style={style}
                occasion={occasion}
                strips={strips}
                hubStrip={hubStrip}
                hubGraphics={hubGraphics}
                hubCategories={hubCategories}
                // a sample is not sold: no upcharge badges
                tiered={false}
                pricing={pricing}
                libraryCount={libraryCount}
                allowCustom={allowCustom}
                classic={library !== "none"}
                makeOwnFirst
                onOccasion={setOccasion}
                onPick={pick}
                onSeeAll={(occ) => {
                  libraryScroll.current = window.scrollY;
                  setSheet({ kind: "library", occasion: occ });
                }}
                onSearch={() => {
                  libraryScroll.current = window.scrollY;
                  setSheet({ kind: "library", occasion: null, search: true });
                }}
                onLibraryIntent={() => void loadLibrary()}
                onMakeOwn={() => setEditor({ retry: false, text: null })}
              />}
            </div>
            <ActionBar
              thumb={
                <BoxThumb
                  boxImageUrl={style.boxImageUrl}
                  logoZone={style.logoZone}
                  graphic={graphic}
                  size={40}
                />
              }
              main={style.name}
              sub={designName(graphic)}
              cta={portal ? { label: caption, onClick: next, busy: step === "inside" && (saving || (isSent && !refused)) } : {
                // Opened on its own nothing is sent, so the button does not say so.
                label:
                  isSent && !refused ? (framed ? words.sent : "Picked ✓") : "Use this piñata",
                short: isSent && !refused ? (framed ? words.sentShort : "Picked ✓") : "Use this",
                onClick: use,
                busy: wanted && saving,
                notReady: failed,
              }}
              notice={
                failed && graphic.type === "custom" ? (
                  <Callout tone="error" role="alert">
                    Your design didn&apos;t finish saving. Check the connection and{" "}
                    <button
                      type="button"
                      onClick={() => void saveDesignArt(graphic.design)}
                      style={{ font: "inherit", textDecoration: "underline" }}
                    >
                      try again
                    </button>{" "}
                    — nothing you made is lost.
                  </Callout>
                ) : wanted && saving ? (
                  <Callout tone="info" role="status">
                    Saving your design at print size… it is sent the moment it is ready.
                  </Callout>
                ) : portal && refused ? <Callout tone="error">Could not save. Check the portal and retry.</Callout> : portal ? null : refused ? (
                  <Callout tone="error" role="alert">
                    {cap(words.app)} could not take this pick — the page around this one says why. Press
                    &ldquo;Use this piñata&rdquo; to send it again.
                  </Callout>
                ) : isSent ? (
                  <Callout tone="success" role="status">
                    {framed
                      ? `Sent to ${words.app}: ${style.name} · ${designName(graphic)}. To change it, pick another piñata or design here and press the button again.`
                      : `Picked: ${style.name} · ${designName(graphic)}. Nothing was sent anywhere, because this page isn't open inside Paper.`}
                  </Callout>
                ) : changedSinceSent && framed ? (
                  <Callout tone="warning" role="status">
                    This is not what was sent to {words.app}. Press &ldquo;Use this piñata&rdquo; to send this
                    one instead.
                  </Callout>
                ) : null
              }
            />
          </div>
        </div>
      )}

      <BodySheet
        open={sheet?.kind === "body"}
        onClose={() => setSheet(null)}
        styles={styles}
        current={style.id}
        wearable={wearable}
        onPick={(b) => setStyleId(b.id)}
      />
      <ZoomSheet
        open={sheet?.kind === "zoom"}
        onClose={() => setSheet(null)}
        graphic={graphic}
        name={designName(graphic)}
      />
      <LibrarySheet
        open={sheet?.kind === "library"}
        onClose={closeLibrary}
        restrict={library === "all" ? null : library}
        hubGraphics={hubGraphics}
        hubCategories={hubCategories}
        styleId={style.id}
        onPick={(g) => {
          if (!sameGraphic(g, graphic)) {
            pick(g);
            // The chip follows the design, as in the journey.
            if (g.type === "shopify") {
              const occ = occasionForPick(
                g.design,
                g.title,
                strips.map((s) => s.id),
              );
              if (occ && occ !== occasion) setOccasion(occ);
            }
          }
          closeLibrary();
        }}
        title={
          sheet?.kind === "library" && sheet.search
            ? "Search designs"
            : sheet?.kind === "library" && sheet.occasion
              ? `${occasionDef(sheet.occasion).label} designs`
              : "All designs"
        }
        initialView={sheet?.kind === "library" ? libraryViewFor(sheet.occasion) : undefined}
        autoFocusSearch={sheet?.kind === "library" && !!sheet.search}
        onMakeOwn={
          allowCustom
            ? (text) => {
                setSheet(null);
                setEditor({
                  retry: false,
                  text: text?.trim() ? text.trim().replace(/\s+/g, " ").slice(0, 60) : null,
                });
              }
            : undefined
        }
      />
    </main>
  );
}
