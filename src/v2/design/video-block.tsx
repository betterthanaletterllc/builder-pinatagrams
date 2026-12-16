"use client";

import { useEffect, type ReactNode, useRef, useState } from "react";
import { trackV2 } from "../lib/analytics";
import {
  defaultSticker,
  stickerBox,
  VIDEO_ACCEPT,
  videoFileProblem,
  type StickerPos,
  type VideoMessage,
  type VideoPlacement,
} from "@/lib/video";
import BoxPreview from "@/app/design/box-preview";
import type { GraphicChoice } from "@/lib/flow";
import type { HubBodyStyle } from "@/lib/hub";
import type { BoxInterior } from "../lib/types";
import { messageCardFor } from "./stage";
import { Check, Pencil, ZoomIn } from "../ui/icons";
import VideoSticker from "@/app/design/video-sticker";
import {
  makeVideoCode,
  readVideoSeconds,
  rememberVideoPoster,
  uploadVideo,
  videoPoster,
} from "@/lib/video-client";
import { Button } from "../ui/controls";
import { Callout } from "../ui/feedback";
import VideoPlace from "./video-place";
import s from "./steps.module.css";

function FrontTile({ video }: { video: VideoMessage }) {
  const b = stickerBox(video);
  return (
    <span
      style={{
        position: "absolute",
        left: `${b.left * 100}%`,
        top: `${b.top * 100}%`,
        width: `${b.w * 100}%`,
        height: `${b.h * 100}%`,
      }}
    >
      <VideoSticker svg={video.svg} />
    </span>
  );
}

type Busy = { stage: "checking" } | { stage: "uploading"; fraction: number } | { stage: "coding" };

/**
 * Step 2's optional video message. The sender records a video or picks one
 * from their phone (the phone's own chooser offers both); it uploads, a QR
 * code is made for it, and they choose where that code prints: on the FRONT
 * label (and where on it), or INSIDE on the message card when that is
 * offered. Removing or replacing a video only changes this piñata — a code
 * that already exists is never touched from here.
 */
