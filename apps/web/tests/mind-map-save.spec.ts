// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A mind map saves each change after a pause. A change that is not saved (too
// large, refused, or the request failed) says so until a later change saves.
// One save is on its way at a time, each from the root the one before saved;
// a save whose outcome is unknown goes again, as it was, before anything
// newer; leaving the step saves the last edit at once, a draft that did not
// save is kept for when the step opens again, and closing the page asks first.

const editor = vi.hoisted(() => ({
  root: null as unknown,
  emit: (() => {}) as (op: unknown) => void,
  opened: null as unknown,
}));
vi.mock("@/lib/browser-script-loader", () => ({
  loadBrowserScript: async () => {
    // Mind Elixir 5's contract: options to the constructor, the map to init.
    class FakeMindElixir {
      static LEFT = 0;
      static RIGHT = 1;
      static SIDE = 2;
      constructor(options: Record<string, unknown>) {
        if ("data" in options) throw new Error("Mind Elixir takes the map in init, not in its options");
      }
      init(data: { nodeData: unknown }) {
        const copy = JSON.parse(JSON.stringify(data)) as { nodeData?: unknown };
        if (!copy?.nodeData) return new Error("MindElixir: `data` is required");
        editor.opened = copy.nodeData;
        return undefined;
      }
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
const { sameJson } = await import("@/components/course/mind-map-saves");
const { replaceCourseBlock } = await import("@/lib/courses/replace-block");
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

// The server as the route and saveMindMapRoot answer: a root it holds is
// saved; otherwise it must hold the save's base; it answers with the block.
const server = { stored: small as unknown };
const savedResponse = (savedRoot: unknown) =>
  new Response(JSON.stringify({ ok: true, block: { id: blockId, type: "mind_map", title: "Map", root: savedRoot } }), { status: 200 });
function serve(body: { root: unknown; base: unknown }): Response {
  if (sameJson(server.stored, body.root)) return savedResponse(server.stored);
  if (!sameJson(server.stored, body.base)) return new Response(JSON.stringify({ code: "stale" }), { status: 409 });
  server.stored = body.root;
  return savedResponse(body.root);
}
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as { root: unknown; base: unknown };
const sent = (index: number) => bodyOf(fetchMock.mock.calls[index][1] as RequestInit);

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
// Hiding the page saves every map with a change left.
async function hidePage() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  visibility.mockRestore();
  await pause(0);
}
const leavePage = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(async () => {
  blockSeq += 1;
  blockId = `b${blockSeq}`;
  server.stored = small;
  fetchMock.mockReset().mockImplementation(async (_url: string, init: RequestInit) => serve(bodyOf(init)));
  onSaved.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  editor.root = small;
  editor.opened = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  await mount();
});

afterEach(async () => {
  await unmount();
  await pause(0);
  // Drafts a test left unsaved (a refused save keeps its draft) are saved
  // now, so the next test starts with no map left to save.
  fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
    new Response(JSON.stringify({ ok: true, block: { id: url.split("/").pop(), type: "mind_map", root: bodyOf(init).root } }), { status: 200 }));
  await hidePage();
  expect(leavePage()).toBe(false);
  container.remove();
  vi.unstubAllGlobals();
});

describe("mind map saving", () => {
  it("opens the map through the editor's init", () => {
    expect(editor.opened).toEqual(small);
  });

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
    expect(server.stored).toEqual({ ...small, topic: "Waves 4" });
  });

  it("sends one save at a time, each from the root the one before saved", async () => {
    let answerFirst: () => void = () => {};
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) =>
      new Promise<Response>((resolve) => { answerFirst = () => resolve(serve(bodyOf(init))); }));
    const first = { ...small, topic: "Waves 1" };
    const second = { ...small, topic: "Waves 2" };
    await change(first);
    await change(second);
    // The second waits for the first: it cannot land before it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual({ type: "mind_map", root: first, base: small });

    await act(async () => { answerFirst(); });
    await pause(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual({ type: "mind_map", root: second, base: first });
    expect(status()).toBe("");
    expect(server.stored).toEqual(second);
    // The reader's copy of the course gets each saved block.
    expect(onSaved.mock.calls.map(([block]) => block.root.topic)).toEqual(["Waves 1", "Waves 2"]);
    expect(onSaved.mock.calls[1][0]).toMatchObject({ id: blockId, title: "Map" });
  });

  it("says when the map changed elsewhere", async () => {
    server.stored = { ...small, topic: "Changed by the assistant" };
    await change({ ...small, topic: "Waves 1" });
    expect(status()).toBe(t.mindMapConflict);
  });

  it.each([
    ["landed before the connection dropped", true],
    ["never reached the server", false],
  ] as const)("saves the next edit after a save whose answer was lost (it %s)", async (_label, landed) => {
    const first = { ...small, topic: "Waves 1" };
    const second = { ...small, topic: "Waves 2" };
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      if (landed) serve(bodyOf(init));
      throw new TypeError("connection reset");
    });
    await change(first);
    expect(status()).toBe(t.mindMapSaveFailed);
    expect(server.stored).toEqual(landed ? first : small);

    await change(second);
    // The lost save goes again as it was, then the edit after it.
    expect(sent(1)).toEqual({ type: "mind_map", root: first, base: small });
    expect(sent(2)).toEqual({ type: "mind_map", root: second, base: first });
    expect(server.stored).toEqual(second);
    expect(status()).toBe("");
  });

  it("does not take a save as done when its answer cannot be read", async () => {
    const first = { ...small, topic: "Waves 1" };
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      serve(bodyOf(init));
      return new Response('{"ok":true,"block":{"id"', { status: 200 });
    });
    await change(first);
    expect(status()).toBe(t.mindMapSaveFailed);
    expect(onSaved).not.toHaveBeenCalled();
    expect(leavePage()).toBe(true);

    // Leaving the step settles it: the same save again, now answered.
    await unmount();
    await pause(0);
    expect(sent(1)).toEqual({ type: "mind_map", root: first, base: small });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ root: first }), expect.any(Function));
    expect(leavePage()).toBe(false);
  });

  it("retries a save the server failed, but not one it refused", async () => {
    const first = { ...small, topic: "Waves 1" };
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 503 }));
    await change(first);
    await change({ ...small, topic: "Waves 2" });
    expect(sent(1).root).toEqual(first);

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 400 }));
    await change({ ...small, topic: "Waves 3" });
    await change({ ...small, topic: "Waves 4" });
    const topics = fetchMock.mock.calls.map((_call, index) => (sent(index).root as { topic: string }).topic);
    expect(topics.at(-1)).toBe("Waves 4");
    expect(topics.filter((topic) => topic === "Waves 3")).toHaveLength(1);
  });

  it("saves the last edit at once when the step is left", async () => {
    const last = { ...small, topic: "Waves (last)" };
    await edit(last);
    expect(fetchMock).not.toHaveBeenCalled();
    await unmount();
    await pause(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0).root).toEqual(last);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: blockId, root: last }), expect.any(Function));
    // Nothing is left to keep: opening the step again starts from its props.
    await mount();
    expect(editor.opened).toEqual(small);
  });

  it("saves the last edit at once when the page is hidden", async () => {
    const last = { ...small, topic: "Waves (hidden)" };
    await edit(last);
    await hidePage();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(server.stored).toEqual(last);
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
    expect(sent(1)).toEqual({ type: "mind_map", root: draft, base: small });
    expect(sent(2)).toEqual({ type: "mind_map", root: next, base: draft });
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
  it("gets a saved block only while it still holds the map the save started from", async () => {
    const first = { ...small, topic: "Waves 1" };
    await change(first);
    const [block, isCurrent] = onSaved.mock.calls[0] as [{ id: string }, (current: unknown) => boolean];
    // Keys in another order (as jsonb returns them) are the same map.
    expect(isCurrent({ id: blockId, type: "mind_map", root: { children: [], topic: "Waves", id: "r" } })).toBe(true);
    expect(isCurrent({ id: blockId, type: "text", content: "Turned into text by the assistant" })).toBe(false);
    expect(isCurrent({ id: blockId, type: "mind_map", root: { ...small, topic: "Rewritten" } })).toBe(false);

    const lesson = (blocks: unknown[]) => ({ id: "l1", blocks });
    const transformed = { lessons: [lesson([{ id: blockId, type: "text", content: "Now text" }])] } as never;
    expect(replaceCourseBlock(transformed, block as never, isCurrent as never)).toBe(transformed);
    const current = { lessons: [lesson([{ id: blockId, type: "mind_map", root: small }])] } as never;
    const replaced = replaceCourseBlock(current, block as never, isCurrent as never) as unknown as { lessons: { blocks: unknown[] }[] };
    expect(replaced.lessons[0].blocks[0]).toBe(block);
  });

  it("is updated through those checks by the reader", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
    const renderer = read("src/components/course/block-renderer.tsx");
    expect(renderer).toMatch(/block\.type === "mind_map"\) return <MindMapBlockView block=\{block\} courseId=\{courseId\} onBlockUpdated=\{onBlockUpdated\} \/>/);
    expect(renderer).toMatch(/<MindMapBlockRenderer block=\{block\} courseId=\{courseId\} onSaved=\{onBlockUpdated\} \/>/);
    expect(read("src/components/course/course-detail-client.tsx")).toMatch(/setCourse\(\(prev\) => replaceCourseBlock\(prev, next, isCurrent\)\)/);
    expect(read("src/components/course/code-block-view.tsx")).toMatch(/\(current\) => current\.type === "code"\);/);
  });
});
