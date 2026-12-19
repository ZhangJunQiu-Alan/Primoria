// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Course, Lesson } from "@/lib/courses/types";

// A learner's code is saved over the source (and language) their editor
// started from: a save that arrives after the assistant rewrote the block, or
// after another save, is refused and the learner's code stays in the editor;
// a save whose answer was lost goes again, as it was, before anything newer;
// each saved lesson goes to the reader's copy of the course.

const editor = vi.hoisted(() => ({ value: "", editable: true, onChange: (_value: string) => {} }));
vi.mock("next/dynamic", () => ({
  default: () => (props: { value: string; editable?: boolean; onChange: (value: string) => void }) => {
    editor.value = props.value;
    editor.editable = props.editable !== false;
    editor.onChange = props.onChange;
    return null;
  },
}));

const { ContentLanguageContext } = await import("@/components/course/block-copy");
const { CodeBlockView: CodeBlockInCourse } = await import("@/components/course/code-block-view");
// These courses are written in Chinese: the block's labels follow.
const CodeBlockView = (props: Parameters<typeof CodeBlockInCourse>[0]) =>
  createElement(ContentLanguageContext.Provider, { value: "zh" }, createElement(CodeBlockInCourse, props));
const { CodeDraftRecovery } = await import("@/components/course/code-draft-recovery");
const { codeDraftKey, discardCodeDraft, getCodeDraft, readCodeDraftsFrom } = await import("@/components/course/code-drafts");
const { applySavedLesson, mergeCourseSnapshot } = await import("@/lib/courses/reader-merge");

type Block = { id: string; type: "code"; title: string; language: string; explanation: string; code: string; originalCode?: string };
const opened: Block = { id: "code1", type: "code", title: "Loop", language: "python", explanation: "Run it", code: "print(1)" };
const fetchMock = vi.fn();
const onSaved = vi.fn();
const server = { block: opened as Block, version: 1, created: undefined as number | undefined };
let root: Root | null = null;
let container: HTMLDivElement;
let closeReader: (() => void) | null = null;
let run = 0;
let courseId = "c0";

// The server as the route and saveCodeBlockSource answer.
function serve(body: { code: string; base: { code: string; language: string }; lessonCreatedAt?: number }): Response {
  const answer = () => {
    const lesson = { id: "l1", version: server.version, createdAt: server.created, status: "generated", blocks: [server.block] };
    return new Response(JSON.stringify({ ok: true, block: server.block, lesson }), { status: 200 });
  };
  if (body.lessonCreatedAt !== undefined && server.created !== undefined && body.lessonCreatedAt !== server.created) {
    const lesson = { id: "l1", version: server.version, createdAt: server.created, status: "generated", blocks: [server.block] };
    return new Response(JSON.stringify({ error: "changed", code: "stale", lesson }), { status: 409 });
  }
  if (server.block.code === body.code && server.block.language === body.base.language) return answer();
  if (server.block.code !== body.base.code || server.block.language !== body.base.language) {
    // A refusal carries the lesson as it is now.
    const lesson = { id: "l1", version: server.version, createdAt: server.created, status: "generated", blocks: [server.block] };
    return new Response(JSON.stringify({ error: "changed", code: "stale", lesson }), { status: 409 });
  }
  server.block = { ...server.block, code: body.code, originalCode: server.block.originalCode ?? server.block.code };
  server.version += 1;
  return answer();
}
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as { type: string; code: string; base: { code: string; language: string }; lessonCreatedAt?: number };
const sent = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH").map(([, init]) => bodyOf(init as RequestInit));

// The reader's copy of the course, kept as course-detail-client keeps it.
let reader: Course;
const snapshot = () =>
  ({ id: courseId, version: 1, language: "zh", lessons: [{ id: "l1", version: server.version, createdAt: server.created, status: "generated", blocks: [server.block] }] }) as unknown as Course;
