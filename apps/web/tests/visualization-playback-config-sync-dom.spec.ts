// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CollisionLabWidget } from "../src/components/generative-ui/interactive/collision-lab";
import { GradientDescentWidget } from "../src/components/generative-ui/interactive/gradient-descent";
import { KeplerOrbitWidget } from "../src/components/generative-ui/interactive/kepler-orbit";
import { OscillationLabWidget } from "../src/components/generative-ui/interactive/oscillation-lab";
import { ProjectileLabWidget } from "../src/components/generative-ui/interactive/projectile-lab";
import { DEFAULT_COLLISION_LAB_CONFIG } from "../src/lib/interactive/components/collision-lab";
import { computeGradientDescent, DEFAULT_GRADIENT_DESCENT_CONFIG } from "../src/lib/interactive/components/gradient-descent";
import { DEFAULT_KEPLER_ORBIT_CONFIG } from "../src/lib/interactive/components/kepler-orbit";
import { DEFAULT_OSCILLATION_LAB_CONFIG } from "../src/lib/interactive/components/oscillation-lab";
import { DEFAULT_PROJECTILE_LAB_CONFIG } from "../src/lib/interactive/components/projectile-lab";

let root: Root;
let container: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let serial = 0;
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++serial, callback); return serial; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render<C>(Widget: ComponentType<{ config: C; onChange: (next: C) => void }>, config: C) {
  act(() => root.render(createElement(Widget, { config, onChange: () => {} })));
}

function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

function advance(milliseconds: number) {
  for (let time = 0; time <= milliseconds; time += 50) {
    act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(time));
    });
  }
}

const slider = (label: string) => Number(container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.value);

type AnyWidget = ComponentType<{ config: Record<string, unknown>; onChange: (next: Record<string, unknown>) => void }>;

it.each([
  ["collision", CollisionLabWidget, DEFAULT_COLLISION_LAB_CONFIG, "时间进度", "progress", 0.75],
  ["Kepler", KeplerOrbitWidget, DEFAULT_KEPLER_ORBIT_CONFIG, "时间进度 t/T", "progress", 0.75],
  ["projectile", ProjectileLabWidget, DEFAULT_PROJECTILE_LAB_CONFIG, "飞行进度", "progress", 0.9],
  ["oscillation", OscillationLabWidget, DEFAULT_OSCILLATION_LAB_CONFIG, "时间", "elapsedSeconds", 12],
] as const)("shows an externally replaced %s time after playback was paused", (_, Widget, config, label, field, next) => {
  render(Widget as unknown as AnyWidget, config);
  click("播放");
  advance(600);
  click("暂停");
  expect(slider(label)).not.toBeCloseTo((config as Record<string, number>)[field], 3);
  render(Widget as unknown as AnyWidget, { ...config, [field]: next });
  expect(slider(label)).toBeCloseTo(next, 6);
});

it("returns gradient descent to the final iterate of an externally replaced run", () => {
  render(GradientDescentWidget, DEFAULT_GRADIENT_DESCENT_CONFIG);
  const input = container.querySelector<HTMLInputElement>('input[aria-label="查看迭代"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "5");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(slider("查看迭代")).toBe(5);
  const next = { ...DEFAULT_GRADIENT_DESCENT_CONFIG, learningRate: 0.05 };
  render(GradientDescentWidget, next);
  expect(slider("查看迭代")).toBe(computeGradientDescent(next).path.length - 1);
});
