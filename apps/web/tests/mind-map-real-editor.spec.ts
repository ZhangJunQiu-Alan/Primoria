// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

// The mind map opens in the real editor (the installed Mind Elixir, the same
// version the page loads from the CDN, run offline): its map is given to
// init, and an edit there reaches the save as the editor reports it.

type Instance = {
  findEle: (id: string) => HTMLElement;
  setNodeTopic: (el: HTMLElement, topic: string) => Promise<void>;
  addChild: (el?: HTMLElement, node?: { id: string; topic: string }) => Promise<void>;
};

describe("the real mind map editor", () => {
  it("opens the map and saves an edit made in it", async () => {
    const pinned = readFileSync(join(process.cwd(), "src/components/course/mind-map-block-renderer.tsx"), "utf8").match(/mind-elixir@([\d.]+)\//)?.[1];
    const installed = JSON.parse(readFileSync(join(process.cwd(), "node_modules/mind-elixir/package.json"), "utf8")).version;
    expect(installed).toBe(pinned);

    // The CDN script's global, from the installed bundle.
    (0, eval)(`${readFileSync(join(process.cwd(), "node_modules/mind-elixir/dist/MindElixir.iife.js"), "utf8")}\nglobalThis.MindElixir = MindElixir;`);
    const MindElixir = (globalThis as unknown as { MindElixir: { default: { prototype: { init: (...args: unknown[]) => unknown } } } }).MindElixir;
    const instances: Instance[] = [];
    const init = MindElixir.default.prototype.init;
    MindElixir.default.prototype.init = function (this: Instance, ...args: unknown[]) {
      instances.push(this);
      return init.apply(this, args);
    };
    // Browser APIs jsdom lacks, which the editor only reads.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const failures = vi.spyOn(console, "error");
    const fetchMock = vi.fn(async (_url: string, request: RequestInit) => {
      const { root } = JSON.parse(request.body as string);
      return new Response(JSON.stringify({ ok: true, block: { id: "mm", type: "mind_map", root } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { MindMapBlockRenderer } = await import("@/components/course/mind-map-block-renderer");
    const { I18nProvider } = await import("@/lib/i18n/client");
    const { getDictionary } = await import("@/lib/i18n/dictionaries");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const block = { id: "mm", type: "mind_map", root: { id: "r", topic: "Waves", children: [{ id: "a", topic: "Amplitude" }] } };
    await act(async () => {
      root.render(createElement(
        I18nProvider,
        { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
        createElement(MindMapBlockRenderer, { block: block as never, courseId: "c1" }),
      ));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(failures).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(container.textContent).toContain("Waves");
    expect(container.textContent).toContain("Amplitude");

    // Edits made through the editor's own API, which reports each operation.
    const [editor] = instances;
    await act(async () => {
      await editor.setNodeTopic(editor.findEle("r"), "Waves and tides");
      await editor.addChild(editor.findEle("a"), { id: "f", topic: "Frequency" });
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(sent.root).toMatchObject({ id: "r", topic: "Waves and tides", children: [{ id: "a", topic: "Amplitude", children: [{ id: "f", topic: "Frequency" }] }] });
    expect(sent.base).toEqual(block.root);

    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
});