const readerBlock = () => reader.lessons[0].blocks?.[0] as unknown as Block;
const readerLesson = () => reader.lessons[0];
function draw() {
  // A lesson gone from the reader leaves its drafts to recovery.
  if (!reader.lessons.length) return void root!.render(createElement(CodeDraftRecovery, { course: reader }));
  root!.render(createElement(CodeBlockView, {
    block: readerBlock() as never,
    courseId,
    lessonVersion: readerLesson().version,
    lessonCreatedAt: readerLesson().createdAt,
    onSaved: (lesson: Lesson) => {
      onSaved(lesson);
      reader = applySavedLesson(reader, lesson);
      draw();
    },
  }));
}
const render = () => act(async () => { draw(); });
/** A whole-course answer (an assistant edit, a refresh) reaches the reader. */
const refresh = () => act(async () => {
  reader = mergeCourseSnapshot(reader, snapshot());
  draw();
});
/** The assistant rewrites the block, and its answer reaches the reader. */
async function rewrite(block: Block) {
  server.block = block;
  server.version += 1;
  await refresh();
}
const type = (code: string) => act(async () => { editor.onChange(code); });
const saveButton = () => container.querySelector<HTMLButtonElement>(".course-code-btn.save")!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function save() {
  await act(async () => { saveButton().click(); });
  await act(async () => { await tick(); });
}
/** A save whose answer is held until `answer()`; the server takes it when
 * sent (`landsNow`) or only when it answers. */
function holdNextAnswer(landsNow: boolean) {
  let release!: () => void;
  fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
    const now = landsNow ? serve(bodyOf(init)) : null;
    return new Promise<Response>((resolve) => { release = () => resolve(now ?? serve(bodyOf(init))); });
  });
  return () => act(async () => { release(); await tick(); });
}
function loseNextAnswer() {
  fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
    serve(bodyOf(init));
    throw new TypeError("connection reset");
  });
}
const error = () => container.querySelector(".course-code-save-error")?.textContent ?? "";
async function loadLatest() {
  await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
  await act(async () => { await tick(); });
}
const leavePage = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(async () => {
  courseId = `c${++run}`;
  server.block = opened;
  server.version = 1;
  reader = snapshot();
  // The reader hands its course, as it has taken it in, to the drafts.
  closeReader = readCodeDraftsFrom(courseId, () => reader);
  // A save, or a read of the course (taking the latest version).
  fetchMock.mockReset().mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === "PATCH" ? serve(bodyOf(init)) : new Response(JSON.stringify({ course: snapshot() }), { status: 200 }));
  onSaved.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  server.created = undefined;
  closeReader?.();
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  discardCodeDraft(codeDraftKey(courseId, "code1"));
  vi.unstubAllGlobals();
});

