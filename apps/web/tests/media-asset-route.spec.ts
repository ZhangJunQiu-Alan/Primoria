import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  getOptionalAuthUser: vi.fn(),
  getMediaAsset: vi.fn(),
  readMediaAssetBytes: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ getOptionalAuthUser: state.getOptionalAuthUser }));
vi.mock("@/lib/db/client", () => ({ hasDatabaseUrl: () => true }));
vi.mock("@/lib/ai/media/media-assets", () => ({
  getMediaAsset: state.getMediaAsset,
  readMediaAssetBytes: state.readMediaAssetBytes,
}));

const asset = (id: string, ownerId: string | null) => ({ id, ownerId, mimeType: "image/png" });

function get(id: string, ifNoneMatch?: string) {
  return new Request(`http://primoria.test/api/media/assets/${id}`, { headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : {} });
}

beforeEach(() => {
  vi.resetAllMocks();
  state.getMediaAsset.mockImplementation(async (id: string) =>
    id === "asset_private" ? asset(id, "u1") : id === "asset_global" ? asset(id, null) : null,
  );
  state.readMediaAssetBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
});

describe("media asset route", () => {
  it("serves a private image only to its owner and makes the browser revalidate it", async () => {
    const { GET } = await import("@/app/api/media/assets/[assetId]/route");
    state.getOptionalAuthUser.mockResolvedValue({ denied: null, user: { id: "u1" } });
    const first = await GET(get("asset_private"), { params: Promise.resolve({ assetId: "asset_private" }) });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const etag = first.headers.get("etag")!;
    expect(etag).toBe('"asset_private"');
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    // The owner's revalidation is answered without the bytes.
    state.readMediaAssetBytes.mockClear();
    const again = await GET(get("asset_private", etag), { params: Promise.resolve({ assetId: "asset_private" }) });
    expect(again.status).toBe(304);
    expect(state.readMediaAssetBytes).not.toHaveBeenCalled();

    // Another account on the same browser revalidates too, and is refused.
    state.getOptionalAuthUser.mockResolvedValue({ denied: null, user: { id: "u2" } });
    const other = await GET(get("asset_private", etag), { params: Promise.resolve({ assetId: "asset_private" }) });
    expect(other.status).toBe(404);
    state.getOptionalAuthUser.mockResolvedValue({ denied: null, user: null });
    const signedOut = await GET(get("asset_private", etag), { params: Promise.resolve({ assetId: "asset_private" }) });
    expect(signedOut.status).toBe(404);
  });

  it("keeps global images publicly and immutably cacheable", async () => {
    const { GET } = await import("@/app/api/media/assets/[assetId]/route");
    state.getOptionalAuthUser.mockResolvedValue({ denied: null, user: null });
    const response = await GET(get("asset_global"), { params: Promise.resolve({ assetId: "asset_global" }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });
});
