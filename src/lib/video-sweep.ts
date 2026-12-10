import "server-only";
import { del, list } from "@vercel/blob";
import { listCodes, updateCode } from "./qr-platform";
import { isVideoUrl, VIDEO_PREFIX } from "./video";

/**
 * Video messages are kept 13 months from upload (a gift ordered far ahead
 * still plays a year after it lands), then removed in two steps: the code
 * stops offering the video and says the message has ended, and the file is
 * deleted. The code goes first — a code is never left pointing at a file
 * that is gone. A code that never became an order ages out the same way.
 */
export const VIDEO_RETENTION_DAYS = 400;

export async function sweepVideos(): Promise<{ ended: number; deleted: number; error?: string }> {
  const cutoff = Date.now() - VIDEO_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let ended = 0;
  let deleted = 0;
  try {
    // 1. Old codes (the QR platform is the record of which video a code
    //    opens): repoint, then delete that video.
    let cursor: string | null = null;
    do {
      const page = await listCodes(cursor);
      for (const code of page.data) {
        const url = code.destination?.video?.url;
        const made = Date.parse(code.createdAt);
        if (!isVideoUrl(url) || !Number.isFinite(made) || made >= cutoff) continue;
        await updateCode(code.id, {
          destination: {
            type: "personal",
            headline: "This video message has ended",
            message: "Video messages are kept for 13 months. This one is no longer available.",
          },
        });
        ended++;
        await del(url);
        deleted++;
      }
      cursor = page.nextCursor;
    } while (cursor);
    // 2. Old files no code opens any more (an upload whose code was never
    //    made, or one handled above on an earlier run).
    let blobCursor: string | undefined;
    do {
      const page = await list({ prefix: VIDEO_PREFIX, cursor: blobCursor, limit: 1000 });
      const old = page.blobs.filter((b) => new Date(b.uploadedAt).getTime() < cutoff);
      if (old.length > 0) {
        await del(old.map((b) => b.url));
        deleted += old.length;
      }
      blobCursor = page.hasMore ? page.cursor : undefined;
    } while (blobCursor);
    return { ended, deleted };
  } catch (e) {
    // Never let a QR-platform hiccup stop the art sweep's own answer; what
    // wasn't handled today is handled tomorrow.
    const error = e instanceof Error ? e.message : String(e);
    console.error(`cleanup-art: video sweep stopped: ${error}`);
    return { ended, deleted, error };
  }
}
