// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Course, Lesson } from "@/lib/courses/types";

// With the editor the app ships (@uiw/react-codemirror), what the learner
// sees, the draft and what a save sends stay one text: the wrapper applies a
// new value ~200 ms late while the learner is typing, so the editor itself
// takes in a rewrite in the commit that shows it.

vi.mock("next/dynamic", async () => {
  const codemirror = await import("@uiw/react-codemirror");
  return { default: () => codemirror.default };
});

// Layout APIs jsdom lacks, which CodeMirror measures with.
for (const proto of [Range.prototype, Element.prototype] as unknown as { getClientRects?: () => unknown }[]) {
  proto.getClientRects ??= () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
}
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const { EditorView } = await import("@uiw/react-codemirror");
const { CodeBlockView } = await import("@/components/course/code-block-view");
const { codeDraftKey, discardCodeDraft, getCodeDraft } = await import("@/components/course/code-drafts");
const { applySavedLesson, mergeCourseSnapshot } = await import("@/lib/courses/reader-merge");

type Block = { id: string; type: "code"; title: string; language: string; explanation: string; code: string };
const opened: Block = { id: "code1", type: "code", title: "Print", language: "python", explanation: "Run it", code: "print(0)" };
const server = { block: opened as Block, version: 1 };
const fetchMock = vi.fn();
let reader: Course;
let root: Root;
let container: HTMLDivElement;
let courseId = "cm0";
let run = 0;

function serve(body: { code: string; base: { code: string; language: string } }): Response {
  const lesson = () => ({ id: "l1", version: server.version, status: "generated", blocks: [server.block] });
  if (server.block.code === body.code && server.block.language === body.base.language) {
    return new Response(JSON.stringify({ ok: true, block: server.block, lesson: lesson() }), { status: 200 });
  }
  if (server.block.code !== body.base.code || server.block.language !== body.base.language) {
    return new Response(JSON.stringify({ error: "changed", code: "stale", lesson: lesson() }), { status: 409 });
  }
  server.block = { ...server.block, code: body.code };
  server.version += 1;
  return new Response(JSON.stringify({ ok: true, block: server.block, lesson: lesson() }), { status: 200 });
}
const snapshot = () =>
  ({ id: courseId, version: 1, lessons: [{ id: "l1", version: server.version, status: "generated", blocks: [server.block] }] }) as unknown as Course;
function draw() {
  root.render(createElement(CodeBlockView, {
    block: reader.lessons[0].blocks?.[0] as never,
    courseId,
    lessonVersion: reader.lessons[0].version,
    onSaved: (lesson: Lesson) => {
      reader = applySavedLesson(reader, lesson);
      draw();
    },
  }));
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function mount() {
  await act(async () => { draw(); });
  // next/dynamic is replaced, but the editor view is created in an effect.
  for (let i = 0; i < 20 && !container.querySelector(".cm-editor"); i += 1) await act(async () => { await tick(10); });
}
const view = () => EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
const shown = () => view().state.doc.toString();
const draft = () => getCodeDraft(codeDraftKey(courseId, "code1"));
/** The learner types: a transaction from the editor, not from a new value. */
const typeAll = (text: string) => act(async () => {
  view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: text }, userEvent: "input.type" });
});
const append = (text: string) => act(async () => {
  view().dispatch({ changes: { from: view().state.doc.length, insert: text }, userEvent: "input.type" });
});
async function rewrite(block: Block) {
  server.block = block;
  server.version += 1;
  await act(async () => {
    reader = mergeCourseSnapshot(reader, snapshot());
    draw();
  });
}

beforeEach(async () => {
  courseId = `cm${++run}`;
  server.block = opened;
  server.version = 1;
  reader = snapshot();
  fetchMock.mockReset().mockImplementation(async (_url: string, init: RequestInit) => serve(JSON.parse(init.body as string)));
  vi.stubGlobal("fetch", fetchMock);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await mount();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  discardCodeDraft(codeDraftKey(courseId, "code1"));
  vi.unstubAllGlobals();
});

describe("the code editor as shipped", () => {
  it("takes in a rewrite while the learner is typing, so later keys and the save go to what is shown", async () => {
    await typeAll("print(1)");
    await rewrite({ ...opened, language: "javascript", code: "console.log(2)" });
    // Unsaved work stays in front of the rewrite.
    expect(shown()).toBe("print(1)");
    // Typed back to the code it opened with: nothing is lost by showing the
    // rewrite, which the editor shows at once, mid-typing.
    await typeAll("print(0)");
    expect(shown()).toBe("console.log(2)");
    expect(draft()).toBeUndefined();
    await append("\nprint(3)");
    expect(shown()).toBe("console.log(2)\nprint(3)");
    expect(draft()).toMatchObject({ code: "console.log(2)\nprint(3)", base: { code: "console.log(2)", language: "javascript" } });
    // Past the wrapper's typing window nothing changes under the learner.
    await act(async () => { await tick(300); });
    expect(shown()).toBe("console.log(2)\nprint(3)");
    expect(container.querySelector(".course-code-lang")?.textContent).toBe("javascript");
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.save")!.click(); await tick(); });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({ type: "code", code: "console.log(2)\nprint(3)", base: { code: "console.log(2)", language: "javascript" } });
  });

  it("shows a rewrite with CRLF or CR line breaks as it saves it, typed into at once", async () => {
    for (const [index, source] of ["print(1)\r\nprint(2)", "print(1)\rprint(2)"].entries()) {
      await rewrite({ ...opened, code: source });
      expect(shown()).toBe("print(1)\nprint(2)");
      await append(`\nprint(${3 + index})`);
      await act(async () => { await tick(300); });
      // The wrapper's late update does not take the typed line back out.
      expect(shown()).toBe(`print(1)\nprint(2)\nprint(${3 + index})`);
      expect(draft()).toMatchObject({ code: `print(1)\nprint(2)\nprint(${3 + index})`, base: { code: source } });
      await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.save")!.click(); await tick(); });
      const body = JSON.parse(fetchMock.mock.calls.at(-1)![1].body as string);
      expect(body).toEqual({ type: "code", code: `print(1)\nprint(2)\nprint(${3 + index})`, base: { code: source, language: "python" } });
      await act(async () => { await tick(300); });
      expect(shown()).toBe(`print(1)\nprint(2)\nprint(${3 + index})`);
      expect(container.querySelector(".course-code-btn.save")?.textContent).not.toContain("*");
    }
  });

  it("shows a draft discarded for the latest version at once", async () => {
    server.block = { ...opened, code: "print(5)" };
    server.version += 1;
    await typeAll("print(1)");
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.save")!.click(); await tick(); });
    expect(shown()).toBe("print(1)");
    await act(async () => { container.querySelector<HTMLButtonElement>(".course-code-btn.discard")!.click(); });
    expect(shown()).toBe("print(5)");
    await append("\n# more");
    expect(draft()).toMatchObject({ code: "print(5)\n# more", base: { code: "print(5)", language: "python" } });
  });
});
