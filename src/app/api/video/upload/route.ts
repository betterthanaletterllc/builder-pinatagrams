import { NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { videoConfig } from "@/lib/qr-platform";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { VIDEO_MAX_BYTES, VIDEO_PREFIX, VIDEO_TYPES } from "@/lib/video";

export const runtime = "nodejs";

/**
 * Token endpoint for a video message's upload, straight from the browser to
 * Blob (a phone video is far over what a serverless request body may carry).
 * Same shape as /api/art/upload, with its own folder, types, size cap and a
 * tighter rate limit. The file name gets a random suffix, so the address
 * can't be guessed. Off (404) unless video messages are switched on.
 */
export async function POST(request: Request) {
  if (!videoConfig().enabled) {
    return NextResponse.json({ error: "Video messages aren't available." }, { status: 404 });
  }
  // A person adds one video, maybe replaces it once or twice.
  if (!rateLimit(`video-upload:${clientIp(request)}`, 8, 10 * 60_000)) {
    return NextResponse.json(
      { error: "Too many videos in a row — give it a few minutes and try again." },
      { status: 429 },
    );
  }

  const body = (await request.json()) as HandleUploadBody;
  try {
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.startsWith(VIDEO_PREFIX)) {
          throw new Error(`Videos must live under ${VIDEO_PREFIX}.`);
        }
        return {
          allowedContentTypes: [...VIDEO_TYPES],
          maximumSizeInBytes: VIDEO_MAX_BYTES,
          addRandomSuffix: true,
        };
      },
      // Runs only on deployed environments — nothing depends on it.
      onUploadCompleted: async () => {},
    });
    return NextResponse.json(jsonResponse);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Upload rejected." },
      { status: 400 },
    );
  }
}
