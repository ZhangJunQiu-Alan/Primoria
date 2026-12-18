import { describe, expect, it, vi } from "vitest";

// An edit is recorded after the block is saved: text the learner selected or
// typed (a lone surrogate half, NUL) must not make that insert fail.

const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../src/lib/db/client", () => ({
  hasDatabaseUrl: () => true,
  getDb: () => ({ insert: () => ({ values: async (row: Record<string, unknown>) => { inserted.push(row); } }) }),
}));
vi.mock("../src/lib/auth/session", () => ({ getCurrentUser: async () => null }));

describe("course edit events", () => {
  it("are stored as Postgres accepts them", async () => {
    const { recordCourseEditEvent } = await import("../src/lib/memory/course-edit-events");
    const block = { id: "b1", type: "text", markdown: "ok \ud83c" } as never;
    await recordCourseEditEvent({
      ownerId: "u1",
      courseId: "c1",
      blockId: "b1",
      instruction: "fix\u0000 this \udf93",
      beforeBlock: block,
      afterBlock: block,
      metadata: { selectedText: "a\ud83c\n…[4 more characters not shown]" },
    });
    const row = inserted[0] as { instruction: string; beforeBlock: { markdown: string }; metadata: { selectedText: string } };
    expect(row.instruction.includes("\u0000")).toBe(false);
    expect(row.instruction.isWellFormed()).toBe(true);
    expect(row.beforeBlock.markdown.isWellFormed()).toBe(true);
    expect(row.metadata.selectedText.isWellFormed()).toBe(true);
  });
});
