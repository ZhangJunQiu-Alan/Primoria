import type { CourseBlock, ImageBlock, PedagogicalRole } from "@/lib/courses/types";
import { currentBudget, isBudgetStop } from "../../runtime/budget";
import type { ImageBrief, ImageKind } from "./image-brief";
import { generateGeminiImage } from "./gemini-image";
import {
  dbMediaAssetStore,
  mediaAssetCacheKey,
  resolveImageAsset,
  type GeneratedImage,
  type MediaAssetStore,
  type ResolvedImageAsset,
} from "./media-assets";

// Image Builder: the lesson-generation `imaging` stage. The Block Writer emits an
// image *brief* (not an asset); this turns each pending image block into a final
// ImageBlock backed by a cached media asset. Generation runs in parallel and a
// single failure never fails the lesson — that block renders an inline error so
// generation instability stays visible (user decision, dev phase).

/** Pre-asset image block carried through the writer/checkpoint stages — an
 * ImageBlock that still carries its `brief`. Never persisted: the imaging stage
 * replaces it with a ready/error ImageBlock (brief stripped) before validation. */
export type PendingImageBlock = ImageBlock & { brief: ImageBrief };

export function isPendingImageBlock(block: CourseBlock): block is PendingImageBlock {
  return block.type === "image" && !!block.brief;
}

export type ImageGenerate = (brief: ImageBrief) => Promise<GeneratedImage>;

/** Production generator — calls Gemini. Injectable so the pipeline and tests can
 * substitute a mock (tests never hit the real API). */
export const defaultImageGenerate: ImageGenerate = (brief) => generateGeminiImage(brief);

export type FinalizeImageOptions = {
  /** null → global asset; otherwise owner-scoped. Lesson images pass null so
   * brief-keyed cache hits remain readable across users. */
  ownerId: string | null;
  /** With ownerId: see ResolveImageInput.cacheScope. */
  cacheScope?: string | null;
  model: string;
  language?: string | null;
  generate?: ImageGenerate;
  store?: MediaAssetStore;
  provider?: string;
};

// kind/alt/caption/prompt come from the asset, not the pending brief: a
// concept-level cache hit may serve a picture drawn for another lesson, and its
// own text is what describes it.
function readyBlock(pending: PendingImageBlock, asset: ResolvedImageAsset, model: string): ImageBlock {
  return {
    id: pending.id,
    type: "image",
    title: pending.title,
    conceptIds: pending.conceptIds,
    pedagogicalRole: pending.pedagogicalRole,
    assetId: asset.assetId,
    imageUrl: asset.imageUrl,
    alt: asset.alt,
    caption: asset.caption,
    imageKind: asset.imageKind,
    prompt: asset.prompt,
    model,
    aspectRatio: pending.aspectRatio,
    status: "ready",
  };
}

function errorBlock(pending: PendingImageBlock, message: string): ImageBlock {
  return {
    id: pending.id,
    type: "image",
    title: pending.title,
    conceptIds: pending.conceptIds,
    pedagogicalRole: pending.pedagogicalRole,
    assetId: "",
    imageUrl: "",
    alt: pending.alt,
    caption: pending.caption,
    imageKind: pending.imageKind,
    prompt: pending.brief.prompt,
    aspectRatio: pending.aspectRatio,
    status: "error",
    errorMessage: message,
  };
}

/** The cached concept image a new image block for these concepts will resolve
 * to. Looked up before writing, so the text around the image (its title and the
 * neighbouring blocks) describes the picture learners will actually see rather
 * than one the writer imagined. */
export type ReusableImage = Pick<ImageBrief, "learningGoal" | "prompt" | "alt" | "caption" | "negativePrompt"> & {
  imageKind: Exclude<ImageKind, "analogy_illustration">;
};

export async function findReusableImage(
  conceptIds: string[],
  opts: { ownerId: string | null; cacheScope?: string | null; language?: string | null; store?: MediaAssetStore },
): Promise<ReusableImage | null> {
  if (conceptIds.length === 0) return null;
  // Every non-analogy kind shares the concept-level key, so one probe finds it.
  const probe: ImageBrief = {
    conceptIds,
    imageKind: "educational_illustration",
    learningGoal: "",
    prompt: "",
    alt: "",
    caption: "",
    language: opts.language ?? undefined,
  };
  const row = await (opts.store ?? dbMediaAssetStore).findByCacheKey(mediaAssetCacheKey(probe, opts.ownerId, opts.cacheScope));
  if (!row) return null;
  const brief = row.brief as Partial<ImageBrief> | null;
  return {
    imageKind: brief?.imageKind && brief.imageKind !== "analogy_illustration" ? brief.imageKind : "educational_illustration",
    learningGoal: brief?.learningGoal ?? "",
    prompt: row.prompt,
    alt: row.alt,
    caption: row.caption,
    negativePrompt: brief?.negativePrompt,
  };
}

/** Resolve every pending image block in `blocks` to a ready/error ImageBlock,
 * preserving order and passing non-image blocks through untouched. */
export async function finalizeImageBlocks(blocks: CourseBlock[], opts: FinalizeImageOptions): Promise<CourseBlock[]> {
  const generate = opts.generate ?? defaultImageGenerate;
  const store = opts.store ?? dbMediaAssetStore;
  const out = [...blocks];

  const pending = blocks
    .map((block, index) => ({ block, index }))
    .filter((entry): entry is { block: PendingImageBlock; index: number } => isPendingImageBlock(entry.block));

  // Every image settles before a stop propagates: one still generating or
  // storing must not outlive the slice that reports this batch done.
  const settled = await Promise.allSettled(
    pending.map(async ({ block, index }) => {
      const brief: ImageBrief = { ...block.brief, language: block.brief.language ?? opts.language ?? undefined };
      try {
        const resolved = await resolveImageAsset(
          { brief, model: opts.model, provider: opts.provider, ownerId: opts.ownerId, cacheScope: opts.cacheScope, generate: () => generate(brief) },
          store,
        );
        out[index] = readyBlock(block, resolved, opts.model);
      } catch (error) {
        // Out of execution budget: let the slice yield and retry the image next
        // slice instead of publishing a permanent error block. Likewise when
        // the work was stopped on purpose (the job cancelled, or a sibling
        // batch failed): that says nothing about the image.
        if (isBudgetStop(error) || currentBudget()?.signal.aborted) throw error;
        const message = error instanceof Error ? error.message : "image generation failed";
        // Don't fail the lesson; surface the failure on the block itself.
        console.error(`[image-builder] image generation failed for block ${block.id}:`, message);
        out[index] = errorBlock(block, message);
      }
    }),
  );
  const stopped = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (stopped) throw stopped.reason;

  return out;
}

/** Builds the pending block the writer/compiler hands to the imaging stage. */
export function makePendingImageBlock(args: {
  id: string;
  title?: string;
  conceptIds: string[];
  pedagogicalRole?: PedagogicalRole;
  brief: ImageBrief;
}): PendingImageBlock {
  return {
    id: args.id,
    type: "image",
    title: args.title,
    conceptIds: args.conceptIds,
    pedagogicalRole: args.pedagogicalRole,
    assetId: "",
    imageUrl: "",
    alt: args.brief.alt,
    caption: args.brief.caption,
    imageKind: args.brief.imageKind,
    prompt: args.brief.prompt,
    aspectRatio: "16:9",
    brief: args.brief,
  };
}
