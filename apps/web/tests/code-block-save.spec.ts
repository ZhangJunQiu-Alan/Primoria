// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A learner's code is saved over the source (and language) their editor
// started from: a save that arrives after the assistant rewrote the block, or
// after another save, is refused and the learner's code stays in the editor;
// a save whose answer was lost goes again, as it was, before anything newer;
// each saved lesson goes to the reader's copy of the course.

const editor = vi.hoisted(() => ({ value: "", onChange: (_value: string) => {} }));
vi.mock("next/dynamic", () => ({
  default: () => (props: { value: string; onChange: (value: string) => void }) => {
    editor.value = props.value;
    editor.onChange = props.onChange;
    return null;
  },
}));

const { CodeBlockView } = await import("@/components/course/code-block-view");

type Block = { id: string; type: "code"; title: string; language: string; explanation: string; code: string; originalCode?: string };
const opened: Block = { id: "code1", type: "code", title: "Loop", language: "python", explanation: "Run it", code: "print(1)" };
const fetchMock = vi.fn();
const onSaved = vi.fn();
const server = { block: opened as Block, version: 1 };
let root: Root | null = null;
let container: HTMLDivElement;

// The server as the route and saveCodeBlockSource answer.
function serve(body: { code: string; base: { code: string; language: string } }): Response {
  const answer = () => {
    const lesson = { id: "l1", version: server.version, blocks: [server.block] };
    return new Response(JSON.stringify({ ok: true, block: server.block, lesson }), { status: 200 });
  };
  if (server.block.code === body.code) return answer();
  if (server.block.code !== body.base.code || server.block.language !== body.base.language) {
    return new Response(JSON.stringify({ error: "changed", code: "stale" }), { status: 409 });
  }
  server.block = { ...server.block, code: body.code, originalCode: server.block.originalCode ?? server.block.code };
  server.version += 1;
  return answer();
}
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as { type: string; code: string; base: { code: string; language: string } };
const sent = () => fetchMock.mock.calls.map(([, init]) => bodyOf(init as RequestInit));

function render(block: Block) {
  return act(async () => {
    root!.render(createElement(CodeBlockView, { block: block as never, courseId: "c1", onSaved }));
  });
}
const type = (code: string) => act(async () => { editor.onChange(code); });
const saveButton = () => container.querySelector<HTMLButtonElement>(".course-code-btn.save")!;
async function save() {
  await act(async () => { saveButton().click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const error = () => container.querySelector(".course-code-save-error")?.textContent ?? "";
const leavePage = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(async () => {
  server.block = opened;
  server.version = 1;
  fetchMock.mockReset().mockImplementation(async (_url: string, init: RequestInit) => serve(bodyOf(init)));
  onSaved.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await render(opened);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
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
  });

  it("keeps the learner's code when the assistant rewrote the block first", async () => {
    await type("print('mine')");
    server.block = { ...opened, language: "javascript", code: "console.log(1)" };
    await save();
    expect(sent()[0].base).toEqual({ code: "print(1)", language: "python" });
    expect(server.block.code).toBe("console.log(1)");
    expect(error()).toContain("在别处被改过");
    expect(editor.value).toBe("print('mine')");
    expect(onSaved).not.toHaveBeenCalled();
    expect(leavePage()).toBe(true);
  });

  it("takes in a rewrite while the editor is clean, and saves from it", async () => {
    await render({ ...opened, language: "javascript", code: "console.log(1)" });
    server.block = { ...opened, language: "javascript", code: "console.log(1)" };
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
});
