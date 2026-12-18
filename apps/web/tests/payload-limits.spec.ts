import { beforeEach, describe, expect, it, vi } from "vitest";

// Vercel caps a function's request body, and a buffered response, at 4.5 MB.
// What a learner keeps (a code block, a mind map) is capped where it is saved,
// the course Tutor's context is clipped, and whole-course responses stream
// past 1 MB.

const state = vi.hoisted(() => ({
  saveCodeBlockSource: vi.fn(),
  updateBlock: vi.fn(),
  getCourse: vi.fn(),
  byteStream: vi.fn(),
}));

vi.mock("@/lib/courses/store", () => ({
  saveCodeBlockSource: state.saveCodeBlockSource,
  updateBlock: state.updateBlock,
  getCourse: state.getCourse,
  archiveCourse: vi.fn(),
  unarchiveCourse: vi.fn(),
  deleteCourse: vi.fn(),
}));
vi.mock("@/lib/auth/guard", () => ({ requireAuthUser: async () => ({ denied: null, user: { id: "u1" } }) }));
vi.mock("@/lib/http/byte-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/http/byte-stream")>();
  state.byteStream.mockImplementation(actual.byteStream);
  return { byteStream: state.byteStream };
});

const LIMIT = 4.5 * 1024 * 1024;
// Code whose JSON encoding grows: quotes, backslashes and newlines escape.
const quoteHeavy = (chars: number) => '"\\\n'.repeat(Math.ceil(chars / 3)).slice(0, chars);

beforeEach(() => {
  state.saveCodeBlockSource.mockReset().mockResolvedValue({ ok: true, course: {} });
  state.updateBlock.mockReset().mockResolvedValue({});
  state.getCourse.mockReset();
  state.byteStream.mockClear();
});

describe("saving a block", () => {
  const patch = (body: unknown) =>
    new Request("http://primoria.test/api/courses/c1/blocks/b1", { method: "PATCH", body: JSON.stringify(body) });
  const params = { params: Promise.resolve({ id: "c1", blockId: "b1" }) };

  it("refuses code past the cap with 413 and saves code within it", async () => {
    const { PATCH, MAX_CODE_BLOCK_CHARS } = await import("../src/app/api/courses/[id]/blocks/[blockId]/route");
    const tooLong = await PATCH(patch({ type: "code", code: "x".repeat(MAX_CODE_BLOCK_CHARS + 1) }), params);
    expect(tooLong.status).toBe(413);
    expect(await tooLong.json()).toMatchObject({ code: "too_large" });
    expect(state.saveCodeBlockSource).not.toHaveBeenCalled();
    const longest = quoteHeavy(MAX_CODE_BLOCK_CHARS);
    expect(JSON.stringify({ type: "code", code: longest }).length).toBeLessThan(LIMIT);
    expect((await PATCH(patch({ type: "code", code: longest }), params)).status).toBe(200);
    expect(state.saveCodeBlockSource).toHaveBeenCalledTimes(1);
  });

  it("refuses a mind map past the cap", async () => {
    const { PATCH, MAX_MIND_MAP_BYTES } = await import("../src/app/api/courses/[id]/blocks/[blockId]/route");
    const root = { id: "r", label: "x".repeat(MAX_MIND_MAP_BYTES), children: [] };
    expect((await PATCH(patch({ type: "mind_map", root }), params)).status).toBe(413);
    expect(state.updateBlock).not.toHaveBeenCalled();
  });
});

describe("the course Tutor's context", () => {
  it("stays small however long the selected block and selection are", async () => {
    const { buildCourseContext, MAX_CONTEXT_FIELD_CHARS } = await import("../src/components/course/course-tutor-context");
    const code = quoteHeavy(3_000_000);
    const block = { id: "b1", type: "code", title: "Big", language: "javascript", explanation: code, code } as never;
    const course = { id: "c1", title: "T", topic: "t", summary: "s", estimatedMinutes: 5, lessons: [] } as never;
    const context = buildCourseContext(course, [block], block, { blockId: "b1", blockTitle: "Big", blockType: "code", text: code });
    // Encoded as the CopilotKit context value, then again inside the request.
    const request = JSON.stringify({ context: { value: JSON.stringify(context) } });
    expect(request.length).toBeLessThan(40 * MAX_CONTEXT_FIELD_CHARS);
    expect((context.selectedBlock as { code: string }).code).toContain("more characters not shown");
  });
});

describe("whole-course responses", () => {
  const course = (blockChars: number) => ({
    id: "c1",
    title: "T",
    lessons: [{ id: "l1", blocks: [{ id: "b1", type: "code", code: quoteHeavy(blockChars) }] }],
  });

  it("are buffered while small and streamed past 1 MB, with the same JSON", async () => {
    const { GET } = await import("../src/app/api/courses/[id]/route");
    const params = { params: Promise.resolve({ id: "c1" }) };
    state.getCourse.mockResolvedValueOnce(course(1000));
    const small = await GET(new Request("http://primoria.test/api/courses/c1"), params);
    expect(state.byteStream).not.toHaveBeenCalled();
    expect((await small.json()).course.lessons[0].blocks[0].code).toHaveLength(1000);

    state.getCourse.mockResolvedValueOnce(course(2_000_000));
    const large = await GET(new Request("http://primoria.test/api/courses/c1"), params);
    expect(state.byteStream).toHaveBeenCalledTimes(1);
    expect(large.headers.get("content-type")).toBe("application/json");
    expect((await large.json()).course.lessons[0].blocks[0].code).toHaveLength(2_000_000);
  });
});
