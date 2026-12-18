// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A mind map saves each change after a pause. A change that is not saved (too
// large, refused, or the request failed) says so until a later change saves,
// and an earlier save answering late changes nothing.

const editor = vi.hoisted(() => ({ root: null as unknown, emit: (() => {}) as (op: unknown) => void }));
vi.mock("@/lib/browser-script-loader", () => ({
  loadBrowserScript: async () => {
    class FakeMindElixir {
      static LEFT = 0;
      static RIGHT = 1;
      static SIDE = 2;
      init() {}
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
let root: Root;
let container: HTMLDivElement;

const status = () => container.querySelector(".course-mind-map-save")?.textContent ?? "";
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
async function change(next: unknown) {
  editor.root = next;
  await act(async () => { editor.emit({ name: "edit" }); });
  await pause(350);
}

beforeEach(async () => {
  fetchMock.mockReset().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  editor.root = small;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(
      I18nProvider,
      { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
      createElement(MindMapBlockRenderer, { block: { id: "b1", type: "mind_map", root: small } as never, courseId: "c1" }),
    ));
  });
  await pause(0);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("mind map saving", () => {
  it("reports a change it could not save until a later change saves", async () => {
    await change(small);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(status()).toBe("");

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "too_large" }), { status: 413 }));
    await change(small);
    expect(status()).toBe(t.mindMapTooLarge);

    // Past the limit it is not sent at all, and still reads as unsaved.
    await change(large);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(status()).toBe(t.mindMapTooLarge);

    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await change(small);
    expect(status()).toBe(t.mindMapSaveFailed);

    await change(small);
    expect(status()).toBe("");
  });

  it("lets only the latest change's answer count", async () => {
    let answerFirst: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answerFirst = resolve; }));
    await change(small);
    await change({ ...small, topic: "Waves 2" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(status()).toBe("");
    await act(async () => { answerFirst(new Response("{}", { status: 500 })); });
    expect(status()).toBe("");
  });
});
