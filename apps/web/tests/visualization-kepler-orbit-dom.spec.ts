// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeplerOrbitWidget } from "../src/components/generative-ui/interactive/kepler-orbit";
import { computeKeplerOrbit, DEFAULT_KEPLER_ORBIT_CONFIG, type KeplerOrbitConfig } from "../src/lib/interactive/components/kepler-orbit";
import { getDictionary } from "../src/lib/i18n/dictionaries";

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

function Harness() {
  const [config, setConfig] = useState<KeplerOrbitConfig>(DEFAULT_KEPLER_ORBIT_CONFIG);
  return createElement("div", { "data-config": JSON.stringify(config) },
    createElement(KeplerOrbitWidget, { config, onChange: setConfig }));
}

function readConfig() {
  return JSON.parse(container.querySelector("[data-config]")!.getAttribute("data-config")!);
}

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
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  expect(button).toBeDefined();
  act(() => button!.click());
  return button!;
}

function planetPosition() {
  const planet = container.querySelector("svg > circle:last-of-type")!;
  return [planet.getAttribute("cx"), planet.getAttribute("cy")];
}

describe("Kepler orbit control feedback", () => {
  it("writes the time slider and law buttons back to config and updates the SVG", async () => {
    await act(async () => root.render(createElement(Harness)));
    const initialPosition = planetPosition();
    expect(container.querySelectorAll("svg polygon")).toHaveLength(2);

    slider("时间进度 t/T", 0.5);
    expect(readConfig()).toEqual({ ...DEFAULT_KEPLER_ORBIT_CONFIG, progress: 0.5 });
    expect(planetPosition()).not.toEqual(initialPosition);
    expect(Number(planetPosition()[0])).toBeCloseTo(174, 10);
    expect(Number(planetPosition()[1])).toBeCloseTo(245, 10);

    const shapeButton = click("轨道形状");
    expect(shapeButton.getAttribute("aria-pressed")).toBe("true");
    expect(readConfig()).toEqual({ ...DEFAULT_KEPLER_ORBIT_CONFIG, progress: 0.5, focus: "shape" });
    expect(container.querySelectorAll("svg polygon")).toHaveLength(0);
    expect(container.querySelector("svg")?.textContent).toContain("×");
    expect(container.textContent).toContain("r₁ + r₂ = 2a");
    click("周期定律");
    expect(readConfig().focus).toBe("period");
    expect(container.querySelectorAll("svg")).toHaveLength(2);
    expect(container.querySelector("svg.primoria-cartesian-plot")?.textContent).toContain("海王星");
    expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("renders tangential velocity with a radial component away from the apsides", async () => {
    await act(async () => root.render(createElement(Harness)));
    const svg = container.querySelector("svg")!;
    const arrow = svg.querySelector("line[marker-end]")!;
    const dx = Number(arrow.getAttribute("x2")) - Number(arrow.getAttribute("x1"));
    const dy = Number(arrow.getAttribute("y1")) - Number(arrow.getAttribute("y2"));
    const orbit = computeKeplerOrbit(DEFAULT_KEPLER_ORBIT_CONFIG);
    if (orbit.status !== "ok") throw new Error(orbit.status);
    const { vx, vy } = orbit.velocity;
    expect((dx * vx + dy * vy) / (Math.hypot(dx, dy) * orbit.speed)).toBeCloseTo(1, 12);
    expect(dx * orbit.position.x + dy * orbit.position.y).toBeGreaterThan(0);
    expect(svg.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(257);
  });

  it("uses a single focus and a constant-radius label when the eccentricity slider reaches zero", async () => {
    await act(async () => root.render(createElement(Harness)));
    click("轨道形状");
    expect(container.querySelector("svg")?.textContent).toContain("近日点");
    slider("偏心率 e", 0);
    const svg = container.querySelector("svg")!;
    expect(readConfig().eccentricity).toBe(0);
    expect(svg.textContent).toContain("圆轨道：r 处处等于 a");
    expect(svg.textContent).not.toMatch(/近日点|远日点|×/);
    const circles = svg.querySelectorAll("circle");
    expect(circles).toHaveLength(2);
    expect(circles[0].textContent).toBe("两个焦点重合于中心恒星");
    slider("偏心率 e", 0.017);
    expect(readConfig().eccentricity).toBe(0.017);
    expect(svg.textContent).toContain("近日点");
  });

  it("plays from the configured phase and keeps the animation phase local until scrubbing", async () => {
    let serial = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++serial, callback);
      return serial;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const frame = (time: number) => act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(time));
    });
    await act(async () => root.render(createElement(Harness)));
    const initialPosition = planetPosition();
    click("播放");
    frame(0);
    expect(planetPosition()).toEqual(initialPosition);
    frame(40);
    expect(planetPosition()).not.toEqual(initialPosition);
    expect(readConfig()).toEqual(DEFAULT_KEPLER_ORBIT_CONFIG);
    click("暂停");
    expect(frames.size).toBe(0);
    slider("时间进度 t/T", 1);
    expect(readConfig().progress).toBe(1);
    expect(Number(planetPosition()[0])).toBeCloseTo(506, 10);
    expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("localizes the diagram, readouts and controls in English", async () => {
    vi.stubGlobal("__PRIMORIA_TEST_I18N__", {
      language: "en", dictionary: getDictionary("en"), setLanguage: () => {}, saving: false,
    });
    await act(async () => root.render(createElement(Harness)));
    expect(container.querySelector("svg")?.getAttribute("aria-label")).toBe("Elliptical orbit, both foci and planetary velocity");
    expect(container.querySelector('input[aria-label="Time progress t/T"]')).not.toBeNull();
    expect(container.textContent).toContain("Areal velocity");
    expect(container.textContent).toContain("Specific angular momentum h");
    expect(container.textContent).toContain("specific angular momentum h is conserved");
    expect(container.textContent).toContain("Earth e ≈ 0.017");
    expect(container.textContent).toContain("e = 0.5 exaggerates");
    expect(container.textContent).toContain("Earth’s axial tilt drives its seasons");
    slider("Eccentricity e", 0);
    expect(container.querySelector("svg")?.textContent).toContain("Circular orbit: r = a everywhere");
    click("Period law");
    expect(container.textContent).toContain("Neptune");
    expect(container.textContent).toContain("neglects the planets’ own masses");
    expect(container.textContent).toContain("One Julian year is 365.25 days");
    expect(readConfig().focus).toBe("period");
  });
});
