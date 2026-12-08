import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import fragment from "../../../data/visualization-components/batches/agent-b-014.catalog.json";
import { GradientDescentWidget } from "../src/components/generative-ui/interactive/gradient-descent";
import { getDictionary } from "../src/lib/i18n/dictionaries";
import {
  clipGradientTrace, computeGradientDescent, contourLines, DEFAULT_GRADIENT_DESCENT_CONFIG,
  GradientDescentConfigSchema, gradientDescentComponent, gradientContourLevels, gradientLoss, gradientLossPlot,
  gradientLossRange, GradientDescentPatchSchema, classifyOscillation, isInGradientPlot, lossCurvature, lossGradient, lossGrid, lossStationaryPoints,
  snapGradientStart, type GradientDescentConfig,
} from "../src/lib/interactive/components/gradient-descent";

const surfaces = ["bowl", "narrow-valley", "two-minima"] as const;
const defaultStart = { startX: -2.5, startY: 1.5 };
const run = (overrides: Pick<GradientDescentConfig, "startX" | "startY"> & Partial<GradientDescentConfig>) =>
  computeGradientDescent(GradientDescentConfigSchema.parse(overrides));

describe("gradient descent config and catalog", () => {
  it("parses the complete default and rejects invalid full configs and patches", () => {
    expect(GradientDescentConfigSchema.parse({})).toEqual({
      surface: "narrow-valley", learningRate: 0.15, momentum: 0, startX: -2.5, startY: 1.5, steps: 30,
    });
    expect(GradientDescentPatchSchema.parse({})).toEqual({});
    for (const schema of [GradientDescentConfigSchema, GradientDescentPatchSchema]) {
      for (const value of [
        { surface: "plane" }, { learningRate: 0 }, { learningRate: 1.21 }, { learningRate: NaN },
        { momentum: -0.01 }, { momentum: 1 }, { startX: -3.01 }, { startX: 3.01 },
        { startY: -3.01 }, { startY: 3.01 }, { steps: 0 }, { steps: 101 }, { steps: 1.5 },
        { html: "<div>" }, { script: "alert(1)" },
      ]) expect(schema.safeParse(value).success).toBe(false);
    }
  });

  it("accepts independent patches and validates the merged config", () => {
    for (const field of [{ surface: "two-minima" }, { learningRate: 1.2 }, { momentum: 0.95 }, { startX: -3 }, { startY: 3 }, { steps: 100 }]) {
      const patch = GradientDescentPatchSchema.parse(field);
      expect(patch).toEqual(field);
      expect(GradientDescentConfigSchema.parse({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, ...patch })).toEqual({ ...DEFAULT_GRADIENT_DESCENT_CONFIG, ...field });
    }
    expect(GradientDescentPatchSchema.safeParse({ learningRate: 1.21 }).success).toBe(false);
  });

  it("keeps the one-entry fragment aligned with the runtime contract", () => {
    expect(fragment.components).toHaveLength(1);
    const [entry] = fragment.components;
    const { configSchema } = entry;
    const zodSchema = z.toJSONSchema(GradientDescentConfigSchema);
    expect(entry.componentId).toBe(gradientDescentComponent.componentId);
    expect(entry.version).toBe(1);
    expect(entry.implementation).toEqual({ status: "implemented", rendererKey: "gradientDescent" });
    expect(entry.name["zh-CN"]).toBe(gradientDescentComponent.name);
    expect(entry.catalogDescription["zh-CN"]).toBe(gradientDescentComponent.catalogDescription);
    expect(entry.catalogDescription["zh-CN"].length).toBeLessThanOrEqual(30);
    expect(configSchema).toEqual({
      type: "object", additionalProperties: false, properties: zodSchema.properties, required: zodSchema.required,
      default: GradientDescentConfigSchema.parse({}),
    });
  });
});

