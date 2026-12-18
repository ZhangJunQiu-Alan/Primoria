import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { mediaAssets, type MediaAssetRow } from "@/lib/db/schema";
import { imageCacheKey, type ImageBrief, type ImageKind } from "./image-brief";
import { getMediaObjectStore, mediaObjectPath, type MediaObjectStore } from "./media-storage";
import { assertImageTextQuality } from "./image-text-quality";

/** Public URL a block references. Bytes are served by the media API, never
 * embedded in the block JSONB or React props. */
export function imageAssetUrl(assetId: string): string {
  return `/api/media/assets/${assetId}`;
}

function randomAssetId(): string {
  return `media_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/** Raw output of a generation call (provider-agnostic). */
export type GeneratedImage = {
  mimeType: string;
  dataBase64: string;
  model: string;
  width?: number | null;
  height?: number | null;
  /** Token usage for cost tracking, when the provider reports it. */
  usage?: { totalTokens?: number; imageTokens?: number };
};

/** Stored brief of a course cover. Covers are not lesson images: they never
 * pass through the concept-keyed lesson cache or its text-quality gate. */
export type CourseCoverBrief = {
  kind: "course_cover";
  courseTitle: string;
  styleVersion: string;
};

export type NewMediaAsset = {
  id: string;
  ownerId: string | null;
  cacheKey: string;
  provider: string;
  model: string;
  mimeType: string;
  /** Legacy in-row bytes; null when the bytes live in Storage. */
  dataBase64: string | null;
  storagePath: string | null;
  prompt: string;
  brief: ImageBrief | CourseCoverBrief;
  alt: string;
  caption: string;
  width: number | null;
  height: number | null;
  byteLength: number;
};

/** Cache + persistence boundary. Injectable so the resolve flow can be unit
 * tested against an in-memory store with no database. */
export interface MediaAssetStore {
  findByCacheKey(cacheKey: string): Promise<MediaAssetRow | null>;
  getById(assetId: string): Promise<MediaAssetRow | null>;
  insert(asset: NewMediaAsset): Promise<MediaAssetRow>;
}

export const dbMediaAssetStore: MediaAssetStore = {
  async findByCacheKey(cacheKey) {
    const rows = await getDb().select().from(mediaAssets).where(eq(mediaAssets.cacheKey, cacheKey)).limit(1);
    return rows[0] ?? null;
  },
  async getById(assetId) {
    const rows = await getDb().select().from(mediaAssets).where(eq(mediaAssets.id, assetId)).limit(1);
    return rows[0] ?? null;
  },
  async insert(asset) {
    // onConflictDoNothing absorbs a concurrent insert that already claimed this
    // cache_key; the caller re-reads by cacheKey to converge on one asset.
    const rows = await getDb().insert(mediaAssets).values(asset).onConflictDoNothing({ target: mediaAssets.cacheKey }).returning();
    if (rows[0]) return rows[0];
    const existing = await this.findByCacheKey(asset.cacheKey);
    if (!existing) throw new Error("media asset insert failed without a conflicting row");
    return existing;
  },
};

export async function getMediaAsset(assetId: string, store: MediaAssetStore = dbMediaAssetStore): Promise<MediaAssetRow | null> {
  return store.getById(assetId);
}

export type ResolveImageInput = {
  brief: ImageBrief;
  model: string;
  provider?: string;
  /** null → globally reusable asset; otherwise owner-scoped. */
  ownerId: string | null;
  /** With ownerId: the sources the picture was drawn from (a material
   * lesson's grounding key), so it is reused only while they stay the same. */
  cacheScope?: string | null;
  /** Called only on a cache miss. */
  generate: () => Promise<GeneratedImage>;
  /** Where new bytes go; defaults to the configured Supabase Storage bucket, and
   * null (no Storage configured) keeps them in Postgres. */
  objects?: MediaObjectStore | null;
};

export type ResolvedImageAsset = {
  assetId: string;
  imageUrl: string;
  mimeType: string;
  /** The asset's own text: on reuse these describe the cached picture, which can
   * differ from the requesting brief's wording. */
  alt: string;
  caption: string;
  prompt: string;
  imageKind: ImageKind;
  /** True when an existing cached asset satisfied the brief (no generation). */
  reused: boolean;
};

function storedImageKind(row: MediaAssetRow, fallback: ImageKind): ImageKind {
  const kind = (row.brief as Partial<ImageBrief> | null)?.imageKind;
  return kind ?? fallback;
}

/** Cache key of the asset row. Global assets use the brief key; an
 * owner-scoped asset is namespaced by its owner so a private picture can never
 * satisfy another learner's (or the global pool's) cache lookup, and by its
 * sources (cacheScope) when given, so a picture drawn from a deleted lecture
 * is not reused once the lesson's sources changed. */
export function mediaAssetCacheKey(brief: ImageBrief, ownerId: string | null, cacheScope?: string | null): string {
  const key = imageCacheKey(brief);
  if (!ownerId) return key;
  return cacheScope ? `owner:${ownerId}:src:${cacheScope}:${key}` : `owner:${ownerId}:${key}`;
}

/** Reuse-or-generate: identical briefs (by cacheKey) return the same asset and
 * never call `generate` twice. */
export async function resolveImageAsset(
  input: ResolveImageInput,
  store: MediaAssetStore = dbMediaAssetStore,
): Promise<ResolvedImageAsset> {
  const cacheKey = mediaAssetCacheKey(input.brief, input.ownerId, input.cacheScope);
  const cached = await store.findByCacheKey(cacheKey);
  if (cached) {
    return {
      assetId: cached.id,
      imageUrl: imageAssetUrl(cached.id),
      mimeType: cached.mimeType,
      alt: cached.alt,
      caption: cached.caption,
      prompt: cached.prompt,
      imageKind: storedImageKind(cached, input.brief.imageKind),
      reused: true,
    };
  }

  assertImageTextQuality(input.brief);
  const generated = await input.generate();
  const row = await storeGeneratedImage({
    cacheKey,
    ownerId: input.ownerId,
    provider: input.provider,
    model: input.model,
    generated,
    prompt: input.brief.prompt,
    brief: input.brief,
    alt: input.brief.alt,
    caption: input.brief.caption,
    objects: input.objects,
  }, store);
  return {
    assetId: row.id,
    imageUrl: imageAssetUrl(row.id),
    mimeType: row.mimeType,
    alt: row.alt,
    caption: row.caption,
    prompt: row.prompt,
    imageKind: storedImageKind(row, input.brief.imageKind),
    reused: false,
  };
}

export type StoreGeneratedImageInput = {
  cacheKey: string;
  ownerId: string | null;
  provider?: string;
  model: string;
  generated: GeneratedImage;
  prompt: string;
  brief: ImageBrief | CourseCoverBrief;
  alt: string;
  caption: string;
  objects?: MediaObjectStore | null;
};

/** Persists freshly generated bytes under a cache key. Concurrent writers of the
 * same key converge on one row (the loser's bytes stay unreferenced). */
export async function storeGeneratedImage(
  input: StoreGeneratedImageInput,
  store: MediaAssetStore = dbMediaAssetStore,
): Promise<MediaAssetRow> {
  const { generated } = input;
  const bytes = new Uint8Array(Buffer.from(generated.dataBase64, "base64"));
  const id = randomAssetId();
  const objects = input.objects === undefined ? getMediaObjectStore() : input.objects;
  // Upload before the row exists so a stored row never points at missing bytes.
  // A concurrent insert winning the cache key leaves one unreferenced object.
  let storagePath: string | null = null;
  if (objects) {
    storagePath = mediaObjectPath(id, generated.mimeType);
    await objects.put(storagePath, bytes, generated.mimeType);
  }
  return store.insert({
    id,
    ownerId: input.ownerId,
    cacheKey: input.cacheKey,
    provider: input.provider ?? "google",
    model: generated.model || input.model,
    mimeType: generated.mimeType,
    dataBase64: storagePath ? null : generated.dataBase64,
    storagePath,
    prompt: input.prompt,
    brief: input.brief,
    alt: input.alt,
    caption: input.caption,
    width: generated.width ?? null,
    height: generated.height ?? null,
    byteLength: bytes.byteLength,
  });
}

/** An asset's bytes, from Storage or (legacy rows) from the in-row copy. */
export async function readMediaAssetBytes(
  asset: Pick<MediaAssetRow, "storagePath" | "dataBase64">,
  objects: MediaObjectStore | null = getMediaObjectStore(),
): Promise<Uint8Array<ArrayBuffer>> {
  if (asset.storagePath) {
    if (!objects) throw new Error("media asset is stored in Supabase Storage, but Storage is not configured");
    return objects.get(asset.storagePath);
  }
  if (asset.dataBase64) return new Uint8Array(Buffer.from(asset.dataBase64, "base64"));
  throw new Error("media asset has no stored bytes");
}
