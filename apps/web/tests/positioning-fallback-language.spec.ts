import { describe, expect, it } from "vitest";
import { finalizeStage2, resolvePositioningParams, safeDefault } from "../src/lib/knowledge-graph/positioning";

// The fallback a learner sees when nothing matches is in their language.

const ctx = (language: "en" | "zh") => ({
  candidates: [],
  librarySubjects: [],
  hitTopicIdsByGraph: new Map<string, Set<string>>(),
  language,
  diagnostics: { maxSimilarity: 0, candidateGraphs: [] },
  params: resolvePositioningParams(),
}) as unknown as Parameters<typeof safeDefault>[0];

describe("the positioning fallback", () => {
  it("is worded in the learner's language", () => {
    expect(safeDefault(ctx("en"))).toMatchObject({ branch: "fallback", message: expect.stringContaining("Nothing in the library matches") });
    expect(safeDefault(ctx("zh"))).toMatchObject({ branch: "fallback", message: expect.stringContaining("没找到匹配的内容") });
    expect(finalizeStage2({ outcome: "fallback" } as never, ctx("en"))).toMatchObject({ message: expect.stringContaining("Nothing in the library matches") });
  });
});
