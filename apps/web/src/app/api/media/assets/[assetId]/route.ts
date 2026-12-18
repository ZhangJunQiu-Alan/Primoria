import { NextResponse } from "next/server";
import { getOptionalAuthUser } from "@/lib/auth/guard";
import { hasDatabaseUrl } from "@/lib/db/client";
import { getMediaAsset, readMediaAssetBytes } from "@/lib/ai/media/media-assets";
import { withRequestBudget } from "@/lib/runtime/request-budget";
import { byteStream } from "@/lib/http/byte-stream";

// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Serves cached media bytes for `image` blocks. Global assets (owner_id NULL)
// are public and immutably cacheable. Owner-scoped assets require the matching
// user on every use: the browser keeps them privately but revalidates (the
// asset id is the ETag, bytes never change), so after an account switch on a
// shared browser the new account gets 404, not the cached image.
async function handleGet(request: Request, context: { params: Promise<{ assetId: string }> }) {
  try {
    const { assetId } = await context.params;
    if (!hasDatabaseUrl()) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const { denied, user } = await getOptionalAuthUser("media-asset");
    if (denied) return denied;

    const asset = await getMediaAsset(assetId);
    if (!asset) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    if (asset.ownerId) {
      if (!user || user.id !== asset.ownerId) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    if (asset.ownerId) {
      const etag = `"${asset.id}"`;
      const headers = { "Cache-Control": "private, no-cache", ETag: etag };
      if (request.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers });
      const body = await readMediaAssetBytes(asset);
      return new NextResponse(byteStream(body), { status: 200, headers: { "Content-Type": asset.mimeType, ...headers } });
    }

    const body = await readMediaAssetBytes(asset);
    return new NextResponse(byteStream(body), {
      status: 200,
      headers: {
        "Content-Type": asset.mimeType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch (error) {
    console.error("[media/assets]", error);
    return NextResponse.json({ error: "Failed to load media asset" }, { status: 500 });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const GET = withRequestBudget(handleGet);
