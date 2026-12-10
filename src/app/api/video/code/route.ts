import { NextResponse } from "next/server";
import { head } from "@vercel/blob";
import { codeSvg, createVideoCode, QrPlatformError, videoConfig } from "@/lib/qr-platform";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { isVideoUrl, VIDEO_MAX_BYTES } from "@/lib/video";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Makes the QR code for a video that was just uploaded. The browser sends
 * only the video's address; the QR platform's key stays here.
 *
 * Refused unless the address is a real video in OUR builder-video/ folder
 * (checked against the store itself), so this can't be used to mint codes
 * that point anywhere else. Removing or replacing a video never changes a
 * code that exists — a replaced video gets a new code — so nothing a browser
 * does here can touch a code that is already printed on a paid order.
 */
export async function POST(request: Request) {
  if (!videoConfig().enabled) {
    return NextResponse.json({ error: "Video messages aren't available." }, { status: 404 });
  }
  if (!rateLimit(`video-code:${clientIp(request)}`, 8, 10 * 60_000)) {
    return NextResponse.json(
      { error: "Too many videos in a row — give it a few minutes and try again." },
      { status: 429 },
    );
  }

  let body: { videoUrl?: unknown; fromName?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  const videoUrl = body.videoUrl;
  if (!isVideoUrl(videoUrl)) {
    return NextResponse.json({ error: "That isn't a video uploaded here." }, { status: 400 });
  }

  try {
    const blob = await head(videoUrl);
    if (!blob.contentType.startsWith("video/") || blob.size > VIDEO_MAX_BYTES || blob.size === 0) {
      return NextResponse.json({ error: "That upload isn't a usable video." }, { status: 400 });
    }
  } catch {
    return NextResponse.json(
      { error: "We couldn't find that video — try adding it again." },
      { status: 400 },
    );
  }

  try {
    const code = await createVideoCode({
      videoUrl,
      fromName: typeof body.fromName === "string" ? body.fromName : undefined,
    });
    const svg = await codeSvg(code);
    return NextResponse.json({ codeId: code.id, link: code.qrContent, svg });
  } catch (e) {
    const status = e instanceof QrPlatformError ? e.status : 500;
    console.error(`video/code: ${status} ${e instanceof Error ? e.message : String(e)}`);
    return NextResponse.json(
      { error: "We couldn't make the code for your video just now — try again in a moment." },
      { status: status === 429 ? 429 : 502 },
    );
  }
}
