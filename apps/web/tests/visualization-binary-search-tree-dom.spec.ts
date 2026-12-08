// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BinarySearchTreeWidget } from "../src/components/generative-ui/interactive/binary-search-tree";
import { DEFAULT_BINARY_SEARCH_TREE_CONFIG, type BinarySearchTreeConfig } from "../src/lib/interactive/components/binary-search-tree";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(initial: BinarySearchTreeConfig = DEFAULT_BINARY_SEARCH_TREE_CONFIG) {
  let current = initial;
  function Harness() {
    const [config, setConfig] = useState(initial);
    return createElement(BinarySearchTreeWidget, {
      config,
      onChange: (next) => { current = next; setConfig(next); },
    });
  }
  act(() => root.render(createElement(Harness)));
  return () => current;
}

function button(label: string) {
  const result = [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  expect(result, label).toBeDefined();
  return result!;
}

function click(label: string) {
  act(() => button(label).click());
}

function setInput(selector: string, value: number) {
  const input = container.querySelector<HTMLInputElement>(selector)!;
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function svg() {
  const element = container.querySelector('svg[aria-label="二叉搜索树及高亮路径"]')!;
  expect(element.outerHTML).not.toMatch(/NaN|Infinity|undefined/);
  return element;
}

function readout(label: string) {
  const term = [...container.querySelectorAll("dt")].find((element) => element.textContent === label);
  expect(term, label).toBeDefined();
  return term!.nextElementSibling!.textContent;
}

it("writes mode, search key and traversal through config and redraws the search path", () => {
  const current = mount();
  const firstSvg = svg().outerHTML;
  expect(svg().querySelectorAll("circle")).toHaveLength(7);
  expect(container.textContent).toContain("把 80 放在 70 的右子节点");
  click("查找");
  expect(current()).toEqual({ ...DEFAULT_BINARY_SEARCH_TREE_CONFIG, operation: "search" });
  expect(svg().querySelectorAll("circle")).toHaveLength(7);
  expect(svg().outerHTML).not.toBe(firstSvg);
  expect(container.textContent).toContain("找到键 60，比较 3 次");
  expect(readout("查找比较次数")).toBe("3");
  expect(svg().querySelector("line[stroke-dasharray]")).toBeNull();
  const foundSvg = svg().outerHTML;
  setInput('input[aria-label="查找键"]', 65);
  expect(current().searchKey).toBe(65);
  expect(container.textContent).toContain("未找到键 65，比较 3 次");
  expect(svg().outerHTML).not.toBe(foundSvg);
  const stub = svg().querySelector('line[stroke-dasharray="5 4"]')!;
  expect(stub).not.toBeNull();
  expect(stub.nextElementSibling?.textContent).toBe("空");
  const lastNode = [...svg().querySelectorAll("text")].find((text) => text.textContent === "60")!;
  expect(stub.getAttribute("x1")).toBe(lastNode.getAttribute("x"));
  expect(stub.getAttribute("y1")).toBe(lastNode.getAttribute("y"));
  expect(Number(stub.getAttribute("x2"))).toBeGreaterThan(Number(stub.getAttribute("x1")));
  setInput('input[aria-label="查找键"]', 20);
  expect(svg().querySelector("line[stroke-dasharray]")).toBeNull();
  const highlightedEdges = [...svg().querySelectorAll('line[stroke-width="4"]')];
  expect(highlightedEdges).toHaveLength(2);
  expect(highlightedEdges.every((edge) => Number(edge.getAttribute("x2")) < Number(edge.getAttribute("x1")))).toBe(true);
  click("前序");
  expect(current().traversal).toBe("preorder");
  expect([...container.querySelectorAll("ol li")].map((chip) => Number(chip.textContent))).toEqual([50, 30, 20, 40, 70, 60, 80]);
  expect(container.textContent).toContain("按前序重新插入会重建同一棵树");
  expect(container.textContent).toContain("按中序重新插入会退化成链");
  click("隐藏");
  expect(container.textContent).not.toContain("按前序重新插入会重建同一棵树");
});

it("scrubs comparisons and placements and keeps those controls local", () => {
  const current = mount();
  expect(readout("高度（按边数，单节点 = 0）")).toBe("2");
  expect(button("跳到最终树").disabled).toBe(true);
  setInput('input[aria-label="插入步骤"]', 1);
  expect(container.textContent).toContain("把 50 放在根节点");
  expect(readout("高度（按边数，单节点 = 0）")).toBe("0");
  click("下一步");
  expect(container.textContent).toContain("待插入 30 < 节点 50，向左");
  expect(svg().querySelectorAll("circle")).toHaveLength(1);
  setInput('input[aria-label="插入步骤"]', 3);
  expect(container.textContent).toContain("把 30 放在 50 的左子节点");
  expect(svg().querySelectorAll("circle")).toHaveLength(2);
  expect(svg().querySelectorAll('line[stroke-width="4"]')).toHaveLength(1);
  click("上一步");
  expect(svg().querySelectorAll("circle")).toHaveLength(1);
  setInput('input[aria-label="插入步骤"]', 4);
  expect(container.textContent).toContain("待插入 70 > 节点 50，向右");
  click("跳到最终树");
  expect(svg().querySelectorAll("circle")).toHaveLength(7);
  expect(button("下一步").disabled).toBe(true);
  expect(current()).toBe(DEFAULT_BINARY_SEARCH_TREE_CONFIG);
});

it("replays the trace from the root locally and stops playback when switching to search", () => {
  let serial = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++serial, callback); return serial; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const current = mount();
  click("播放");
  for (let time = 0; time <= 1000; time += 50) {
    act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(time));
    });
  }
  expect(svg().querySelectorAll("circle")).toHaveLength(1);
  expect(container.textContent).toContain("待插入 30 < 节点 50，向左");
  expect(current()).toBe(DEFAULT_BINARY_SEARCH_TREE_CONFIG);
  click("查找");
  expect(frames.size).toBe(0);
  expect(svg().querySelectorAll("circle")).toHaveLength(7);
  expect(current().operation).toBe("search");
});

