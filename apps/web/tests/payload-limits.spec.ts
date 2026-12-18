import { beforeEach, describe, expect, it, vi } from "vitest";

// Vercel caps a function's request body, and a buffered response, at 4.5 MB.
// What a learner keeps (a code block, a mind map) is capped where it is saved,
// the course Tutor's context is clipped, and whole-course responses stream
// past 1 MB.

const state = vi.hoisted(() => ({
  saveCodeBlockSource: vi.fn(),
  saveMindMapRoot: vi.fn(),
  getCourse: vi.fn(),
  byteStream: vi.fn(),
}));

vi.mock("@/lib/courses/store", () => ({
  saveCodeBlockSource: state.saveCodeBlockSource,
  saveMindMapRoot: state.saveMindMapRoot,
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
  state.saveMindMapRoot.mockReset().mockImplementation(async (_course: string, blockId: string, { root }: { root: unknown }) => ({
    ok: true,
    block: { id: blockId, type: "mind_map", title: "Map", root },
  }));
  state.getCourse.mockReset();
  state.byteStream.mockClear();
});

describe("saving a block", () => {
  const patch = (body: unknown) =>
    new Request("http://primoria.test/api/courses/c1/blocks/b1", { method: "PATCH", body: JSON.stringify(body) });
  const params = { params: Promise.resolve({ id: "c1", blockId: "b1" }) };

  it("refuses code past the cap with 413 and saves code within it", async () => {
    const { PATCH } = await import("../src/app/api/courses/[id]/blocks/[blockId]/route");
    const { MAX_CODE_BLOCK_CHARS } = await import("../src/lib/courses/block-limits");
    const tooLong = await PATCH(patch({ type: "code", code: "x".repeat(MAX_CODE_BLOCK_CHARS + 1) }), params);
    expect(tooLong.status).toBe(413);
    expect(await tooLong.json()).toMatchObject({ code: "too_large" });
    expect(state.saveCodeBlockSource).not.toHaveBeenCalled();
    const longest = quoteHeavy(MAX_CODE_BLOCK_CHARS);
    expect(JSON.stringify({ type: "code", code: longest }).length).toBeLessThan(LIMIT);
    expect((await PATCH(patch({ type: "code", code: longest }), params)).status).toBe(200);
    expect(state.saveCodeBlockSource).toHaveBeenCalledTimes(1);
  });

  it("refuses a mind map past the cap, counted in UTF-8 bytes", async () => {
    const { PATCH } = await import("../src/app/api/courses/[id]/blocks/[blockId]/route");
    const { MAX_MIND_MAP_BYTES, mindMapBytes } = await import("../src/lib/courses/block-limits");
    const root = { id: "r", label: "x".repeat(MAX_MIND_MAP_BYTES), children: [] };
    expect((await PATCH(patch({ type: "mind_map", root, base: null }), params)).status).toBe(413);
    expect(state.saveMindMapRoot).not.toHaveBeenCalled();
    // Chinese text: three bytes a character, so far fewer characters fit.
    const sized = (chars: number) => ({ id: "r", topic: "字".repeat(chars), children: [] });
    const fits = Math.floor((MAX_MIND_MAP_BYTES - mindMapBytes(sized(0))) / 3);
    expect(mindMapBytes(sized(fits))).toBeLessThanOrEqual(MAX_MIND_MAP_BYTES);
    expect(mindMapBytes(sized(fits + 1))).toBeGreaterThan(MAX_MIND_MAP_BYTES);
    expect(JSON.stringify(sized(fits + 1)).length).toBeLessThan(MAX_MIND_MAP_BYTES);
    expect((await PATCH(patch({ type: "mind_map", root: sized(fits + 1), base: null }), params)).status).toBe(413);
    expect((await PATCH(patch({ type: "mind_map", root: sized(fits), base: null }), params)).status).toBe(200);
    expect(state.saveMindMapRoot).toHaveBeenCalledTimes(1);
  });

  it("saves a mind map only from the root it started from, as Postgres stores it", async () => {
    const { PATCH } = await import("../src/app/api/courses/[id]/blocks/[blockId]/route");
    const root = { id: "r", topic: "Waves\u0000", children: [] };
    expect((await PATCH(patch({ type: "mind_map", root }), params)).status).toBe(400);
    expect((await PATCH(patch({ type: "mind_map", root: "Waves", base: null }), params)).status).toBe(400);
    expect(state.saveMindMapRoot).not.toHaveBeenCalled();

    const saved = await PATCH(patch({ type: "mind_map", root, base: { id: "r", topic: "Old" } }), params);
    expect(saved.status).toBe(200);
    expect(state.saveMindMapRoot).toHaveBeenCalledWith("c1", "b1", { root: { id: "r", topic: "Waves", children: [] }, base: { id: "r", topic: "Old" } }, "u1");
    expect(await saved.json()).toMatchObject({ ok: true, block: { title: "Map", root: { topic: "Waves" } } });

    for (const [reason, status, code] of [["stale", 409, "stale"], ["not_mind_map", 409, "block_changed"], ["not_found", 404, undefined]] as const) {
      state.saveMindMapRoot.mockResolvedValueOnce({ ok: false, reason });
      const refused = await PATCH(patch({ type: "mind_map", root, base: null }), params);
      expect(refused.status).toBe(status);
      if (code) expect(await refused.json()).toMatchObject({ code });
    }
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

  it("never splits a character made of two UTF-16 units at the clip", async () => {
    const { clipContextText, MAX_CONTEXT_FIELD_CHARS } = await import("../src/components/course/course-tutor-context");
    const text = `${"a".repeat(MAX_CONTEXT_FIELD_CHARS - 1)}🎓xyz`;
    const clipped = clipContextText(text)!;
    expect(clipped.isWellFormed()).toBe(true);
    expect(clipped.startsWith("a".repeat(MAX_CONTEXT_FIELD_CHARS - 1))).toBe(true);
    expect(clipped).toContain("[5 more characters not shown]");
    expect(clipContextText(`${"a".repeat(MAX_CONTEXT_FIELD_CHARS - 2)}🎓xyz`)!.startsWith(`${"a".repeat(MAX_CONTEXT_FIELD_CHARS - 2)}🎓`)).toBe(true);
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