describe("gradient descent iteration", () => {
  it("solves a bowl exactly in one step at η=0.5", () => {
    for (const [startX, startY] of [[defaultStart.startX, defaultStart.startY], [3, 0], [0, -3], [1e-8, -1e-8]]) {
      const r = run({ surface: "bowl", learningRate: 0.5, startX, startY });
      expect(r).toMatchObject({ finalPoint: { x: 0, y: 0 }, finalLoss: 0, status: "converged", iterations: 1, stabilityThreshold: 1 });
      expect(r.path).toHaveLength(2);
    }
  });

  it.each([4, 19, 20, 30])("detects sustained oscillation in the bowl at its limit over %i steps", (steps) => {
    const r = run({ ...defaultStart, surface: "bowl", learningRate: 1, steps });
    expect(r).toMatchObject({ status: "oscillating", iterations: steps });
    r.path.forEach(({ x, y }, i) => {
      expect(x).toBeCloseTo((-1) ** i * defaultStart.startX, 12);
      expect(y).toBeCloseTo((-1) ** i * defaultStart.startY, 12);
      expect(r.losses[i]).toBeCloseTo(8.5, 12);
    });
  });

  it("requires at least three recent direction reversals", () => {
    const r = run({ ...defaultStart, surface: "bowl", learningRate: 1, steps: 3 });
    expect(r.status).toBe("in-progress");
    const path = Array.from({ length: 21 }, (_, i) => ({
      x: i <= 10 ? (-1) ** i * defaultStart.startX : defaultStart.startX + i - 10,
      y: defaultStart.startY,
    }));
    expect(classifyOscillation(path, Array(21).fill(1), 0)).toBeNull();
  });

  it("reports a growing oscillation separately from a steady one", () => {
    const r = run({ surface: "narrow-valley", learningRate: 0.21, momentum: 0, startX: 0, startY: 1, steps: 20 });
    expect(r.status).toBe("growing");
    expect(r.finalLoss).toBeGreaterThan(200);
  });

  it("keeps iterating while momentum still carries the iterate past a zero-gradient point", () => {
    const r = run({ surface: "bowl", learningRate: 0.5, momentum: 0.9, startX: 3, startY: 0, steps: 100 });
    expect(r.path[1]).toEqual({ x: 0, y: 0 });
    expect(r.iterations).toBeGreaterThan(1);
    expect(r.path[2].x).toBeCloseTo(-2.7, 12);
    if (r.status === "converged") expect(Math.hypot(r.finalPoint.x, r.finalPoint.y)).toBeLessThan(1e-3);
  });

  it("compares shifted peaks in consecutive ten-update windows or the two halves", () => {
    const alternating = (length: number) => Array.from({ length }, (_, i) => ({ x: (-1) ** i * defaultStart.startX, y: defaultStart.startY }));
    const lastTwenty = [100, ...Array(10).fill(50), ...Array(10).fill(1.01), ...Array(10).fill(1.008)];
    expect(classifyOscillation(alternating(lastTwenty.length), lastTwenty, 0)).toBe("sustained");
    expect(classifyOscillation(alternating(lastTwenty.length), lastTwenty, 1)).toBeNull();
    const shortRun = [100, 1.01, 1.001, 1.001, 1.0099, 1.001, 1.001];
    expect(classifyOscillation(alternating(shortRun.length), shortRun, 1)).toBe("sustained");
    const growing = [100, ...Array(10).fill(2), ...Array(10).fill(2.05)];
    expect(classifyOscillation(alternating(growing.length), growing, 1)).toBe("growing");
  });

  it("reports the rejected divergence step and keeps the preceding finite point", () => {
    const r = run({ ...defaultStart, surface: "bowl", learningRate: 1.1, steps: 100 });
    expect(r.status).toBe("diverged");
    expect(r.path).toHaveLength(r.iterations);
    expect(r.losses.every(Number.isFinite)).toBe(true);
    expect(Math.abs(r.finalPoint.x)).toBeLessThanOrEqual(1000);
    expect(Math.abs(r.finalPoint.x * -1.2)).toBeGreaterThan(1000);
    expect(r.finalLoss).toBeCloseTo(gradientLoss("bowl", r.finalPoint.x, r.finalPoint.y), 9);
    expect(r.leftPlot).toBe(true);
    const immediate = run({ surface: "two-minima", learningRate: 1.2, startX: 3, startY: 3 });
    expect(immediate).toMatchObject({ status: "diverged", iterations: 2, leftPlot: true });
  });

  it("converges below the narrow-valley limit and diverges above it", () => {
    const config = { ...defaultStart, surface: "narrow-valley", steps: 100 } as const;
    const stable = run({ ...config, learningRate: 0.19 });
    const unstable = run({ ...config, learningRate: 0.21 });
    expect(stable.status).toBe("converged");
    expect(stable.stabilityThreshold).toBeCloseTo(0.2, 12);
    expect(stable.finalPoint.y).toBeCloseTo(0, 3);
    expect(unstable.status).toBe("diverged");
  });

  it("keeps shrinking zig-zags in progress when the budget ends", () => {
    const r = run({ ...defaultStart, surface: "narrow-valley", learningRate: 0.19, steps: 5 });
    expect(r.status).toBe("in-progress");
    expect(r.path[1].y).toBeCloseTo(-1.35, 12);
    expect(r.path[2].y).toBeCloseTo(1.215, 12);
    expect(r.losses[5]).toBeLessThan(0.99 * r.losses[0]);
  });

  it("uses the heavy-ball stability limit and keeps a shrinking heavy-ball run in progress", () => {
    const config = { ...defaultStart, surface: "narrow-valley", momentum: 0.9, steps: 100 } as const;
    const inside = run({ ...config, learningRate: 0.37 });
    const outside = run({ ...config, learningRate: 0.39 });
    expect(inside.stabilityThreshold).toBeCloseTo(0.38, 12);
    expect(outside.stabilityThreshold).toBeCloseTo(0.38, 12);
    expect(inside.status).toBe("in-progress");
    expect(Math.max(...inside.losses.slice(-10))).toBeLessThan(0.99 * Math.max(...inside.losses.slice(-20, -10)));
    expect(outside.status).toBe("diverged");
    const bowl = run({ ...config, surface: "bowl", learningRate: 0.5 });
    expect(bowl.stabilityThreshold).toBeCloseTo(1.9, 12);
  });

  it("applies heavy-ball velocity and lowers the 30-step loss at η=0.02", () => {
    const base = { ...defaultStart, surface: "narrow-valley", learningRate: 0.02, steps: 30 } as const;
    const plain = run(base);
    const momentum = run({ ...base, momentum: 0.9 });
    expect(momentum.path[1].x).toBeCloseTo(-2.45, 12);
    expect(momentum.path[2].x).toBeCloseTo(-2.356, 12);
    expect(momentum.path[2].y).toBeCloseTo(0.69, 12);
    expect(momentum.finalLoss).toBeLessThan(plain.finalLoss);
  });

  it("uses the gentler positive loss and computes its stationary points from the cubic", () => {
    expect(gradientLoss("two-minima", 2, 1)).toBeCloseTo(3.5, 12);
    expect(lossGradient("two-minima", 2, 1).x).toBeCloseTo(6.075, 12);
    expect(lossGradient("two-minima", 2, 1).y).toBeCloseTo(2, 12);
    expect(lossCurvature("two-minima", 2)).toEqual([11, 2]);
    const [global, saddle, local] = lossStationaryPoints("two-minima");
    expect([global.kind, saddle.kind, local.kind]).toEqual(["global", "saddle", "local"]);
    for (const { x, y } of [global, saddle, local]) {
      expect(Math.abs(x ** 3 - x + 0.075)).toBeLessThan(1e-9);
      expect(y).toBe(0);
    }
    expect(global.x).toBeCloseTo(-1.04, 2);
    expect(saddle.x).toBeCloseTo(0.075, 3);
    expect(local.x).toBeCloseTo(0.96, 2);
    expect(global.loss).toBeGreaterThan(0);
    expect(global.loss).toBeCloseTo(0.023643, 6);
    expect(global.loss).toBeLessThan(local.loss);
    expect(saddle.curvature[0]).toBeLessThan(0);
    expect(saddle.curvature[1]).toBeGreaterThan(0);
  });

  it("switches the default config to the two-minima surface at the retained learning rate", () => {
    expect(DEFAULT_GRADIENT_DESCENT_CONFIG).toMatchObject({ ...defaultStart, surface: "narrow-valley", learningRate: 0.15 });
    const config = { ...DEFAULT_GRADIENT_DESCENT_CONFIG, ...defaultStart, surface: "two-minima" } as const;
    const r = run(config);
    expect(r).toMatchObject({ status: "converged", reachedMinimum: "global", leftPlot: false });
    expect(r.finalLoss).toBeCloseTo(0.023643, 6);
  });

  it.each([[-2, "global"], [2, "local"]] as const)("reaches the expected minimum from x=%i", (startX, kind) => {
    const r = run({ surface: "two-minima", learningRate: 0.1, steps: 100, startX, startY: 1 });
    const candidate = lossStationaryPoints("two-minima").find((point) => point.kind === kind)!;
    expect(r).toMatchObject({ status: "converged", startStationary: null });
    expect(r.reachedMinimum).toBe(kind);
    expect(r.finalPoint.x).toBeCloseTo(candidate.x, 3);
    expect(r.finalLoss).toBeCloseTo(candidate.loss, 6);
    expect(r.distanceToMinimum).toBeCloseTo(Math.hypot(r.finalPoint.x - candidate.x, r.finalPoint.y - candidate.y), 12);
    expect(r.distanceToMinimum).toBeLessThan(1e-3);
    expect(r.stabilityThreshold).toBeCloseTo(2 / Math.max(...candidate.curvature), 12);
  });

  it("reports stationary starts separately from status and uses the local threshold with momentum", () => {
    for (const surface of surfaces) for (const { x, y, kind, curvature } of lossStationaryPoints(surface)) {
      const r = run({ surface, startX: x, startY: y, momentum: 0.95 });
      expect(r).toMatchObject({ status: "converged", startStationary: kind === "saddle" ? "saddle" : "minimum", iterations: 0, path: [{ x, y }] });
      expect(r.reachedMinimum).toBe(surface === "two-minima" && kind !== "saddle" ? kind : null);
      if (kind !== "saddle") {
        expect(r.distanceToMinimum).toBeCloseTo(0, 12);
        expect(r.stabilityThreshold).toBeCloseTo(2 * (1 + 0.95) / Math.max(...curvature), 12);
      }
    }
    const saddle = lossStationaryPoints("two-minima").find((point) => point.kind === "saddle")!;
    const r = run({ surface: "two-minima", startX: saddle.x, startY: 0.001, learningRate: 0.5 });
    expect(r).toMatchObject({ status: "converged", startStationary: null, reachedMinimum: null, iterations: 1 });
  });

  it("keeps slow monotone motion away from a saddle in progress", () => {
    const saddle = lossStationaryPoints("two-minima").find((point) => point.kind === "saddle")!;
    const r = run({ surface: "two-minima", startX: saddle.x + 0.002, startY: 0, learningRate: 0.01, steps: 30 });
    expect(r).toMatchObject({ status: "in-progress", startStationary: null, iterations: 30 });
    expect(r.path.every((point, i) => i === 0 || point.x > r.path[i - 1].x)).toBe(true);
    expect(r.finalLoss).toBeGreaterThan(0.99 * r.losses[20]);
  });

  it("has non-increasing loss across stable plain-GD quadratic runs", () => {
    for (const surface of ["bowl", "narrow-valley"] as const) {
      const limit = surface === "bowl" ? 1 : 0.2;
      for (const factor of [0.05, 0.5, 0.75, 0.95, 0.999]) for (const startX of [-3, 0, 3]) for (const startY of [-3, 0, 3]) {
        const r = run({ surface, startX, startY, learningRate: limit * factor, momentum: 0, steps: 100 });
        expect(r.losses.every((loss, i) => i === 0 || loss <= r.losses[i - 1] + 1e-12)).toBe(true);
      }
    }
  });

  it("keeps bounded finite traces across learning rates, surfaces and momentum", () => {
    for (const surface of surfaces) for (const learningRate of [0.01, 0.1, 0.19, 0.21, 0.5, 1, 1.2]) {
      for (const momentum of [0, 0.5, 0.95]) for (const [startX, startY] of [[-3, 3], [3, -3], [0, 0], [0.4, -1.2]]) {
        const r = run({ surface, learningRate, momentum, startX, startY, steps: 100 });
        expect(r.path.length).toBeLessThanOrEqual(101);
        expect(r.path).toHaveLength(r.status === "diverged" ? r.iterations : r.iterations + 1);
        expect(r.losses).toHaveLength(r.path.length);
        expect([...r.losses, r.finalLoss, r.stabilityThreshold, r.distanceToMinimum].every(Number.isFinite)).toBe(true);
        expect(r.path.every(({ x, y }) => [x, y].every((value) => Number.isFinite(value) && Math.abs(value) <= 1000))).toBe(true);
        expect(r.finalPoint).toEqual(r.path[r.path.length - 1]);
        if (r.status === "converged") {
          const { x, y } = lossGradient(surface, r.finalPoint.x, r.finalPoint.y);
          expect(Math.hypot(x, y)).toBeLessThan(1e-3);
        }
      }
    }
  });
});

