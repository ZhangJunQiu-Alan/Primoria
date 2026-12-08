// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MolecularOrbitalsWidget } from "../src/components/generative-ui/interactive/molecular-orbitals";
import { DEFAULT_MOLECULAR_ORBITALS_CONFIG } from "../src/lib/interactive/components/molecular-orbitals";

let root: Root;
let container: HTMLDivElement;

function Harness() {
  const [config, setConfig] = useState(DEFAULT_MOLECULAR_ORBITALS_CONFIG);
  return createElement("div", null, createElement("output", { "data-config": true }, JSON.stringify(config)), createElement(MolecularOrbitalsWidget, { config, onChange: setConfig }));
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

function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === text);
  expect(button).toBeDefined();
  act(() => button!.click());
}

const config = () => JSON.parse(container.querySelector("[data-config]")!.textContent!);
const energy = () => container.querySelectorAll("svg")[0];
const shape = () => container.querySelectorAll("svg")[1];
const energyLevel = (label: string) => energy().querySelector<SVGGElement>(`[role="button"][aria-label^="${label} ·"]`)!;
const assertFinite = (svg: SVGSVGElement) => expect(svg.outerHTML).not.toMatch(/NaN|Infinity|undefined/);

it("writes the charge through the segment, removes its spin arrow and updates the charge strip", () => {
  const piStar = () => energyLevel("π*2p");
  expect(piStar().querySelectorAll("path")).toHaveLength(2);
  click("+");
  expect(config()).toEqual({ ...DEFAULT_MOLECULAR_ORBITALS_CONFIG, charge: 1 });
  expect(piStar().querySelectorAll("path")).toHaveLength(1);
  expect(container.querySelector("li[aria-current=true]")?.textContent).toContain("+ → 2.5");
  assertFinite(energy());
});

it("labels both electron counts and retains the KK core in Li₂²⁺", () => {
  const readout = (label: RegExp) => [...container.querySelectorAll("dt")].find(({ textContent }) => label.test(textContent ?? ""))?.nextElementSibling?.textContent;
  const total = () => readout(/总电子数|Total electrons/);
  const valence = () => readout(/价电子数|Valence electrons/);
  expect([total(), valence()]).toEqual(["16", "12"]);
  click("Li₂");
  click("2+");
  expect([total(), valence()]).toEqual(["4", "0"]);
  expect(container.textContent).toMatch(/仅有 4 个 KK 核心电子|retains its four KK core electrons/);
  expect(energy().textContent).not.toMatch(/HOMO|SOMO/);
  expect(energyLevel("σ2s").textContent).toContain("LUMO");
  click("He₂");
  expect([total(), valence()]).toEqual(["2", "2"]);
  expect(energyLevel("σ1s").textContent).toContain("HOMO");
  click("H₂");
  expect([total(), valence()]).toEqual(["0", "0"]);
  expect(container.textContent).toMatch(/总电子数为零|zero total electrons/);
});

it("shows SOMO in place of HOMO on the partly occupied frontier level", () => {
  expect(energyLevel("π*2p").textContent).toMatch(/SOMO(?:（半满）| \(singly occupied\))/);
  expect(energy().textContent).not.toContain("HOMO");
  expect(energyLevel("σ*2p").textContent).toContain("LUMO");
  click("−");
  expect(energyLevel("π*2p").textContent).toContain("SOMO");
  click("2−");
  expect(energyLevel("π*2p").textContent).toContain("HOMO");
  expect(energy().textContent).not.toContain("SOMO");
});

it("orders the enabled orbital choices from lowest to highest energy for the selected molecule", () => {
  const options = () => {
    const sigma = [...container.querySelectorAll("button")].find(({ textContent }) => textContent === "σ2s" || textContent === "σ1s")!;
    return [...sigma.parentElement!.querySelectorAll("button:not(:disabled)")].map(({ textContent }) => textContent);
  };
  expect(options()).toEqual(["σ2s", "σ*2s", "σ2p", "π2p", "π*2p", "σ*2p"]);
  click("B₂");
  expect(options()).toEqual(["σ2s", "σ*2s", "π2p", "σ2p", "π*2p", "σ*2p"]);
  click("H₂");
  expect(options()).toEqual(["σ1s", "σ*1s"]);
});

it("selects an orbital by keyboard, click and segment, then falls back for H₂", () => {
  const sigma = energy().querySelector<SVGGElement>('[role="button"][aria-label^="σ2s"]')!;
  expect(sigma.getAttribute("tabindex")).toBe("0");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(4);
  act(() => sigma.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(config().selectedOrbital).toBe("sigma-s");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(1);
  const sigmaStar = energy().querySelector('[role="button"][aria-label^="σ*2s"]')!;
  act(() => sigmaStar.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(config().selectedOrbital).toBe("sigma-star-s");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(2);
  click("π2p");
  expect(config().selectedOrbital).toBe("pi-p");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(2);
  click("H₂");
  expect(config()).toMatchObject({ molecule: "H2", selectedOrbital: "pi-p" });
  expect(shape().getAttribute("aria-label")).toContain("σ1s");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(1);
  assertFinite(energy());
  assertFinite(shape());
});

it("shows two near-nucleus planes for σ2p and adds the middle plane for σ*2p", () => {
  click("σ2p");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(3);
  expect(shape().querySelectorAll("polygon[stroke-dasharray]")).toHaveLength(2);
  click("σ*2p");
  expect(shape().querySelectorAll("ellipse")).toHaveLength(4);
  expect(shape().querySelectorAll("polygon[stroke-dasharray]")).toHaveLength(3);
  assertFinite(shape());
});

it("rotates the projected lobes with the yaw slider, a button and pointer drag without changing config", () => {
  const lobe = () => shape().querySelector("ellipse")!.outerHTML;
  const before = lobe();
  const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect(slider.getAttribute("aria-label")).toMatch(/水平视角|Yaw/);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "85");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(lobe()).not.toBe(before);
  expect(slider.value).toBe("85");

  const rotate = [...container.querySelectorAll("button")].find((button) => /向右旋转|Rotate right/.test(button.textContent ?? ""))!;
  act(() => rotate.click());
  expect(slider.value).toBe("103");
  const beforeDrag = lobe();

  act(() => {
    const pointer = (type: string, x: number, y: number, buttons: number) => {
      const event = new MouseEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true });
      return Object.assign(event, { pointerId: 1 });
    };
    shape().dispatchEvent(pointer("pointerdown", 50, 50, 1));
    shape().dispatchEvent(pointer("pointermove", 80, 63, 1));
    shape().dispatchEvent(pointer("pointerup", 80, 63, 0));
  });
  expect(slider.value).toBe("121");
  expect(lobe()).not.toBe(beforeDrag);
  expect(config()).toEqual(DEFAULT_MOLECULAR_ORBITALS_CONFIG);
  assertFinite(shape());
});

it("labels the empty member of a half-filled degenerate pair as LUMO on the SOMO level", () => {
  click("+");
  const piStar = energyLevel("π*2p");
  const memberTags = [...piStar.querySelectorAll("text")].filter((text) => /^\s*(SOMO|LUMO)\s*$/.test(text.textContent ?? ""))
    .map((text) => [text.textContent!.trim(), text.getAttribute("x")]);
  expect(memberTags).toEqual([["SOMO", "217"], ["LUMO", "263"]]);
  expect(piStar.getAttribute("aria-label")).toContain("1、0");
  expect(energyLevel("σ*2p").textContent).not.toContain("LUMO");
  expect(energy().getAttribute("role")).toBe("group");
});
