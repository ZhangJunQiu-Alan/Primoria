// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A mind map saves each change after a pause. A change that is not saved (too
// large, refused, or the request failed) says so until a later change saves.
// One save is on its way at a time, each from the root the one before saved;
// leaving the step saves the last edit at once, a draft that did not save is
// kept for when the step opens again, and closing the page asks first.

const editor = vi.hoisted(() => ({
  root: null as unknown,
  emit: (() => {}) as (op: unknown) => void,
  opened: null as unknown,
}));
vi.mock("@/lib/browser-script-loader", () => ({
  loadBrowserScript: async () => {
    class FakeMindElixir {
      static LEFT = 0;
      static RIGHT = 1;
      static SIDE = 2;
      constructor(opts: { data: { nodeData: unknown } }) {
        editor.opened = opts.data.nodeData;
      }
      init() {}
      destroy() {}
      getData() {
        return { nodeData: editor.root };
      }
      bus = { addListener: (_event: string, cb: (op: unknown) => void) => { editor.emit = cb; } };
    }
    return { default: FakeMindElixir };
  },
}));

const { MindMapBlockRenderer } = await import("@/components/course/mind-map-block-renderer");
const { I18nProvider } = await import("@/lib/i18n/client");
const { getDictionary } = await import("@/lib/i18n/dictionaries");
const { MAX_MIND_MAP_BYTES } = await import("@/lib/courses/block-limits");

const t = getDictionary("en").course;
const small = { id: "r", topic: "Waves", children: [] };
const large = { id: "r", topic: "字".repeat(Math.ceil(MAX_MIND_MAP_BYTES / 3) + 10), children: [] };
const fetchMock = vi.fn();
const onSaved = vi.fn();
let root: Root | null = null;
let container: HTMLDivElement;
let blockSeq = 0;
let blockId = "";

// The server answers a save with the whole block, as it stored it.
const savedResponse = (savedRoot: unknown) =>
  new Response(JSON.stringify({ ok: true, block: { id: blockId, type: "mind_map", title: "Map", root: savedRoot } }), { status: 200 });
const sent = (index: number) => JSON.parse((fetchMock.mock.calls[index][1] as RequestInit).body as string) as { root: unknown; base: unknown };

const status = () => container.querySelector(".course-mind-map-save")?.textContent ?? "";
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
async function edit(next: unknown) {
  editor.root = next;
  await act(async () => { editor.emit({ name: "edit" }); });
}
async function change(next: unknown) {
  await edit(next);
  await pause(350);
}
async function mount() {
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(
      I18nProvider,
      { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
      createElement(MindMapBlockRenderer, { block: { id: blockId, type: "mind_map", root: small } as never, courseId: "c1", onSaved }),
    ));
  });
  await pause(0);
}
async function unmount() {
  await act(async () => root?.unmount());
  root = null;
}
const leavePage = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(async () => {
  blockSeq += 1;
  blockId = `b${blockSeq}`;
  fetchMock.mockReset().mockImplementation(async (_url: string, init: RequestInit) => savedResponse(JSON.parse(init.body as string).root));
  onSaved.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  editor.root = small;
  container = document.createElement("div");
  document.body.appendChild(container);
  await mount();
});

afterEach(async () => {
  await unmount();
  await pause(0);
  container.remove();
  vi.unstubAllGlobals();
});

describe("mind map saving", () => {
  it("reports a change it could not save until a later change saves", async () => {
    await change({ ...small, topic: "Waves 1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(status()).toBe("");

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "too_large" }), { status: 413 }));
    await change({ ...small, topic: "Waves 2" });
    expect(status()).toBe(t.mindMapTooLarge);

    // Past the limit it is not sent at all, and still reads as unsaved.
    await change(large);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(status()).toBe(t.mindMapTooLarge);

    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await change({ ...small, topic: "Waves 3" });
    expect(status()).toBe(t.mindMapSaveFailed);

    await change({ ...small, topic: "Waves 4" });
    expect(status()).toBe("");
  });

  it("sends one save at a time, each from the root the one before saved", async () => {
    let answerFirst: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answerFirst = resolve; }));
    const first = { ...small, topic: "Waves 1" };
    const second = { ...small, topic: "Waves 2" };
    await change(first);
    await change(second);
    // The second waits for the first: it cannot land before it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual({ type: "mind_map", root: first, base: small });

    await act(async () => { answerFirst(savedResponse(first)); });
    await pause(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual({ type: "mind_map", root: second, base: first });
    expect(status()).toBe("");
    // The reader's copy of the course gets each saved block.
    expect(onSaved.mock.calls.map(([block]) => block.root.topic)).toEqual(["Waves 1", "Waves 2"]);
    expect(onSaved.mock.calls[1][0]).toMatchObject({ id: blockId, title: "Map" });
  });

  it("says when the map changed elsewhere", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "stale" }), { status: 409 }));
    await change({ ...small, topic: "Waves 1" });
    expect(status()).toBe(t.mindMapConflict);
  });

  it("saves the last edit at once when the step is left", async () => {
    const last = { ...small, topic: "Waves (last)" };
    await edit(last);
    expect(fetchMock).not.toHaveBeenCalled();
    await unmount();
    await pause(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0).root).toEqual(last);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: blockId, root: last }));
    // Nothing is left to keep: opening the step again starts from its props.
    await mount();
    expect(editor.opened).toEqual(small);
  });

  it("keeps a draft that did not save, and shows why, when the step opens again", async () => {
    const draft = { ...small, topic: "Waves (draft)" };
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await edit(draft);
    await unmount();
    await pause(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await mount();
    expect(editor.opened).toEqual(draft);
    expect(status()).toBe(t.mindMapSaveFailed);

    const next = { ...draft, topic: "Waves (again)" };
    await change(next);
    expect(sent(1)).toEqual({ type: "mind_map", root: next, base: small });
    expect(status()).toBe("");
  });

  it("asks before the page is closed while a change is not saved", async () => {
    expect(leavePage()).toBe(false);
    await edit({ ...small, topic: "Waves 1" });
    expect(leavePage()).toBe(true);
    await pause(350);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(leavePage()).toBe(false);
  });
});

describe("the reader's copy of the course", () => {
  it("gets the mind map's saved block, as it gets saved code", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src/components/course/block-renderer.tsx"), "utf8");
    expect(source).toMatch(/block\.type === "mind_map"\) return <MindMapBlockView block=\{block\} courseId=\{courseId\} onBlockUpdated=\{onBlockUpdated\} \/>/);
    expect(source).toMatch(/<MindMapBlockRenderer block=\{block\} courseId=\{courseId\} onSaved=\{onBlockUpdated\} \/>/);
  });
});
