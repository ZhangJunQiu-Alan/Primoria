// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The mind map opens in the real editor (the installed Mind Elixir, the same
// version the page loads from the CDN, run offline): its map is given to
// init, and every way it changes the map reaches the save: operations it
// reports, undo and redo (which it does not report), and a topic still open
// for typing when the page is hidden or the step is left.

type Instance = {
  container: HTMLElement;
  findEle: (id: string) => HTMLElement;
  setNodeTopic: (el: HTMLElement, topic: string) => Promise<void>;
  addChild: (el?: HTMLElement, node?: { id: string; topic: string }) => Promise<void>;
  beginEdit: (el: HTMLElement) => void;
  insertSibling: (type: "before" | "after", el?: HTMLElement, node?: { id: string; topic: string }) => void;
  undo: () => void;
  redo: () => void;
};
type Node = { id: string; topic: string; children?: Node[] };

const start: Node = { id: "r", topic: "Waves", children: [{ id: "a", topic: "Amplitude" }] };
const instances: Instance[] = [];
const server = { stored: start as unknown, version: 1 };
const fetchMock = vi.fn(async (url: string, request: RequestInit) => {
  const { root } = JSON.parse(request.body as string) as { root: unknown };
  if (JSON.stringify(root) !== JSON.stringify(server.stored)) {
    server.stored = root;
    server.version += 1;
  }
  const block = { id: url.split("/").pop(), type: "mind_map", root };
  return new Response(JSON.stringify({ ok: true, block, lesson: { id: "l1", version: server.version, blocks: [block] } }), { status: 200 });
});
const sent = () => fetchMock.mock.calls.map(([, request]) => JSON.parse(request.body as string) as { root: Node; base: Node });
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const innerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText");

let root: Root | null = null;
let container: HTMLDivElement;
let editor: Instance;
let blockSeq = 0;

