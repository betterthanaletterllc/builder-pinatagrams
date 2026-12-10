"use client";

import { useEffect, useId, useRef, useState } from "react";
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
import VideoSticker from "@/app/design/video-sticker";
import { makeVideoCode, readVideoSeconds, rememberVideoPoster, uploadVideo, videoPoster } from "@/lib/video-client";
import { Button, OptionCard } from "../ui/controls";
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
  onVideo,
  fromName,
  insideOffered,
  labelArt,
  labelStatus,
  onRetryLabel,
}: {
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
  const groupName = useId();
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
    setBusy({ stage: "checking" });
    const seconds = await readVideoSeconds(file);
    const problem = videoFileProblem(file, seconds);
    if (problem) {
      setBusy(null);
      setError(problem);
      trackV2("video_rejected", { reason: problem.slice(0, 60) });
      return;
    }
    const ctrl = new AbortController();
    abort.current = ctrl;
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
      // A replaced video keeps the spot and side the sender already chose.
      const pos: StickerPos = video ? { x: video.x, y: video.y, size: video.size } : defaultSticker();
      onVideo({
        videoUrl,
        ...code,
        placement: video?.placement === "inside" && insideOffered ? "inside" : "front",
        ...pos,
      });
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

  const place = (placement: VideoPlacement) => {
    if (!video || video.placement === placement) return;
    onVideo({ ...video, placement });
    trackV2("video_placement", { placement });
  };

  return (
    <div className={s.block}>
      <p className={s.eyebrow}>Video message · optional</p>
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
      ) : video ? (
        <div className={s.videoHave}>
          <video
            className={`${s.videoPlayer} ph-no-capture`}
            // "#t": browsers that will show a frame unasked show this one
            src={`${video.videoUrl}#t=0.001`}
            poster={poster?.url === video.videoUrl ? poster.src : undefined}
            controls
            playsInline
            preload="metadata"
          />
          <div className={s.videoActions}>
            <Button variant="secondary" size="sm" onClick={pick}>
              Replace
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                onVideo(null);
                trackV2("video_removed");
              }}
            >
              Remove
            </Button>
          </div>

          {insideOffered ? (
            <fieldset className={s.options}>
              <legend className={s.videoLegend}>Where should the code print?</legend>
              <OptionCard
                name={groupName}
                value="front"
                checked={video.placement === "front"}
                onChange={() => place("front")}
                title="On the front of the box"
                description="On the label, in the spot you choose."
              />
              <OptionCard
                name={groupName}
                value="inside"
                checked={video.placement === "inside"}
                onChange={() => place("inside")}
                title="Inside, with your message"
                description="On the card they read when the box opens."
              />
            </fieldset>
          ) : (
            <p className={s.small}>They scan a code on the front of the box to watch it.</p>
          )}

          {video.placement === "front" && labelArt && (
            // The label as it prints, code and all (the box above is shown
            // open on this step, so the front is out of sight). Tap to move.
            <button
              type="button"
              className={`${s.placeLabel} ${s.placePeek} ph-no-capture`}
              aria-label="Your label with the code on it. Move or resize the code."
              onClick={() => setPlacing(true)}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={labelArt} alt="" draggable={false} />
              <FrontTile video={video} />
            </button>
          )}
          {video.placement === "front" && (
            <div className={s.videoPlaceRow}>
              <Button variant="secondary" size="sm" disabled={!labelArt} onClick={() => setPlacing(true)}>
                Move or resize the code
              </Button>
              {labelStatus === "saving" && <span className={s.videoStatus}>Saving your label…</span>}
              {labelStatus === "saved" && <span className={s.videoStatus}>Label saved</span>}
            </div>
          )}
          {video.placement === "front" && labelStatus === "failed" && (
            <Callout tone="error" role="alert">
              The label with your code didn&apos;t save.{" "}
              <button type="button" className={s.linkBtn} onClick={onRetryLabel}>
                Try again
              </button>
            </Callout>
          )}
          <p className={s.small}>
            Anyone who scans the code can watch your video. We keep it for 13 months.
          </p>
          <VideoPlace
            open={placing}
            onClose={() => setPlacing(false)}
            labelArt={labelArt}
            svg={video.svg}
            value={video}
            onDone={(p) => {
              onVideo({ ...video, ...p });
              trackV2("video_code_moved", { size_in: Math.round(p.size * 80) / 10 });
            }}
          />
        </div>
      ) : (
        <>
          <Button variant="secondary" block onClick={pick}>
            Add a video message
          </Button>
          <p className={s.small}>
            Record one or pick one from your phone, up to 2 minutes. It prints as a QR code they
            scan to watch.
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
  );
}
