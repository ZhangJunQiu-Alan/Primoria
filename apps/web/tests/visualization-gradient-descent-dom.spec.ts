// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GradientDescentWidget } from "../src/components/generative-ui/interactive/gradient-descent";
import { DEFAULT_GRADIENT_DESCENT_CONFIG } from "../src/lib/interactive/components/gradient-descent";

let root: Root;
let container: HTMLDivElement;

function Harness() {
  const [config, setConfig] = useState(DEFAULT_GRADIENT_DESCENT_CONFIG);
  return createElement("div", { "data-config": JSON.stringify(config) }, createElement(GradientDescentWidget, { config, onChange: setConfig }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(Harness)));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function slider(label: string, value: number) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button).toBeDefined();
  act(() => button!.click());
}

const config = () => JSON.parse(container.firstElementChild!.getAttribute("data-config")!);
const phasePath = () => container.querySelector("[data-gradient-path]")!.innerHTML;
const lossPath = () => container.querySelector("[data-gradient-loss]")!.innerHTML;

it("writes slider and surface changes through config and redraws both plots", () => {
  const initialPhase = phasePath(), initialLoss = lossPath();
  slider("学习率 η", 0.05);
  expect(config()).toEqual({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, learningRate: 0.05 });
  expect(phasePath()).not.toBe(initialPhase);
  expect(lossPath()).not.toBe(initialLoss);
  const adjustedPhase = phasePath(), adjustedLoss = lossPath();
  click("圆碗");
  expect(config()).toEqual({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, learningRate: 0.05, surface: "bowl" });
  expect(phasePath()).not.toBe(adjustedPhase);
  expect(lossPath()).not.toBe(adjustedLoss);

  slider("学习率 η", 1.2);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("超出发散界限");
  expect(container.textContent).toContain("轨迹已裁剪");
  expect(container.textContent).toContain("纵轴上限已截到");
  expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
});

it("switches to the gentler surface at the default rate and labels its stability limit as local", () => {
  click("双极小值");
  expect(config()).toEqual({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, surface: "two-minima" });
  expect(container.textContent).toContain("0.25(θ₁² − 1)² + 0.075θ₁ + θ₂² + 0.1");
  expect(container.textContent).toContain("当前 η / 局部稳定上界");
  expect(container.textContent).toContain("0.15 / 0.90201");
  expect(container.textContent).toContain("已收敛");
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it("reports the stationary start separately from the run outcome", () => {
  slider("起点 θ₁", 0);
  slider("起点 θ₂", 0);
  expect(container.textContent).toContain("运行结果已收敛");
  expect(container.textContent).toContain("起点类型极小点");
  expect(container.textContent).toContain("已用迭代0 / 30");
});

it("toggles the displayed loss scale without changing config or the phase plot", () => {
  slider("学习率 η", 1.2);
  const before = config(), phase = phasePath(), linearLoss = lossPath();
  expect(container.textContent).toContain("纵轴上限已截到");
  click("对数");
  expect(config()).toEqual(before);
  expect(phasePath()).toBe(phase);
  expect(lossPath()).not.toBe(linearLoss);
  expect(container.textContent).toContain("ln(1 + ℓ − ℓmin)");
  expect(container.textContent).not.toContain("纵轴上限已截到");
  expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
  click("线性");
  expect(lossPath()).toBe(linearLoss);
});

it("drags the shared start parameters using plot coordinates", () => {
  const initialPhase = phasePath();
  const handle = container.querySelector("[data-drag-handle]")!;
  Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
  Object.defineProperty(handle.closest("svg"), "getScreenCTM", { value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) });
  const pointer = (type: string, clientX: number, clientY: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
    Object.assign(event, { pointerId: 1, isPrimary: true });
    act(() => handle.dispatchEvent(event));
  };
  pointer("pointerdown", 156, 112);
  pointer("pointermove", 486, 400);
  pointer("pointerup", 486, 400);
  expect(config()).toEqual({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, startX: 1.23, startY: -3 });
  expect(container.querySelector<HTMLInputElement>('input[aria-label="起点 θ₁"]')!.value).toBe("1.23");
  expect(phasePath()).not.toBe(initialPhase);
  expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
});

it("plays and scrubs discrete iterations without changing config", () => {
  let serial = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++serial, callback); return serial; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const frame = (time: number) => act(() => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((callback) => callback(time));
  });
  const completed = phasePath();
  click("播放");
  expect(phasePath()).toBe("");
  for (const time of [0, 50, 100, 150, 200]) frame(time);
  expect(phasePath()).not.toBe("");
  expect(phasePath()).not.toBe(completed);
  click("暂停");
  expect(frames.size).toBe(0);
  slider("查看迭代", 3);
  expect(container.textContent).toContain("第 3 步的损失");
  click("播放");
  expect(container.textContent).toContain("第 3 步的损失");
  click("重置播放");
  expect(phasePath()).toBe(completed);
  expect(config()).toEqual(DEFAULT_GRADIENT_DESCENT_CONFIG);
});