beforeAll(() => {
  const pinned = readFileSync(join(process.cwd(), "src/components/course/mind-map-block-renderer.tsx"), "utf8").match(/mind-elixir@([\d.]+)\//)?.[1];
  const installed = JSON.parse(readFileSync(join(process.cwd(), "node_modules/mind-elixir/package.json"), "utf8")).version;
  expect(installed).toBe(pinned);
  // The CDN script's global, from the installed bundle.
  (0, eval)(`${readFileSync(join(process.cwd(), "node_modules/mind-elixir/dist/MindElixir.iife.js"), "utf8")}\nglobalThis.MindElixir = MindElixir;`);
  const MindElixir = (globalThis as unknown as { MindElixir: { default: { prototype: { init: (...args: unknown[]) => unknown } } } }).MindElixir;
  const init = MindElixir.default.prototype.init;
  MindElixir.default.prototype.init = function (this: Instance, ...args: unknown[]) {
    instances.push(this);
    return init.apply(this, args);
  };
  // Browser APIs jsdom lacks, which the editor reads: the topic box's text
  // is read through innerText.
  Object.defineProperty(HTMLElement.prototype, "innerText", {
    configurable: true,
    get(this: HTMLElement) { return this.textContent ?? ""; },
    set(this: HTMLElement, value: string) { this.textContent = value; },
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  if (innerText) Object.defineProperty(HTMLElement.prototype, "innerText", innerText);
  else delete (HTMLElement.prototype as { innerText?: string }).innerText;
});

async function mount() {
  const { MindMapBlockRenderer } = await import("@/components/course/mind-map-block-renderer");
  const { I18nProvider } = await import("@/lib/i18n/client");
  const { getDictionary } = await import("@/lib/i18n/dictionaries");
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(
      I18nProvider,
      { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
      createElement(MindMapBlockRenderer, { block: { id: `mm${blockSeq}`, type: "mind_map", root: start } as never, courseId: "c1" }),
    ));
  });
  await pause(0);
  editor = instances.at(-1)!;
}
async function unmount() {
  await act(async () => root?.unmount());
  root = null;
  await pause(0);
}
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
// The topic box the editor opens on a node, typed into.
async function type(nodeId: string, text: string) {
  await act(async () => { editor.beginEdit(editor.findEle(nodeId)); });
  const box = container.querySelector<HTMLElement>("#input-box");
  expect(box).not.toBeNull();
  box!.textContent = text;
  return box!;
}
// A topic renamed as a learner does it: typed into the box, which then loses focus.
async function rename(nodeId: string, text: string) {
  const box = await type(nodeId, text);
  await act(async () => { box.dispatchEvent(new FocusEvent("blur")); });
}

beforeEach(async () => {
  blockSeq += 1;
  server.stored = start;
  server.version = 1;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  await mount();
});

afterEach(async () => {
  await unmount();
  container.remove();
  expect(leavePage()).toBe(false);
  vi.unstubAllGlobals();
});

describe("the real mind map editor", () => {
  it("opens the map and saves an edit made in it", async () => {
    const failures = vi.spyOn(console, "error");
    await unmount();
    await mount();
    expect(failures).not.toHaveBeenCalled();
    failures.mockRestore();
    expect(container.textContent).toContain("Waves");
    expect(container.textContent).toContain("Amplitude");

    // Edits made through the editor's own API: setNodeTopic changes the map
    // without reporting it, addChild reports, and the save carries both.
    await act(async () => {
      await editor.setNodeTopic(editor.findEle("r"), "Waves and tides");
      await editor.addChild(editor.findEle("a"), { id: "f", topic: "Frequency" });
    });
    await pause(350);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].root).toMatchObject({ id: "r", topic: "Waves and tides", children: [{ id: "a", topic: "Amplitude", children: [{ id: "f", topic: "Frequency" }] }] });
    expect(sent()[0].base).toEqual(start);
  });

  it("saves what undo and redo restore, from the keyboard too", async () => {
    await rename("r", "Tides");
    await pause(350);
    expect(sent().map(({ root }) => root.topic)).toEqual(["Tides"]);

    // Ctrl+Z on the map, after the edit saved: the map before it is saved.
    await act(async () => { editor.container.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })); });
    await pause(350);
    expect(sent().map(({ root }) => root.topic)).toEqual(["Tides", "Waves"]);
    expect(sent()[1].base.topic).toBe("Tides");
    expect(server.stored).toMatchObject({ topic: "Waves" });

    await act(async () => { editor.redo(); });
    await pause(350);
    expect(server.stored).toMatchObject({ topic: "Tides" });

    // Undone before the edit's save went out: the save carries the map as
    // undo left it, not the edit.
    await rename("r", "Oceans");
    await act(async () => { editor.undo(); });
    await pause(350);
    expect(server.stored).toMatchObject({ topic: "Tides" });
    expect(sent().every(({ root }) => root.topic !== "Oceans")).toBe(true);
  });

  it("does not save on opening a topic, and saves it once taken in", async () => {
    const box = await type("a", "Amplitude (m)");
    await pause(350);
    expect(sent()).toHaveLength(0);
    // Typed but not taken in yet: closing the page asks first.
    expect(leavePage()).toBe(true);

    await act(async () => { box.dispatchEvent(new FocusEvent("blur")); });
    await pause(350);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].root.children?.[0].topic).toBe("Amplitude (m)");
  });

  it("takes in and saves a topic still open when the page is hidden", async () => {
    await type("a", "Amplitude (m)");
    await hidePage();
    expect(container.querySelector("#input-box")).toBeNull();
    expect(sent()).toHaveLength(1);
    expect(server.stored).toMatchObject({ children: [{ id: "a", topic: "Amplitude (m)" }] });
    // The editor holds what was saved: nothing is left to save.
    expect(editor.findEle("a").textContent).toBe("Amplitude (m)");
    expect(leavePage()).toBe(false);
  });

  it("saves the topic typed into a node just added, which opens before its insertion is reported", async () => {
    await act(async () => { await editor.addChild(editor.findEle("a"), { id: "g", topic: "Peak" }); });
    // Enter on a node below the first level: the editor opens the new
    // sibling's topic, then reports the insertion.
    const ops: string[] = [];
    (editor as unknown as { bus: { addListener: (name: string, cb: (op: { name: string }) => void) => void } }).bus
      .addListener("operation", (op) => ops.push(op.name));
    await act(async () => { editor.insertSibling("after", editor.findEle("g")); });
    expect(ops).toEqual(["beginEdit", "insertSibling"]);
    const box = container.querySelector<HTMLElement>("#input-box");
    expect(box).not.toBeNull();
    box!.textContent = "Trough";
    expect(leavePage()).toBe(true);
    await hidePage();
    expect(server.stored).toMatchObject({ children: [{ id: "a", topic: "Amplitude", children: [{ id: "g", topic: "Peak" }, { topic: "Trough" }] }] });
    expect(leavePage()).toBe(false);
  });

  it("saves a topic still open when the step is left", async () => {
    await type("r", "Waves (typed)");
    await unmount();
    expect(sent()).toHaveLength(1);
    expect(server.stored).toMatchObject({ topic: "Waves (typed)" });
  });

  it("saves nothing for a topic left as it was, emptied, or restored with Escape", async () => {
    const unchanged = await type("a", "Amplitude");
    expect(leavePage()).toBe(false);
    await hidePage();
    // Left open: there is nothing to take in.
    expect(unchanged.isConnected).toBe(true);
    await act(async () => { unchanged.dispatchEvent(new FocusEvent("blur")); });
    const emptied = await type("a", "   ");
    expect(leavePage()).toBe(false);
    await hidePage();
    expect(emptied.isConnected).toBe(true);
    await act(async () => { emptied.dispatchEvent(new FocusEvent("blur")); });
    const box = await type("a", "Typed then cancelled");
    expect(leavePage()).toBe(true);
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(leavePage()).toBe(false);
    await unmount();
    expect(sent()).toHaveLength(0);
  });
});