describe("saving a code block", () => {
  it("saves from the code it opened with, then from what it saved, handing the reader each lesson", async () => {
    await type("print(2)");
    await save();
    await type("print(3)");
    await save();
    expect(sent()).toEqual([
      { type: "code", code: "print(2)", base: { code: "print(1)", language: "python" } },
      { type: "code", code: "print(3)", base: { code: "print(2)", language: "python" } },
    ]);
    expect(onSaved.mock.calls.map(([lesson]) => lesson.version)).toEqual([2, 3]);
    expect(onSaved.mock.calls[1][0].blocks[0]).toMatchObject({ id: "code1", code: "print(3)" });
    expect(saveButton().textContent).toBe("已保存");
    expect(leavePage()).toBe(false);
    // The reader has both saves: nothing is left to keep.
    expect(readerLesson().version).toBe(3);
    expect(getCodeDraft(codeDraftKey(courseId, "code1"))).toBeUndefined();
  });

  it("keeps the learner's code when the assistant rewrote the block first", async () => {
    await type("print('mine')");
    server.block = { ...opened, language: "javascript", code: "console.log(1)" };
    server.version += 1;
    await save();
    expect(sent()[0].base).toEqual({ code: "print(1)", language: "python" });
    expect(server.block.code).toBe("console.log(1)");
    expect(error()).toContain("在别处被改过");
    expect(editor.value).toBe("print('mine')");
    // The reader takes the lesson as it is now; the editor keeps the draft.
    expect(onSaved.mock.calls.map(([lesson]) => lesson.blocks[0].code)).toEqual(["console.log(1)"]);
    expect(readerBlock().code).toBe("console.log(1)");
    expect(leavePage()).toBe(true);
  });

  it("takes in a rewrite while the editor is clean, and saves from it", async () => {
    await rewrite({ ...opened, language: "javascript", code: "console.log(1)" });
    expect(editor.value).toBe("console.log(1)");
    await type("console.log(2)");
    await save();
    expect(sent()[0].base).toEqual({ code: "console.log(1)", language: "javascript" });
    expect(server.block.code).toBe("console.log(2)");
  });

  it.each([
    ["landed before the connection dropped", true],
    ["never reached the server", false],
  ] as const)("sends a save whose answer was lost again first (it %s)", async (_label, landed) => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      if (landed) serve(bodyOf(init));
      throw new TypeError("connection reset");
    });
    await type("print(2)");
    await save();
    expect(error()).toContain("没有收到保存结果");
    expect(leavePage()).toBe(true);
    expect(saveButton().disabled).toBe(false);

    await type("print(3)");
    await save();
    expect(sent()).toEqual([
      { type: "code", code: "print(2)", base: { code: "print(1)", language: "python" } },
      { type: "code", code: "print(2)", base: { code: "print(1)", language: "python" } },
      { type: "code", code: "print(3)", base: { code: "print(2)", language: "python" } },
    ]);
    expect(server.block.code).toBe("print(3)");
    expect(error()).toBe("");
    expect(leavePage()).toBe(false);
  });

  it("retries a save the server failed, but not one it refused", async () => {
    // The write landed, then the server failed before answering.
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      serve(bodyOf(init));
      return new Response("{}", { status: 503 });
    });
    await type("print(2)");
    await save();
    await type("print(3)");
    await save();
    expect(sent().map(({ code }) => code)).toEqual(["print(2)", "print(2)", "print(3)"]);
    expect(server.block.code).toBe("print(3)");

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Invalid" }), { status: 400 }));
    await type("print(4)");
    await save();
    expect(error()).toBe("Invalid");
    await type("print(5)");
    await save();
    expect(sent().map(({ code }) => code)).toEqual(["print(2)", "print(2)", "print(3)", "print(4)", "print(5)"]);
    expect(sent()[4].base.code).toBe("print(3)");
  });

  it("still counts a lost save as unsaved when the code is typed back", async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      serve(bodyOf(init));
      throw new TypeError("connection reset");
    });
    await type("print(2)");
    await save();
    await type("print(1)");
    expect(leavePage()).toBe(true);
    expect(saveButton().disabled).toBe(false);
    await save();
    // The lost save is settled, then the code as typed is saved over it.
    expect(sent().map(({ code }) => code)).toEqual(["print(2)", "print(2)", "print(1)"]);
    expect(server.block.code).toBe("print(1)");
    expect(leavePage()).toBe(false);
  });

  it("shows the code as the server stored it", async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      const body = bodyOf(init);
      return serve({ ...body, code: body.code.replace(/\u0000/g, "") });
    });
    await type("print(2)\u0000");
    await save();
    expect(server.block.code).toBe("print(2)");
    expect(editor.value).toBe("print(2)");
    expect(saveButton().textContent).toBe("已保存");
    expect(leavePage()).toBe(false);
  });

  it("does not take a save as done when its answer cannot be read", async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      serve(bodyOf(init));
      return new Response(JSON.stringify({ ok: true, block: server.block }), { status: 200 });
    });
    await type("print(2)");
    await save();
    expect(onSaved).not.toHaveBeenCalled();
    expect(leavePage()).toBe(true);
    await save();
    expect(sent()[1]).toEqual(sent()[0]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(leavePage()).toBe(false);
  });

  it("does not save a newer draft over a rewrite in another language that holds the lost save's source", async () => {
    loseNextAnswer();
    await type("x=1");
    await save();
    await type("print(x)");
    // The same source is valid in both languages.
    await rewrite({ ...server.block, language: "javascript", code: "x=1" });
    expect(editor.value).toBe("print(x)");
    await save();
    expect(sent().map(({ code, base }) => [code, base.language])).toEqual([["x=1", "python"], ["x=1", "python"]]);
    expect(server.block).toMatchObject({ language: "javascript", code: "x=1" });
    expect(editor.value).toBe("print(x)");
    expect(error()).toContain("在别处被改过");
    expect(leavePage()).toBe(true);
  });

  it("takes a lost save settled in another language as a conflict", async () => {
    loseNextAnswer();
    await type("x=1");
    await save();
    await type("print(x)");
    // A server answering, wrongly, that the block holds it in JavaScript.
    const inJavaScript = { ...server.block, language: "javascript" };
    fetchMock.mockImplementationOnce(async () => new Response(
      JSON.stringify({ ok: true, block: inJavaScript, lesson: { id: "l1", version: 9, status: "generated", blocks: [inJavaScript] } }),
      { status: 200 },
    ));
    await save();
    expect(sent()).toHaveLength(2);
    expect(editor.value).toBe("print(x)");
    expect(error()).toContain("在别处被改过");
  });

  it("shows a rewrite that landed while its save's answer was on the way, and saves from it", async () => {
    const answer = holdNextAnswer(true);
    await type("print(2)");
    await act(async () => { saveButton().click(); });
    expect(saveButton().textContent).toBe("保存中…");
    await rewrite({ ...server.block, code: "print(3)" });
    expect(editor.value).toBe("print(2)");
    await answer();
    // The reader keeps the rewrite (the save's lesson is older), and so does the editor.
    expect(readerBlock().code).toBe("print(3)");
    expect(editor.value).toBe("print(3)");
    expect(saveButton().textContent).toBe("已保存");
    await type("print(4)");
    await save();
    expect(sent()[1].base).toEqual({ code: "print(3)", language: "python" });
    expect(server.block.code).toBe("print(4)");
    expect(error()).toBe("");
  });

  it("keeps code typed back while a lost save is unsettled, even when a snapshot has the lost save", async () => {
    loseNextAnswer();
    await type("print(2)");
    await save();
    await type("print(1)");
    await refresh();
    expect(readerBlock().code).toBe("print(2)");
    expect(editor.value).toBe("print(1)");
    await save();
    expect(sent().map(({ code }) => code)).toEqual(["print(2)", "print(2)", "print(1)"]);
    expect(server.block.code).toBe("print(1)");
    expect(editor.value).toBe("print(1)");
    expect(saveButton().textContent).toBe("已保存");
  });

  it("keeps the draft and shows the refusal when the block is rewritten into a language that cannot run here", async () => {
    const answer = holdNextAnswer(false);
    await type("print('mine')");
    await act(async () => { saveButton().click(); });
    await rewrite({ ...server.block, language: "sql", code: "SELECT 1" });
    expect(container.querySelector(".course-code-runner")).not.toBeNull();
    expect(editor.value).toBe("print('mine')");
    expect(container.querySelector(".course-code-lang")?.textContent).toBe("python");
    await answer();
    expect(error()).toContain("在别处被改过");
    expect(container.querySelector(".course-code-runner")).not.toBeNull();
    expect(editor.value).toBe("print('mine')");
    // The learner takes the latest version.
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    expect(container.querySelector(".course-code-runner")).toBeNull();
    expect(container.textContent).toContain("SELECT 1");
    expect(leavePage()).toBe(false);
  });

  it("keeps a draft put back to its base when the retry of a lost save is refused", async () => {
    loseNextAnswer();
    await type("print(2)");
    await save();
    // The learner deliberately goes back to the code they opened with.
    await type("print(1)");
    await rewrite({ ...server.block, code: "print(3)" });
    expect(editor.value).toBe("print(1)");
    await save();
    expect(sent()[1]).toEqual({ type: "code", code: "print(2)", base: { code: "print(1)", language: "python" } });
    // Refused: whether the lost save landed is not known, so the draft stays.
    expect(editor.value).toBe("print(1)");
    expect(error()).toContain("在别处被改过");
    expect(saveButton().textContent).toBe("保存 *");
    expect(leavePage()).toBe(true);
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    expect(editor.value).toBe("print(3)");
    expect(saveButton().textContent).toBe("已保存");
    expect(leavePage()).toBe(false);
  });

  it("keeps a draft put back to its base when the retry of a lost save is refused for another reason", async () => {
    loseNextAnswer();
    await type("print(2)");
    await save();
    await type("print(1)");
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 }));
    await save();
    expect(editor.value).toBe("print(1)");
    expect(error()).toContain("Not found");
    expect(container.querySelector(".course-code-btn.discard")).not.toBeNull();
    expect(leavePage()).toBe(true);
  });

  it("shows the server's block after a refusal even when no snapshot reached the reader", async () => {
    // Another tab saved; this reader was not told.
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    await save();
    expect(error()).toContain("在别处被改过");
    expect(editor.value).toBe("print(2)");
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    expect(editor.value).toBe("print(3)");
    await type("print(4)");
    await save();
    expect(sent()[1]).toEqual({ type: "code", code: "print(4)", base: { code: "print(3)", language: "python" } });
    expect(server.block.code).toBe("print(4)");
  });

  it("reads the latest version before dropping a draft when the refusal did not bring it", async () => {
    // Another tab saved; the refusal's answer is cut short.
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"chan', { status: 409 }));
    await save();
    expect(error()).toContain("在别处被改过");
    expect(editor.value).toBe("print(2)");
    await loadLatest();
    expect(editor.value).toBe("print(3)");
    expect(saveButton().textContent).toBe("已保存");
    await type("print(4)");
    await save();
    expect(sent().at(-1)).toEqual({ type: "code", code: "print(4)", base: { code: "print(3)", language: "python" } });
  });

  it("reads the latest version when a later save's outcome is unknown", async () => {
    // A refusal brings the lesson; the learner saves again and that save lands
    // but its answer is lost: the refusal's lesson is no longer the latest.
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    await save();
    expect(error()).toContain("在别处被改过");
    await type("print(7)");
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      server.block = { ...server.block, code: bodyOf(init).code };
      server.version += 1;
      throw new TypeError("connection reset");
    });
    await save();
    await loadLatest();
    expect(editor.value).toBe("print(7)");
    expect(leavePage()).toBe(false);
  });

  it("keeps what is typed while the latest version is loading", async () => {
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 409 }));
    await save();
    // The course read is slow.
    let answer!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ course: snapshot() }), { status: 200 }));
    }));
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    // Nothing is typed, saved or restored into a draft about to be replaced.
    expect(editor.editable).toBe(false);
    expect(saveButton().disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".course-code-btn.restore")!.disabled).toBe(true);
    expect(container.querySelector(".course-code-btn.discard")?.textContent).toBe("正在载入最新版本…");
    // A change that comes through anyway is kept.
    await type("print(2) # more");
    await act(async () => { answer(); await tick(); });
    await act(async () => { await tick(); });
    expect(editor.value).toBe("print(2) # more");
    expect(editor.editable).toBe(true);
    expect(leavePage()).toBe(true);
    // Its next save starts from the latest version.
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    expect(editor.value).toBe("print(3)");
  });

  it("reads the course again before dropping edits made while a read without the block came in", async () => {
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 409 }));
    await save();
    // The lesson is gone from the course read (folder sync removed it).
    let answer!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ course: { ...snapshot(), lessons: [] } }), { status: 200 }));
    }));
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    await type("print(2) # more");
    await act(async () => { answer(); await tick(); });
    await act(async () => { await tick(); });
    expect(editor.value).toBe("print(2) # more");
    const reads = () => fetchMock.mock.calls.filter(([url, init]) => url === `/api/courses/${courseId}` && !(init as RequestInit | undefined)?.method).length;
    const before = reads();
    // Not dropped on the strength of a read that did not have the block.
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ course: { ...snapshot(), lessons: [] } }), { status: 200 }));
    await loadLatest();
    expect(reads()).toBe(before + 1);
    expect(editor.value).toBe("print(2) # more");
    expect(leavePage()).toBe(true);
  });

  for (const [how, newer, rendered] of [
    ["removed the lesson", () => ({ ...snapshot(), version: 2, lessons: [] }), true],
    ["created the lesson again", () => ({ ...snapshot(), version: 2, lessons: [{ ...snapshot().lessons[0], createdAt: 2000, version: 1, blocks: [{ ...opened, code: "print(9)" }] }] }), true],
    ["removed the lesson, not yet rendered,", () => ({ ...snapshot(), version: 2, lessons: [] }), false],
    ["created the lesson again, not yet rendered,", () => ({ ...snapshot(), version: 2, lessons: [{ ...snapshot().lessons[0], createdAt: 2000, version: 1, blocks: [{ ...opened, code: "print(9)" }] }] }), false],
  ] as const) {
    it(`keeps the draft for recovery when a newer snapshot ${how} before the latest version came in`, async () => {
      server.created = 1000;
      server.version = 8;
      reader = snapshot();
      await render();
      server.block = { ...server.block, code: "print(3)" };
      server.version += 1;
      await type("print(2)");
      fetchMock.mockImplementationOnce(async () => new Response("", { status: 409 }));
      await save();
      // The course read (still holding the lesson as this draft knew it) is slow.
      let answer!: () => void;
      const stale = snapshot();
      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
        answer = () => resolve(new Response(JSON.stringify({ course: stale }), { status: 200 }));
      }));
      await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
      // Folder sync meanwhile: the reader takes in a newer snapshot, which
      // React may not have rendered when the read comes in.
      if (rendered) {
        await act(async () => {
          reader = mergeCourseSnapshot(reader, newer() as unknown as Course);
          draw();
        });
        await act(async () => { answer(); await tick(); });
      } else {
        await act(async () => {
          reader = mergeCourseSnapshot(reader, newer() as unknown as Course);
          answer();
          await tick();
          draw();
        });
      }
      await act(async () => { await tick(); });
      // The older read changes neither the reader nor the draft.
      expect(reader.lessons.map((lesson) => lesson.createdAt)).toEqual(newer().lessons.map((lesson) => lesson.createdAt));
      expect(getCodeDraft(codeDraftKey(courseId, "code1", 1000))).toMatchObject({ code: "print(2)", loading: false });
      await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: reader })); });
      expect([...container.querySelectorAll(".code-draft-recovery pre")].map((pre) => pre.textContent)).toEqual(["print(2)"]);
      expect(leavePage()).toBe(true);
      discardCodeDraft(codeDraftKey(courseId, "code1", 1000));
    });
  }

  it("is handed the reader's course as the reader takes each update in, before it renders it", () => {
    const client = readFileSync(resolve(__dirname, "../src/components/course/course-detail-client.tsx"), "utf8");
    expect(client).toContain("useEffect(() => readCodeDraftsFrom(course.id, () => (removedRef.current ? { lessons: [] } : courseRef.current)), [course.id]);");
    // A removed course is known at once too, and only through markCourseRemoved.
    expect(client).toContain("removedRef.current = true;\n    setCourseRemoved(true);");
    expect(client.match(/setCourseRemoved\(/g)).toHaveLength(1);
    expect(client).toContain("courseRef.current = update(courseRef.current);\n    setCourseState(courseRef.current);");
    // No update reaches the state around the reference.
    expect(client.match(/setCourseState\(/g)).toHaveLength(1);
  });

  it("keeps the draft when the reader was opened again, on an older copy, while the latest version was read", async () => {
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 409 }));
    await save();
    let answer!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ course: snapshot() }), { status: 200 }));
    }));
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    // The learner leaves and comes back: a new reader opens on the course as
    // it was, without the version the read is about to bring.
    const older = { ...reader, lessons: reader.lessons.map((lesson) => ({ ...lesson, version: 1, blocks: [opened] })) } as unknown as Course;
    closeReader?.();
    closeReader = readCodeDraftsFrom(courseId, () => older);
    await act(async () => { answer(); await tick(); });
    await act(async () => { await tick(); });
    expect(getCodeDraft(codeDraftKey(courseId, "code1"))).toMatchObject({ code: "print(2)", loading: false });
    expect(leavePage()).toBe(true);
  });

  it("keeps the draft when the latest version cannot be read", async () => {
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 409 }));
    await save();
    fetchMock.mockImplementationOnce(async () => { throw new TypeError("offline"); });
    await loadLatest();
    expect(editor.value).toBe("print(2)");
    expect(error()).toContain("没能载入最新版本");
    expect(leavePage()).toBe(true);
  });

  it("reads the latest version after the retry of a lost save is refused without it", async () => {
    loseNextAnswer();
    await type("print(2)");
    await save();
    await type("print(5)");
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Sign in again" }), { status: 401 }));
    await save();
    expect(error()).toContain("Sign in again");
    await loadLatest();
    // The lost save had landed: that is the latest version.
    expect(editor.value).toBe("print(2)");
    expect(leavePage()).toBe(false);
  });

  it("does not show a draft of a removed lesson over the block of the lesson created again", async () => {
    server.created = 1000;
    server.version = 8;
    reader = snapshot();
    await render();
    await type("print(1) + 1");
    // Folder sync removes the lesson and creates it again under the same ids.
    server.created = 2000;
    server.version = 4;
    server.block = { ...opened, language: "javascript", code: "console.log(2)" };
    await refresh();
    expect(readerLesson().createdAt).toBe(2000);
    expect(editor.value).toBe("console.log(2)");
    expect(saveButton().textContent).toBe("已保存");
    // Typing into the new block starts its own draft.
    await type("console.log(3)");
    expect(getCodeDraft(codeDraftKey(courseId, "code1", 1000))?.code).toBe("print(1) + 1");
    // The old draft is offered for recovery, not lost; the new one is in its editor.
    await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: reader })); });
    expect([...container.querySelectorAll(".code-draft-recovery pre")].map((pre) => pre.textContent)).toEqual(["print(1) + 1"]);
    discardCodeDraft(codeDraftKey(courseId, "code1", 2000));
    expect(leavePage()).toBe(true);
    discardCodeDraft(codeDraftKey(courseId, "code1", 1000));
  });

  for (const [how, recreatedCode, loseFirst] of [
    ["with the same starter code", "print(1)", false],
    ["already holding the same code", "print(2)", false],
    ["after a save whose answer was lost", "print(1)", true],
  ] as const) {
    it(`does not save a removed lesson's draft into the lesson created again ${how}`, async () => {
      server.created = 1000;
      server.version = 8;
      reader = snapshot();
      await render();
      if (loseFirst) loseNextAnswer();
      await type("print(2)");
      if (loseFirst) await save();
      // Folder sync removes the lesson and creates it again under the same
      // ids; this reader has not seen it yet.
      server.created = 2000;
      server.version = 4;
      server.block = { ...opened, code: recreatedCode };
      await save();
      expect(sent().at(-1)).toMatchObject({ code: "print(2)", lessonCreatedAt: 1000 });
      expect(server.block.code).toBe(recreatedCode);
      // The refusal brought the new lesson: its block is shown, the old draft
      // is offered for recovery and still guarded.
      expect(readerLesson().createdAt).toBe(2000);
      expect(editor.value).toBe(recreatedCode);
      expect(getCodeDraft(codeDraftKey(courseId, "code1", 1000))).toMatchObject({ code: "print(2)", conflict: true });
      await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: reader })); });
      expect([...container.querySelectorAll(".code-draft-recovery pre")].map((pre) => pre.textContent)).toEqual(["print(2)"]);
      expect(leavePage()).toBe(true);
      discardCodeDraft(codeDraftKey(courseId, "code1", 1000));
    });
  }

  it("offers the drafts of a course that was removed", async () => {
    await type("print('mine')");
    await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: reader, removed: true })); });
    expect(container.querySelector(".code-draft-recovery pre")?.textContent).toBe("print('mine')");
    const discard = [...container.querySelectorAll<HTMLButtonElement>(".code-draft-recovery button")].find((button) => button.textContent === "丢弃")!;
    await act(async () => { discard.click(); });
    expect(container.querySelector(".code-draft-recovery")).toBeNull();
    expect(leavePage()).toBe(false);
  });

  it("words its labels and refusals in the course's language", async () => {
    await act(async () => {
      root!.render(createElement(CodeBlockInCourse, { block: readerBlock() as never, courseId, lessonVersion: readerLesson().version }));
    });
    expect(saveButton().textContent).toBe("Saved");
    expect(container.querySelector(".course-code-btn.run")?.textContent).toBe("▶ Run");
    server.block = { ...server.block, code: "print(3)" };
    server.version += 1;
    await type("print(2)");
    expect(saveButton().textContent).toBe("Save *");
    await save();
    expect(error()).toContain("changed somewhere else");
    expect(container.querySelector(".course-code-btn.discard")?.textContent).toBe("Load the latest version");
    await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: { ...reader, language: "en" }, removed: true })); });
    expect(container.querySelector(".code-draft-recovery p")?.textContent).toContain("This course was removed");
  });

  it("offers a draft whose block was turned into another type", async () => {
    await type("print('mine')");
    const turned = {
      id: courseId,
      version: 1,
      language: "zh",
      lessons: [{ id: "l1", version: 2, status: "generated", blocks: [{ id: "code1", type: "text", content: "Now text" }] }],
    } as unknown as Course;
    await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: turned })); });
    expect(container.querySelector(".code-draft-recovery pre")?.textContent).toBe("print('mine')");
    expect(leavePage()).toBe(true);
    const discard = [...container.querySelectorAll<HTMLButtonElement>(".code-draft-recovery button")].find((button) => button.textContent === "丢弃")!;
    await act(async () => { discard.click(); });
    expect(container.querySelector(".code-draft-recovery")).toBeNull();
    expect(leavePage()).toBe(false);
    // The course still has the block as code: nothing to offer.
    await type("unused");
    await act(async () => { root!.render(createElement(CodeDraftRecovery, { course: reader })); });
    expect(container.querySelector(".code-draft-recovery")).toBeNull();
  });

  it("keeps a draft when its step is left and opened again", async () => {
    await type("print(2)");
    await act(async () => { root!.render(null); });
    expect(leavePage()).toBe(true);
    await render();
    expect(editor.value).toBe("print(2)");
    expect(saveButton().textContent).toBe("保存 *");
    await save();
    expect(sent()[0]).toEqual({ type: "code", code: "print(2)", base: { code: "print(1)", language: "python" } });
  });

  it("keeps a draft typed back while its save is on the way, over a rewrite", async () => {
    const answer = holdNextAnswer(true);
    await type("print(2)");
    await act(async () => { saveButton().click(); });
    await type("print(1)");
    await rewrite({ ...server.block, code: "print(3)" });
    expect(editor.value).toBe("print(1)");
    // The draft is not dropped while its save is on the way.
    discardCodeDraft(codeDraftKey(courseId, "code1"));
    expect(getCodeDraft(codeDraftKey(courseId, "code1"))?.code).toBe("print(1)");
    await type("print(1) # mine");
    await answer();
    expect(editor.value).toBe("print(1) # mine");
    expect(saveButton().textContent).toBe("保存 *");
    await save();
    // Saved from what the first save stored; the rewrite came after it.
    expect(sent()[1]).toEqual({ type: "code", code: "print(1) # mine", base: { code: "print(2)", language: "python" } });
    expect(error()).toContain("在别处被改过");
  });

  it("keeps showing a save the reader has not taken in yet", async () => {
    const answers: Lesson[] = [];
    await act(async () => {
      root!.render(createElement(CodeBlockView, {
        block: readerBlock() as never,
        courseId,
        lessonVersion: readerLesson().version,
        onSaved: (lesson: Lesson) => { answers.push(lesson); },
      }));
    });
    await type("print(2)");
    await save();
    expect(answers.map((lesson) => lesson.version)).toEqual([2]);
    expect(editor.value).toBe("print(2)");
    expect(saveButton().textContent).toBe("已保存");
    expect(getCodeDraft(codeDraftKey(courseId, "code1"))).toBeDefined();
    // Once the reader has it, the draft is forgotten.
    reader = applySavedLesson(reader, answers[0]);
    await render();
    expect(editor.value).toBe("print(2)");
    expect(getCodeDraft(codeDraftKey(courseId, "code1"))).toBeUndefined();
  });
});