it("validates appended keys, shows duplicates and saves the order presets", () => {
  const current = mount({ ...DEFAULT_BINARY_SEARCH_TREE_CONFIG, values: [5, 3], operation: "search" });
  setInput('input[type="number"]', 100);
  click("插入");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("1–99");
  expect(current().values).toEqual([5, 3]);
  setInput('input[type="number"]', 3);
  click("插入");
  expect(current()).toMatchObject({ values: [5, 3, 3], operation: "insert" });
  expect(container.textContent).toContain("待插入 3 < 节点 5，向左");
  click("下一步");
  expect(container.textContent).toContain("待插入 3 = 节点 3，两键相等");
  expect(readout("本次 / 累计比较")).toBe("2 / 3");
  click("下一步");
  expect(container.textContent).toContain("3 已存在，忽略这个重复键");
  expect(readout("本次 / 累计比较")).toBe("2 / 3");
  expect(svg().querySelectorAll("circle")).toHaveLength(2);
  click("撤销最后一个");
  expect(current().values).toEqual([5, 3]);
  click("升序插入（同一组键）");
  expect(current().values).toEqual([3, 5]);
  expect(svg().textContent).toBe("35");
  expect(readout("高度（按边数，单节点 = 0）")).toBe("1");
  click("撤销最后一个");
  expect(button("撤销最后一个").disabled).toBe(true);
});

it("compares a full ascending chain to the median-first preset and enforces capacity", () => {
  const values = Array.from({ length: 15 }, (_, index) => index + 1);
  const current = mount({ ...DEFAULT_BINARY_SEARCH_TREE_CONFIG, values });
  expect(button("插入").disabled).toBe(true);
  expect(readout("高度（按边数，单节点 = 0）")).toBe("14");
  expect(readout("最小高度")).toBe("3条边");
  const chain = svg().outerHTML;
  click("平衡插入顺序");
  expect(current().values[0]).toBe(8);
  expect(readout("高度（按边数，单节点 = 0）")).toBe("3");
  expect(readout("最小高度")).toBe("3条边");
  expect(svg().querySelectorAll("circle")).toHaveLength(15);
  expect(svg().outerHTML).not.toBe(chain);
});
