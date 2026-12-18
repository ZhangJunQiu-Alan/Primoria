import { describe, expect, it, vi } from "vitest";

import { finalizeImageBlocks, makePendingImageBlock } from "../src/lib/ai/media/image-builder";
import type { MediaAssetStore } from "../src/lib/ai/media/media-assets";
import { BudgetExhaustedError, createExecutionBudget, deriveBudget, isBudgetStop, runWithBudget } from "../src/lib/runtime/budget";
import type { ImageBlock } from "../src/lib/courses/types";

const emptyStore: MediaAssetStore = {
  async findByCacheKey() {
    return null;
  },
  async getById() {
    return null;
  },
  async insert() {
    throw new Error("not expected");
  },
} as unknown as MediaAssetStore;

const pending = () =>
  makePendingImageBlock({
    id: "img1",
    title: "img1",
    conceptIds: ["c1"],
    brief: { conceptIds: ["c1"], learningGoal: "goal", imageKind: "structure_diagram", prompt: "a leaf", alt: "alt", caption: "a leaf" },
  });

const options = (generate: () => Promise<never>) => ({ ownerId: null, model: "m", language: "en", store: emptyStore, generate });

describe("image blocks when imaging fails", () => {
  it("publishes a real generation failure as an error block", async () => {
    const generate = vi.fn(async () => {
      throw new Error("provider refused");
    });
    const [block] = (await finalizeImageBlocks([pending()], options(generate))) as ImageBlock[];
    expect(block.status).toBe("error");
  });

  it("rethrows when the work was stopped on purpose, so no error block is stored", async () => {
    const parent = createExecutionBudget({ softMs: 60_000, hardMs: 90_000 });
    const stop = new AbortController();
    const budget = deriveBudget(parent, stop.signal);
    const generate = vi.fn(async () => {
      stop.abort(new Error("Stopped after another lesson batch failed"));
      throw new Error("request aborted");
    });
    await expect(runWithBudget(budget, () => finalizeImageBlocks([pending()], options(generate)))).rejects.toThrow("request aborted");
    budget.dispose();
    parent.dispose();
  });

  it("rethrows when the call timed out at the budget's deadline", async () => {
    let clock = 0;
    const budget = createExecutionBudget({ softMs: 10, hardMs: 20, now: () => clock, startedAt: 0 });
    const generate = vi.fn(async () => {
      clock = 20;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await expect(runWithBudget(budget, () => finalizeImageBlocks([pending()], options(generate)))).rejects.toThrow(/timeout/);
    budget.dispose();
  });
  it("settles only once every image of the batch has, when one is stopped", async () => {
    const image = (id: string, prompt: string) =>
      makePendingImageBlock({
        id,
        title: id,
        conceptIds: ["c1"],
        brief: {
          conceptIds: ["c1"],
          learningGoal: "goal",
          imageKind: "structure_diagram",
          prompt,
          alt: "A green leaf with its veins drawn in fine lines.",
          caption: "Veins carry water to every cell of the leaf.",
        },
      });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let secondSettled = false;
    const generate = vi.fn(async (brief: { prompt: string }) => {
      if (brief.prompt === "first") throw new BudgetExhaustedError("slice over");
      await gate;
      secondSettled = true;
      throw new Error("provider refused");
    });
    let settledAfterSecond: boolean | null = null;
    const run = finalizeImageBlocks([image("img1", "first"), image("img2", "second")], options(generate as never))
      .then(() => null, (error: unknown) => error)
      .then((error) => {
        settledAfterSecond = secondSettled;
        return error;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(settledAfterSecond).toBeNull();
    release();
    const error = await run;
    expect(isBudgetStop(error)).toBe(true);
    expect(settledAfterSecond).toBe(true);
  });
});