describe("gradient descent plots", () => {
  it.each(surfaces)("constructs finite log-loss cells and accurate marching-square contours for %s", (surface) => {
    const grid = lossGrid(surface, 15, 17);
    const range = gradientLossRange(surface);
    expect(grid.status).toBe("ok");
    expect(grid.cells).toHaveLength(15 * 17);
    for (const { xMin, xMax, yMin, yMax, level } of grid.cells) {
      expect(isInGradientPlot({ x: xMin, y: yMin })).toBe(true);
      expect(isInGradientPlot({ x: xMax, y: yMax })).toBe(true);
      expect(Number.isFinite(level) && level >= 0 && level <= 1).toBe(true);
      const loss = gradientLoss(surface, (xMin + xMax) / 2, (yMin + yMax) / 2);
      expect(level).toBeCloseTo(Math.log1p(loss - range.min) / Math.log1p(range.max - range.min), 12);
    }

    const contours = contourLines(surface, gradientContourLevels(surface));
    expect(contours).toHaveLength(7);
    for (const contour of contours) {
      expect(contour.status).toBe("ok");
      expect(contour.polylines.length).toBeGreaterThan(0);
      for (const line of contour.polylines) {
        expect(line.length).toBeGreaterThan(1);
        for (const point of line) {
          expect(isInGradientPlot(point)).toBe(true);
          expect(Math.abs(gradientLoss(surface, point.x, point.y) - contour.level!)).toBeLessThan((range.max - range.min) * 0.02);
        }
      }
    }
  });

  it("joins the two basins above the saddle and traces separate loops below it", () => {
    const [below, above] = contourLines("two-minima", [0.24, 0.42]);
    expect(below.polylines).toHaveLength(2);
    expect(above.polylines).toHaveLength(1);
    for (const line of [...below.polylines, ...above.polylines]) expect(line[0]).toEqual(line[line.length - 1]);
  });

  it("reports invalid sampling requests and handles exact vertex levels", () => {
    expect(lossGrid("bowl", 0, 3)).toEqual({ status: "invalid-grid", cells: [] });
    expect(lossGrid("bowl", Infinity, 3).status).toBe("invalid-grid");
    const [low, high, invalid, throughVertices] = contourLines("bowl", [-1, 19, NaN, 1]);
    for (const contour of [low, high, invalid]) expect(contour).toEqual({ level: null, status: "out-of-range", polylines: [] });
    expect(throughVertices.polylines).toHaveLength(1);
    expect(throughVertices.polylines[0][0]).toEqual(throughVertices.polylines[0].at(-1));
  });

  it("clips outside runs without joining them across the boundary", () => {
    const points = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 2 }, { x: 0, y: 2 }];
    expect(clipGradientTrace(points)).toEqual([
      [{ x: 0, y: 0 }, { x: 3, y: 0 }],
      [{ x: 3, y: 2 }, { x: 0, y: 2 }],
    ]);
    expect(clipGradientTrace([{ x: -4, y: 0 }, { x: 4, y: 0 }])).toEqual([[{ x: -3, y: 0 }, { x: 3, y: 0 }]]);
    expect(snapGradientStart(3.8)).toBe(3);
    expect(snapGradientStart(-4)).toBe(-3);
    expect(snapGradientStart(0.126)).toBe(0.13);
  });

  it("caps extreme loss on the linear chart and retains the full log-shifted series", () => {
    const r = run({ ...defaultStart, surface: "bowl", learningRate: 1.1, steps: 100 });
    const plot = gradientLossPlot("bowl", r.losses);
    expect(plot.clamped).toBe(true);
    expect(plot.yMax).toBeCloseTo(2 * r.losses[0], 12);
    expect(r.finalLoss).toBeGreaterThan(plot.yMax);
    const logPlot = gradientLossPlot("bowl", r.losses, "log");
    expect(logPlot.clamped).toBe(false);
    expect(logPlot.values).toEqual(r.losses.map((loss) => Math.log1p(loss)));
    expect(logPlot.yMax).toBeGreaterThan(Math.log1p(r.finalLoss));
    const { loss } = lossStationaryPoints("two-minima")[0];
    expect(gradientLossPlot("two-minima", [loss], "log").values).toEqual([0]);
  });

  it("renders the default with both plots in Chinese and English", () => {
    const scene = createElement(GradientDescentWidget, { config: DEFAULT_GRADIENT_DESCENT_CONFIG, onChange: () => {} });
    const zh = renderToStaticMarkup(scene);
    vi.stubGlobal("__PRIMORIA_TEST_I18N__", { language: "en", dictionary: getDictionary("en"), setLanguage: () => {}, saving: false });
    try {
      const en = renderToStaticMarkup(scene);
      for (const html of [zh, en]) {
        expect(html).toMatch(/^<(section|div)\b/);
        expect(html.match(/<svg /g)).toHaveLength(2);
        expect(html).not.toMatch(/NaN|Infinity|undefined/);
      }
      expect(zh).toContain("梯度下降实验室");
      expect(en).toContain("Gradient descent lab");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(surfaces)("renders all config boundary combinations for %s", (surface) => {
    for (const learningRate of [0.01, 1.2]) for (const momentum of [0, 0.95]) {
      for (const startX of [-3, 3]) for (const startY of [-3, 3]) for (const steps of [1, 100]) {
        const config = GradientDescentConfigSchema.parse({ surface, learningRate, momentum, startX, startY, steps });
        const html = renderToStaticMarkup(createElement(GradientDescentWidget, { config, onChange: () => {} }));
        expect(html).toMatch(/^<(section|div)\b/);
        expect(html.match(/<svg /g)).toHaveLength(2);
        expect(html).not.toMatch(/NaN|Infinity|undefined/);
      }
    }
  });
});