export default function VideoBlock({
  video,
  fields,
  style,
  graphic,
  box,
  message,
  onChoosing,
  onVideo,
  fromName,
  insideOffered,
  labelArt,
  labelStatus,
  onRetryLabel,
}: {
  fields: ReactNode;
  style: HubBodyStyle | null | undefined;
  graphic: GraphicChoice;
  box: BoxInterior | null;
  message: string;
  onChoosing: (active: boolean) => void;
  video: VideoMessage | null;
  onVideo: (v: VideoMessage | null) => void;
  /** The card's From line: shown on the page the code opens. */
  fromName: string;
  /** "Inside, with your message" is offered (Paper prints it). */
  insideOffered: boolean;
  /** The front graphic, for the placing screen. */
  labelArt: string | null;
  /** The label-with-code print file (front placement only). */
  labelStatus: "saving" | "saved" | "failed" | null;
  onRetryLabel: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [selection, setSelection] = useState<(StickerPos & { placement: VideoPlacement }) | null>(null);
  const [wide, setWide] = useState(false);
  const [writing, setWriting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const choosing = !!busy || !!selection;
  useEffect(() => {
    onChoosing(choosing);
    return () => onChoosing(false);
  }, [choosing, onChoosing]);
  const reveal = () => requestAnimationFrame(() => panel.current?.scrollIntoView({ block: "start" }));
  useEffect(() => () => abort.current?.abort(), []);

  // A still frame for the player: without one it is a black box until played.
  const videoUrl = video?.videoUrl ?? null;
  const [poster, setPoster] = useState<{ url: string; src: string } | null>(null);
  useEffect(() => {
    if (!videoUrl) return;
    let live = true;
    void videoPoster(videoUrl).then((src) => {
      if (live && src) setPoster({ url: videoUrl, src });
    });
    return () => {
      live = false;
    };
  }, [videoUrl]);

  const pick = () => {
    setError(null);
    fileRef.current?.click();
  };

  const onFile = async (file: File) => {
    setError(null);
    setPlaying(false);
    setBusy({ stage: "checking" });
    const ctrl = new AbortController();
    abort.current = ctrl;
    const seconds = await readVideoSeconds(file);
    if (ctrl.signal.aborted) {
      setBusy(null);
      return;
    }
    const problem = videoFileProblem(file, seconds);
    if (problem) {
      setBusy(null);
      setError(problem);
      trackV2("video_rejected", { reason: problem.slice(0, 60) });
      return;
    }
    const t0 = Date.now();
    try {
      setBusy({ stage: "uploading", fraction: 0 });
      const videoUrl = await uploadVideo(file, {
        signal: ctrl.signal,
        onProgress: (fraction) => setBusy({ stage: "uploading", fraction }),
      });
      rememberVideoPoster(videoUrl, file);
      setBusy({ stage: "coding" });
      const code = await makeVideoCode(videoUrl, fromName, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const previous = selection ?? video;
      const pos = previous ? { x: previous.x, y: previous.y, size: previous.size } : defaultSticker();
      const placement = insideOffered && previous?.placement !== "front" ? "inside" : "front";
      // Keep the uploaded media in the draft. Preview edits stay local until confirmation.
      onVideo({ videoUrl, ...code, placement, ...pos });
      setSelection({ placement, ...pos });
      setDuration(seconds);
      setWide(false);
      setWriting(false);
      setPlacing(false);
      reveal();
      trackV2(video ? "video_replaced" : "video_added", {
        mb: Math.round(file.size / 1e5) / 10,
        seconds: seconds ? Math.round(seconds) : null,
        ms: Date.now() - t0,
      });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setError(
          e instanceof Error && /code for your video|Too many|isn't a video|couldn't find/i.test(e.message)
            ? e.message
            : "That video didn't upload — check your connection and try again.",
        );
        trackV2("video_failed", { reason: (e instanceof Error ? e.message : String(e)).slice(0, 80) });
      }
    } finally {
      abort.current = null;
      setBusy(null);
    }
  };

  const preview = video && selection ? { ...video, ...selection } : video;
  const inside = preview?.placement === "inside";
  const place = (placement: VideoPlacement) => {
    setSelection((cur) => cur && { ...cur, placement });
    setPlacing(false);
    setWriting(false);
  };
  const zone = inside ? box?.messageZone : style?.logoZone;
  // Fit the actual Hub print zone, including nonstandard box styles.
  const z = zone && zone.w > 0 && zone.h > 0 ? zone : { x: 0.25, y: 0.795, w: 0.5, h: 0.145 };
  const scale = Math.min(0.89 / z.w, 0.65 / (z.h * (inside ? 1.39 : 1)));
  const fallback = !inside && (!style?.boxImageUrl || !style.logoZone);
  const elapsed = duration && Number.isFinite(duration) ? Math.round(duration) : 0;

  return (
    <>
      {!video && fields}
      <div id="pg-video-placement" ref={panel} className={s.videoRoot}>
        {!video && <p className={s.eyebrow}>Video message · optional</p>}
        <input
          ref={fileRef}
          type="file"
          accept={VIDEO_ACCEPT}
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void onFile(f);
          }}
        />

        {busy ? (
          <div className={s.videoBusy} role="status" aria-live="polite">
            <p>
              {busy.stage === "checking"
                ? "Checking your video…"
                : busy.stage === "uploading"
                  ? `Uploading your video… ${Math.round(busy.fraction * 100)}%`
                  : "Making your code…"}
            </p>
            <progress
              max={1}
              value={busy.stage === "uploading" ? busy.fraction : busy.stage === "coding" ? 1 : undefined}
            />
            <Button variant="secondary" size="sm" onClick={() => abort.current?.abort()}>
              Cancel
            </Button>
          </div>
        ) : video && preview ? (
          <div className={s.videoHave}>
            <div className={s.receipt}>
              <button
                type="button"
                className={s.poster}
                aria-label={playing ? "Close video" : "Play video"}
                onClick={() => {
                  if (playing) player.current?.pause();
                  else void player.current?.play().catch(() => {});
                  setPlaying(!playing);
                }}
              >
                {poster?.url === video.videoUrl && (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img alt="" className="ph-no-capture" src={poster.src} />
                )}
                <span aria-hidden="true">{playing ? "×" : "▶"}</span>
              </button>
              <div className={s.receiptText}>
                <strong role="status">✓ Video added</strong>
                {elapsed > 0 && (
                  <small>
                    {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
                  </small>
                )}
              </div>
              <Button variant="secondary" size="sm" disabled={placing} onClick={pick}>
                Replace
              </Button>
              <button
                className={s.removeVideo}
                type="button"
                aria-label="Remove video"
                title="Remove video"
                onClick={() => {
                  setSelection(null);
                  setPlaying(false);
                  setPlacing(false);
                  setWriting(false);
                  setError(null);
                  onVideo(null);
                  trackV2("video_removed");
                }}
              >
                ×
              </button>
            </div>
            <div hidden={!playing}>
              <video
                ref={player}
                key={video.videoUrl}
                className={`${s.videoPlayer} ph-no-capture`}
                src={video.videoUrl}
                poster={poster?.url === video.videoUrl ? poster.src : undefined}
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
                controls
                playsInline
                preload="metadata"
              />
            </div>
            <div className={s.placement}>
              {selection ? (
                insideOffered ? (
                  <fieldset disabled={placing} className={s.sides}>
                    <legend className={s.videoLegend}>Where should the QR code go?</legend>
                    {(["front", "inside"] as const).map((side) => (
                      <button
                        type="button"
                        key={side}
                        aria-pressed={selection.placement === side}
                        onClick={() => place(side)}
                      >
                        {selection.placement === side && <Check size={16} />}
                        {side === "front" ? "Box front" : "Inside flap"}
                      </button>
                    ))}
                  </fieldset>
                ) : (
                  <p className={s.videoLegend}>QR code on the box front</p>
                )
              ) : (
                <p role="status" className={s.confirmed}>
                  ✓ Video on {inside ? "inside flap" : "box front"}
                </p>
              )}
              {placing && selection && labelArt ? (
                <VideoPlace
                  labelArt={labelArt}
                  svg={video.svg}
                  value={selection}
                  onDone={(pos) => {
                    setSelection({ ...selection, ...pos });
                    setPlacing(false);
                    trackV2("video_code_moved", { size_in: Math.round(pos.size * 80) / 10 });
                  }}
                />
              ) : (
                <>
                  {fallback && labelArt ? (
                    <div className={`${s.placeLabel} ph-no-capture`}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={labelArt} alt="Your label" />
                      <FrontTile video={preview} />
                    </div>
                  ) : (
                    <div className={s.scene} data-ph-mask>
                      <div
                        style={
                          wide
                            ? {
                                width: inside ? "53.29%" : "74.07%",
                                margin: "auto",
                              }
                            : {
                                position: "absolute",
                                width: scale * 100 + "%",
                                left: "50%",
                                top: "57%",
                                transform: `translate(${-(z.x + z.w / 2) * 100}%, ${-(z.y + z.h / 2) * 100}%)`,
                              }
                        }
                      >
                        <BoxPreview
                          variant="bare"
                          mode={inside ? "open" : "closed"}
                          styleName={style?.name ?? "Piñata"}
                          boxImageUrl={style?.boxImageUrl ?? null}
                          logoZone={style?.logoZone ?? null}
                          artUrl={labelArt}
                          message={message}
                          filling={null}
                          deliveryDate={null}
                          interiorUrl={box?.interiorUrl}
                          messageZone={box?.messageZone}
                          messageCard={messageCardFor(graphic)}
                          messagePadding={box?.messageCardPadding}
                          pinataSrc={style?.cutoutUrl ?? (style ? `/pinatas/${style.id}.png` : null)}
                          pinataFallback={style?.imageUrl}
                          pinataZone={style?.pinataZone}
                          frontCode={inside ? null : preview}
                          insideCode={inside ? preview : null}
                        />
                      </div>
                    </div>
                  )}
                  <div className={s.videoTools}>
                    {!fallback && (
                      <button type="button" aria-pressed={wide} onClick={() => setWide(!wide)}>
                        <ZoomIn size={17} />
                        {wide ? "Close-up" : "Full view"}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!!selection && !inside && !labelArt}
                      onClick={() => {
                        setWide(false);
                        if (!selection) {
                          const { placement, x, y, size } = video;
                          setSelection({ placement, x, y, size });
                          reveal();
                        } else if (inside) {
                          if (!writing)
                            requestAnimationFrame(() => document.getElementById("pg-message")?.focus());
                          setWriting(!writing);
                        } else setPlacing(true);
                      }}
                    >
                      <Pencil size={17} />
                      {!selection
                        ? "Change placement"
                        : inside
                          ? writing
                            ? "Done editing"
                            : "Edit message"
                          : "Move QR code"}
                    </button>
                  </div>
                </>
              )}
            </div>
            {!selection && !inside && labelStatus === "saving" && (
              <span role="status" className={s.videoStatus}>
                Saving your label…
              </span>
            )}
            {!selection && !inside && labelStatus === "failed" && (
              <Callout tone="error" role="alert">
                The label with your code didn&apos;t save.{" "}
                <button type="button" className={s.linkBtn} onClick={onRetryLabel}>
                  Try again
                </button>
              </Callout>
            )}
            {(!selection || writing) && fields}
            {selection && !placing && (
              <Button
                block
                onClick={() => {
                  onVideo({ ...video, ...selection });
                  trackV2("video_placement", { placement: selection.placement });
                  setSelection(null);
                  setWriting(false);
                  setWide(false);
                  reveal();
                }}
              >
                {inside ? "Use inside flap" : "Use box front"}
              </Button>
            )}
          </div>
        ) : (
          <>
            <Button variant="secondary" block onClick={pick}>
              Add a video message
            </Button>
            <p className={s.small}>
              Record one or pick one from your phone, up to 2 minutes. It prints as a QR code they scan to
              watch.
            </p>
          </>
        )}

        {error && (
          <div style={{ marginTop: 12 }}>
            <Callout tone="error" role="alert">
              {error}
            </Callout>
          </div>
        )}
      </div>
    </>
  );
}
