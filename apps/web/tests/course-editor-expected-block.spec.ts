import { beforeEach, describe, expect, it, vi } from "vitest";

// The assistant rewrites or transforms a block from the course as it read it,
// then writes the result over that block only (updateBlock's `expected`): a
// learner's save that landed while the model wrote is then refused, not lost.

const mocks = vi.hoisted(() => ({
  getCourse: vi.fn(),
  updateBlock: vi.fn(),
  generateBlock: vi.fn(),
}));

vi.mock("@/lib/courses/store", () => ({
  getCourse: mocks.getCourse,
  updateBlock: mocks.updateBlock,
  insertBlock: vi.fn(),
  moveBlock: vi.fn(),
  removeBlock: vi.fn(),
}));
vi.mock("@/lib/memory/course-edit-events", () => ({ recordCourseEditEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/courses/mermaid-validation", () => ({ assertPersistableCourseBlock: vi.fn(async () => {}) }));
vi.mock("@/lib/ai/deepagent/course-generator", () => ({ generateBlock: mocks.generateBlock }));
vi.mock("@/lib/ai/deepagent/model", () => ({
  createTutorModel: () => ({
    withStructuredOutput: () => ({ invoke: async () => ({ title: "Waves", content: "Rewritten text" }) }),
    invoke: async () => ({ content: '{"title":"Waves","content":"Rewritten text"}' }),
  }),
}));

const { editBlock, transformBlock } = await import("@/lib/ai/deepagent/course-editor");

const map = { id: "mm", type: "mind_map", title: "Map", conceptIds: ["c1"], root: { id: "r", topic: "Waves" } };
const text = { id: "tx", type: "text", title: "Waves", content: "Original text" };
const course = {
  id: "c1",
  title: "Waves",
  lessons: [{ id: "l1", sortKey: 1, status: "generated", blocks: [map, text] }],
};

beforeEach(() => {
  mocks.getCourse.mockReset().mockResolvedValue(course);
  mocks.updateBlock.mockReset().mockImplementation(async () => course);
  mocks.generateBlock.mockReset().mockResolvedValue({ id: "new", type: "text", title: "Waves", content: "From the map" });
});

describe("assistant block edits", () => {
  it("transform: writes over the block it was generated from", async () => {
    await transformBlock({ courseId: "c1", blockId: "mm", targetType: "text", instruction: "As prose" }, {}, "u1");
    expect(mocks.updateBlock).toHaveBeenCalledTimes(1);
    const [, blockId, next, ownerId, expected] = mocks.updateBlock.mock.calls[0];
    expect([blockId, ownerId]).toEqual(["mm", "u1"]);
    expect(next).toMatchObject({ id: "mm", type: "text", conceptIds: ["c1"] });
    expect(expected).toBe(map);
  });

  it("rewrite: writes over the block it rewrote", async () => {
    await editBlock({ courseId: "c1", blockId: "tx", comment: "Simpler" }, {}, "u1");
    expect(mocks.updateBlock).toHaveBeenCalledTimes(1);
    const [, blockId, next, , expected] = mocks.updateBlock.mock.calls[0];
    expect(blockId).toBe("tx");
    expect(next).toMatchObject({ id: "tx", type: "text" });
    expect(expected).toBe(text);
  });

  it("passes on the refusal when the block changed meanwhile", async () => {
    const { CourseEditConflictError } = await import("@/lib/courses/errors");
    mocks.updateBlock.mockRejectedValueOnce(new CourseEditConflictError("block_changed"));
    await expect(transformBlock({ courseId: "c1", blockId: "mm", targetType: "text", instruction: "As prose" }, {}, "u1"))
      .rejects.toMatchObject({ reason: "block_changed" });
  });
});
