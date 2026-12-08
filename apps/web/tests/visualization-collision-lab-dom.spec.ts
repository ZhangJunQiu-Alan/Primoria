// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollisionLabWidget } from "../src/components/generative-ui/interactive/collision-lab";
import { DEFAULT_COLLISION_LAB_CONFIG as defaults, type CollisionLabConfig } from "../src/lib/interactive/components/collision-lab";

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

function Harness({ initial }: { initial: CollisionLabConfig }) {
  const [config, setConfig] = useState(initial);
  return createElement("div", { "data-config": JSON.stringify(config) }, createElement(CollisionLabWidget, { config, onChange: setConfig }));
}

function slide(label: string, value: number) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const track = () => container.querySelector('svg[aria-label="两车、速度方向和质心"]')!;
const configValue = () => JSON.parse(container.querySelector("[data-config]")!.getAttribute("data-config")!);
const readout = (label: string) => [...container.querySelectorAll("dt")].find((term) => term.textContent === label)?.nextElementSibling?.firstChild?.textContent;

describe("collision lab controls", () => {
  it("writes slider edits and a restitution preset back to config and redraws the collision", () => {
    act(() => root.render(createElement(Harness, { initial: defaults })));
    const initialSvg = track().outerHTML;
    slide("时间进度", 0.75);
    slide("A 车初速度", 6);
    const edited = { ...defaults, progress: 0.75, velocityA: 6 };
    expect(configValue()).toEqual(edited);
    const elasticSvg = track().outerHTML;
    expect(elasticSvg).not.toBe(initialSvg);
    const preset = [...container.querySelectorAll("button")].find((button) => button.textContent === "完全非弹性 e=0")!;
    expect(preset).toBeDefined();
    act(() => preset.click());
    expect(configValue()).toEqual({ ...edited, restitution: 0 });
    expect(preset.getAttribute("aria-pressed")).toBe("true");
    const bodies = [...track().querySelectorAll("rect")];
    expect(Number(bodies[0].getAttribute("x")) + Number(bodies[0].getAttribute("width"))).toBeCloseTo(Number(bodies[1].getAttribute("x")), 9);
    expect(track().outerHTML).not.toBe(elasticSvg);
    expect(container.querySelector('svg[aria-label^="动能"]')?.getAttribute("aria-label")).toContain("转化为内能 12 J");
    expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("plots negative and positive momentum on opposite sides of zero", () => {
    act(() => root.render(createElement(Harness, { initial: { ...defaults, massA: 1, velocityB: -3 } })));
    const plot = container.querySelector('svg[aria-label^="动量"]')!;
    const zero = Number(plot.querySelector("line")!.getAttribute("x1"));
    const [beforeA, beforeB, total, afterA, afterB] = [...plot.querySelectorAll("rect")];
    expect(Number(beforeA.getAttribute("x"))).toBe(zero);
    expect(Number(beforeB.getAttribute("x"))).toBeLessThan(zero);
    expect(Number(total.getAttribute("width"))).toBe(0);
    expect(Number(afterA.getAttribute("x"))).toBeLessThan(zero);
    expect(Number(afterB.getAttribute("x"))).toBe(zero);
    expect(plot.outerHTML).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("matches the velocity arrows and readouts before, at, and after contact while the centre of mass moves uniformly", () => {
    act(() => root.render(createElement(Harness, { initial: defaults })));
    const arrowLengths = () => [...track().querySelectorAll("path")].map((path) => {
      const [, start, end] = path.getAttribute("d")!.match(/^M([^,]+),[^H]+H([^m]+)/)!;
      return Number(end) - Number(start);
    });
    const marker = () => {
      const x = Number(track().querySelector('line[stroke-dasharray="4 3"]')!.getAttribute("x1"));
      const centres = [...track().querySelectorAll("rect")].map((rect) => Number(rect.getAttribute("x")) + Number(rect.getAttribute("width")) / 2);
      expect(x).toBeCloseTo((2 * centres[0] + centres[1]) / 3, 9);
      return x;
    };
    const before = marker();
    expect(container.textContent).toContain("0.50 s · 接触前");
    expect(readout("A 车速度")).toBe("3");
    expect(readout("B 车速度")).toBe("0");
    expect(readout("B 车所受冲量 J")).toBe("4");
    expect(arrowLengths()).toHaveLength(1);
    expect(arrowLengths()[0]).toBeCloseTo(16.2, 9);

    slide("时间进度", 0.5);
    const contact = marker();
    expect(container.textContent).toContain("1.00 s · 接触瞬间");
    expect(readout("A 车速度")).toBe("1");
    expect(readout("B 车速度")).toBe("4");
    expect(arrowLengths()).toHaveLength(2);
    expect(arrowLengths()[0]).toBeCloseTo(5.4, 9);
    expect(arrowLengths()[1]).toBeCloseTo(21.6, 9);

    slide("时间进度", 0.75);
    expect(readout("A 车速度")).toBe("1");
    expect(readout("B 车速度")).toBe("4");
    const after = marker();
    expect(after).toBeGreaterThan(contact);
    expect(after - contact).toBeCloseTo(contact - before, 9);
  });

  it.each([0, 0.5])("stacks converted energy on the non-negative total after bar for e=%s", (restitution) => {
    act(() => root.render(createElement(Harness, { initial: { ...defaults, restitution } })));
    const plot = container.querySelector('svg[aria-label^="动能"]')!;
    const zero = Number(plot.querySelector("line")!.getAttribute("x1"));
    const bars = [...plot.querySelectorAll("rect")];
    expect(bars).toHaveLength(7);
    const width = (rect: SVGRectElement) => Number(rect.getAttribute("width"));
    for (const bar of bars.slice(0, 6)) {
      expect(Number(bar.getAttribute("x"))).toBe(zero);
      expect(width(bar)).toBeGreaterThanOrEqual(0);
    }
    const before = bars[2], after = bars[5], converted = bars[6];
    expect(width(after)).toBeGreaterThan(0);
    expect(width(converted)).toBeGreaterThan(0);
    expect(converted.getAttribute("y")).toBe(after.getAttribute("y"));
    expect(Number(converted.getAttribute("x"))).toBeCloseTo(zero + width(after), 9);
    expect(width(after) + width(converted)).toBeCloseTo(width(before), 9);
    expect(container.querySelector('[role="note"]')?.textContent).toContain("只要总动量非零");
    expect(container.querySelector('[role="note"]')?.textContent).toContain("½(mA + mB)vcm²");
  });

  it("shows no impulse or energy conversion when the carts are at rest", () => {
    act(() => root.render(createElement(Harness, { initial: { ...defaults, velocityA: 0, restitution: 0 } })));
    expect(readout("碰撞类型")).toBe("未发生碰撞");
    expect(readout("B 车所受冲量 J")).toBe("不适用");
    expect(readout("动能损失")).toBe("0 J · 0%");
    const plot = container.querySelector('svg[aria-label^="动能"]')!;
    expect(plot.querySelectorAll("rect")).toHaveLength(6);
    expect(plot.getAttribute("aria-label")).not.toContain("转化为内能");
    expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
  });
});
