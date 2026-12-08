import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import fragment from "../../../data/visualization-components/batches/agent-b-013.catalog.json";
import {
  compareKeplerSectors, computeKeplerOrbit, computeKeplerOrbitPolyline, computeKeplerPeriodPlot, computeKeplerSector,
  DEFAULT_KEPLER_ORBIT_CONFIG, KeplerOrbitConfigSchema, KeplerOrbitPatchSchema,
  keplerOrbitComponent, solveKeplerEquation, type KeplerOrbitConfig,
} from "../src/lib/interactive/components/kepler-orbit";
import { KeplerOrbitWidget } from "../src/components/generative-ui/interactive/kepler-orbit";

const defaults = DEFAULT_KEPLER_ORBIT_CONFIG;
const focuses = ["shape", "areas", "period"] as const;
const TAU = 2 * Math.PI;
const eccentricities = Array.from({ length: 10 }, (_, index) => index / 10);

function orbitAt(patch: Partial<KeplerOrbitConfig> = {}) {
  const orbit = computeKeplerOrbit({ ...defaults, ...patch });
  if (orbit.status !== "ok") throw new Error(orbit.status);
  return orbit;
}

function polygonArea(points: readonly { x: number; y: number }[]) {
  return Math.abs(points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length];
    return sum + point.x * next.y - point.y * next.x;
  }, 0)) / 2;
}

describe("Kepler orbit config and catalog", () => {
  it("defaults every config field and leaves an empty patch empty", () => {
    expect(KeplerOrbitConfigSchema.parse({})).toEqual({
      semiMajorAxis: 1, eccentricity: 0.5, centralMass: 1, progress: 0.1, sweepInterval: 0.1, focus: "areas",
    });
    expect(KeplerOrbitPatchSchema.parse({})).toEqual({});
  });

  it("rejects values beyond both ends of all five continuous ranges, bad enums and code keys in both schemas", () => {
    const invalid = [
      { semiMajorAxis: 0.299 }, { semiMajorAxis: 40.001 },
      { eccentricity: -0.001 }, { eccentricity: 0.901 }, { eccentricity: 1 },
      { centralMass: 0.099 }, { centralMass: 10.001 }, { centralMass: Infinity },
      { progress: -0.001 }, { progress: 1.001 }, { progress: NaN },
      { sweepInterval: 0.019 }, { sweepInterval: 0.251 },
      { focus: "speed" }, { html: "<svg/>" }, { script: "alert(1)" },
    ];
    for (const schema of [KeplerOrbitConfigSchema, KeplerOrbitPatchSchema]) {
      for (const input of invalid) expect(schema.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });

  it("merges independent single-field patches without replacing untouched defaults", () => {
    for (const input of [{ semiMajorAxis: 5.203 }, { eccentricity: 0.7 }, { centralMass: 4 }, { progress: 1 }, { sweepInterval: 0.02 }, { focus: "period" }]) {
      const patch = KeplerOrbitPatchSchema.parse(input);
      expect(patch).toEqual(input);
      expect(KeplerOrbitConfigSchema.parse({ ...defaults, ...patch })).toEqual({ ...defaults, ...input });
    }
    expect(KeplerOrbitPatchSchema.safeParse({ eccentricity: 1 }).success).toBe(false);
  });

  it("mirrors Zod defaults, number types and bounds, closed keys, and enum options in the single catalog entry", () => {
    expect(fragment.components).toHaveLength(1);
    const entry = fragment.components[0];
    expect(entry.componentId).toBe(keplerOrbitComponent.componentId);
    expect(entry.name["zh-CN"]).toBe(keplerOrbitComponent.name);
    expect(entry.catalogDescription["zh-CN"]).toBe(keplerOrbitComponent.catalogDescription);
    expect(entry.catalogDescription["zh-CN"].length).toBeLessThanOrEqual(30);
    expect(entry.implementation).toEqual({ status: "implemented", rendererKey: "keplerOrbit" });
    const { $schema, ...generated } = z.toJSONSchema(KeplerOrbitConfigSchema);
    expect($schema).toBeDefined();
    expect(entry.configSchema).toEqual({ ...generated, default: KeplerOrbitConfigSchema.parse({}) });
    expect(entry.search.aliases.length).toBeGreaterThanOrEqual(8);
    expect(entry.search.aliases.length).toBeLessThanOrEqual(14);
  });

  it("documents the circular and Earth-like patches and angular momentum teaching goal", () => {
    const entry = fragment.components[0];
    expect(KeplerOrbitPatchSchema.parse({ eccentricity: 0.017 })).toEqual({ eccentricity: 0.017 });
    expect(keplerOrbitComponent.patchHints).toContain("eccentricity 设为约 0.017");
    expect(keplerOrbitComponent.schemaDoc).toContain("儒略年（365.25 天）");
    expect(keplerOrbitComponent.schemaDoc).toContain("比角动量守恒");
    expect(entry.patchHints).toContainEqual({
      "zh-CN": "正圆：设 eccentricity 为 0；和地球一样圆：只将 eccentricity 设为约 0.017。",
      en: "Set eccentricity to 0 for a perfect circle. For an orbit as circular as Earth's, change only eccentricity to about 0.017.",
    });
    expect(entry.capabilityTags).toContain("angular-momentum-conservation");
    expect(entry.search.concepts).toContain("specific-angular-momentum");
  });
});

describe("Kepler orbit physics", () => {
  it("matches Earth and Jupiter and halves the period for four solar masses", () => {
    expect(orbitAt().period).toBeCloseTo(1, 12);
    const jupiter = orbitAt({ semiMajorAxis: 5.203 });
    expect(Math.abs(jupiter.period - 11.868)).toBeLessThanOrEqual(0.001);
    expect(orbitAt({ semiMajorAxis: 5.203, centralMass: 4 }).period).toBeCloseTo(jupiter.period / 2, 12);
  });

  it.each([-1, 0, 1])("solves Kepler's equation on the unwrapped phase grid for turn %s", (turn) => {
    for (const e of eccentricities) {
      for (let tick = 0; tick <= 100; tick++) {
        const mean = TAU * (turn + tick / 100);
        const solution = solveKeplerEquation(e, mean);
        expect(solution.converged, `e=${e}, mean=${mean}`).toBe(true);
        if (!solution.converged) throw new Error(solution.status);
        expect(solution.iterations).toBeGreaterThanOrEqual(1);
        expect(solution.iterations).toBeLessThanOrEqual(50);
        expect(Math.abs(solution.E - e * Math.sin(solution.E) - mean)).toBeLessThan(1e-10);
      }
    }
  });

  it("locates both apsides, applies vis-viva and wraps a completed period to the initial state", () => {
    const a = 3, eccentricity = 0.7, centralMass = 2;
    const config = { semiMajorAxis: a, eccentricity, centralMass };
    const near = orbitAt({ ...config, progress: 0 });
    const far = orbitAt({ ...config, progress: 0.5 });
    expect(near.r).toBeCloseTo(a * (1 - eccentricity), 12);
    expect(near.r).toBeCloseTo(near.perihelion, 12);
    expect(near.trueAnomaly).toBeCloseTo(0, 12);
    expect(far.r).toBeCloseTo(a * (1 + eccentricity), 12);
    expect(far.r).toBeCloseTo(far.aphelion, 12);
    expect(far.trueAnomaly).toBeCloseTo(Math.PI, 12);
    expect(near.speed).toBeCloseTo(Math.sqrt(near.gm * (1 + eccentricity) / (a * (1 - eccentricity))), 12);
    expect(near.speed / far.speed).toBeCloseTo((1 + eccentricity) / (1 - eccentricity), 12);
    expect(near.apsidalSpeedRatio).toBeCloseTo(near.speed / far.speed, 12);
    expect(orbitAt({ ...config, progress: 1 })).toEqual(near);
  });

  it("has coincident foci, uniform radius and uniform speed for a circle", () => {
    for (const progress of [0, 0.125, 0.25, 0.5, 0.75, 1]) {
      const earth = orbitAt({ eccentricity: 0, progress });
      expect(earth.circular).toBe(true);
      expect(earth.c).toBeCloseTo(0, 12);
      expect(earth.r).toBeCloseTo(1, 12);
      expect(earth.otherFocusDistance).toBeCloseTo(earth.r, 12);
      expect(earth.apsidalSpeedRatio).toBeCloseTo(1, 12);
      expect(earth.speedKmPerSecond / earth.speed).toBeCloseTo(149597870.7 / (365.25 * 86400), 8);
      expect(Math.abs(earth.speedKmPerSecond - 29.785)).toBeLessThanOrEqual(0.001);
      const circle = orbitAt({ semiMajorAxis: 4, centralMass: 3, eccentricity: 0, progress });
      expect(circle.r).toBeCloseTo(4, 12);
      expect(circle.speed).toBeCloseTo(TAU * Math.sqrt(3 / 4), 12);
    }
  });

  it("preserves period, focal distances, vis-viva and angular momentum over a parameter grid", () => {
    for (const a of [0.3, 1, 5.203, 40]) for (const mass of [0.1, 1, 4, 10]) {
      for (const e of eccentricities) for (const progress of [0, 0.01, 0.2, 0.5, 0.7, 0.99, 1]) {
        const orbit = orbitAt({ semiMajorAxis: a, centralMass: mass, eccentricity: e, progress });
        const { x, y } = orbit.position;
        expect(orbit.period ** 2 / a ** 3).toBeCloseTo(1 / mass, 11);
        expect(orbit.r).toBeCloseTo(Math.hypot(x, y), 11);
        expect(orbit.otherFocusDistance).toBeCloseTo(Math.hypot(x + 2 * orbit.c, y), 11);
        expect(orbit.focusDistanceSum).toBeCloseTo(2 * a, 11);
        expect(((x + orbit.c) / a) ** 2 + (y / orbit.b) ** 2).toBeCloseTo(1, 11);
        const { vx, vy } = orbit.velocity;
        const visVivaSquared = orbit.gm * (2 / orbit.r - 1 / a);
        expect((vx ** 2 + vy ** 2) / visVivaSquared).toBeCloseTo(1, 12);
        expect(orbit.specificAngularMomentum).toBeCloseTo(TAU * a * orbit.b / orbit.period, 12);
        expect((x * vy - y * vx) / orbit.specificAngularMomentum).toBeCloseTo(1, 12);
        expect(orbit.specificAngularMomentum / orbit.arealVelocity).toBeCloseTo(2, 12);
        expect(orbit.arealVelocity * orbit.period).toBeCloseTo(Math.PI * a * orbit.b, 9);
      }
    }
  });

  it("points along dr/dE, with radial speed zero only at the apsides of an ellipse", () => {
    for (const eccentricity of eccentricities) for (let tick = 0; tick <= 100; tick++) {
      const progress = tick / 100;
      const orbit = orbitAt({ eccentricity, progress, semiMajorAxis: 3, centralMass: 2 });
      const { x, y } = orbit.position;
      const { vx, vy } = orbit.velocity;
      const tangentX = -orbit.a * y / orbit.b;
      const tangentY = orbit.b * (x + orbit.c) / orbit.a;
      const dot = vx * tangentX + vy * tangentY;
      expect(dot / (orbit.speed * Math.hypot(tangentX, tangentY))).toBeCloseTo(1, 12);
      const radialCosine = (x * vx + y * vy) / (orbit.r * orbit.speed);
      if (eccentricity === 0 || tick === 0 || tick === 50 || tick === 100) {
        expect(radialCosine).toBeCloseTo(0, 12);
      } else if (tick < 50) {
        expect(radialCosine).toBeGreaterThan(1e-6);
      } else {
        expect(radialCosine).toBeLessThan(-1e-6);
      }
    }
  });

  it("returns explicit domain failures and a finite zero-duration sector", () => {
    for (const [e, mean] of [[1, 0], [-0.1, 0], [0.5, NaN], [0.5, Infinity], [0.5, 3 * TAU]]) {
      expect(solveKeplerEquation(e, mean)).toEqual({ status: "out-of-domain", E: null, iterations: 0, converged: false });
    }
    expect(computeKeplerOrbit({ ...defaults, semiMajorAxis: 0 })).toEqual({ status: "out-of-domain" });
    expect(computeKeplerOrbitPolyline(1, 1)).toEqual({ status: "out-of-domain" });
    expect(computeKeplerSector(1, 0.9, 0.1, -0.1)).toEqual({ status: "out-of-domain" });
    expect(computeKeplerSector(1, 0.9, 0, 1.1)).toEqual({ status: "out-of-domain" });
    expect(compareKeplerSectors(1, 0.9, 0.3)).toEqual({ status: "out-of-domain" });
    expect(computeKeplerSector(1, 0.9, 0.2, 0.2)).toMatchObject({ status: "ok", area: 0, arcLength: 0 });
  });

  it.each([0, 0.5, 0.9].flatMap((e) => [0.02, 0.25].map((sweep) => ({ e, sweep }))))(
    "keeps the perihelion sweep unwrapped and both exact areas positive for e=$e, Δ=$sweep",
    ({ e, sweep }) => {
      const a = 4, b = a * Math.sqrt(1 - e * e);
      const sectors = compareKeplerSectors(a, e, sweep);
      if (sectors.status !== "ok") throw new Error(sectors.status);
      expect(sectors.perihelion.startE).toBeLessThan(0);
      expect(sectors.perihelion.endE).toBeGreaterThan(0);
      for (const [sector, middle] of [[sectors.perihelion, 0], [sectors.aphelion, Math.PI]] as const) {
        const { startE, endE, area } = sector;
        expect(startE - e * Math.sin(startE)).toBeCloseTo(middle - Math.PI * sweep, 12);
        expect(endE - e * Math.sin(endE)).toBeCloseTo(middle + Math.PI * sweep, 12);
        expect(area).toBeGreaterThan(0);
        expect(area).toBeCloseTo(Math.PI * a * b * sweep, 12);
        expect(area).toBeCloseTo(a * b / 2 * (endE - startE - e * (Math.sin(endE) - Math.sin(startE))), 12);
      }
    },
  );

  it("gives the same perihelion sweep on either side of the period seam", () => {
    const nearZero = computeKeplerSector(1, 0.9, -0.05, 0.05);
    const nearOne = computeKeplerSector(1, 0.9, 0.95, 1.05);
    if (nearZero.status !== "ok" || nearOne.status !== "ok") throw new Error("Expected two wrapped sectors");
    expect(nearOne.area).toBeCloseTo(nearZero.area, 12);
    expect(nearOne.arcLength).toBeCloseTo(nearZero.arcLength, 12);
    for (const [index, point] of nearZero.polygon.entries()) {
      expect(nearOne.polygon[index].x).toBeCloseTo(point.x, 12);
      expect(nearOne.polygon[index].y).toBeCloseTo(point.y, 12);
    }
    const [start, end] = [-0.05, 0.05].map((phase) => solveKeplerEquation(0.9, phase * TAU));
    if (!start.converged || !end.converged) throw new Error("Expected two eccentric anomalies");
    const areaFromE = Math.sqrt(1 - 0.9 ** 2) / 2 * (end.E - start.E - 0.9 * (Math.sin(end.E) - Math.sin(start.E)));
    expect(nearZero.area).toBeCloseTo(areaFromE, 12);
  });

  it("draws both exact equal-time areas within 0.5% and distinguishes distance travelled on elliptical orbits", () => {
    for (const a of [0.3, 1, 40]) for (const e of eccentricities) for (const sweep of [0.02, 0.1, 0.25]) {
      const sectors = compareKeplerSectors(a, e, sweep);
      if (sectors.status !== "ok") throw new Error(sectors.status);
      const orbit = orbitAt({ semiMajorAxis: a, eccentricity: e, centralMass: 4, sweepInterval: sweep });
      const area = Math.PI * a * orbit.b * sweep;
      expect(sectors.perihelion.area).toBe(sectors.aphelion.area);
      for (const sector of [sectors.perihelion, sectors.aphelion]) {
        expect(sector.polygon[0]).toEqual({ x: 0, y: 0 });
        expect(sector.polygon.length).toBeGreaterThanOrEqual(121);
        expect(sector.area / area).toBeCloseTo(1, 12);
        expect(sector.area / orbit.sweepTime).toBeCloseTo(orbit.arealVelocity, 10);
        expect(Math.abs(polygonArea(sector.polygon) / area - 1)).toBeLessThan(0.005);
      }
      if (e > 0) expect(sectors.perihelion.arcLength).toBeGreaterThan(sectors.aphelion.arcLength);
      else {
        expect(sectors.perihelion.arcLength).toBeCloseTo(TAU * a * sweep, 11);
        expect(sectors.aphelion.arcLength).toBeCloseTo(TAU * a * sweep, 11);
      }
    }
  });

  it("samples the closed orbit and both sector arcs uniformly in eccentric anomaly at e = 0.9", () => {
    const a = 1, e = 0.9, b = a * Math.sqrt(1 - e * e);
    const outline = computeKeplerOrbitPolyline(a, e);
    const sectors = compareKeplerSectors(a, e, 0.25);
    if (outline.status !== "ok" || sectors.status !== "ok") throw new Error("Expected a valid orbit and sweeps");
    expect(outline.points[0]).toEqual(outline.points.at(-1));
    const arcs = [
      { points: outline.points, startE: 0, endE: TAU },
      ...[sectors.perihelion, sectors.aphelion].map((sector) => ({ ...sector, points: sector.polygon.slice(1) })),
    ];
    for (const { points, startE, endE } of arcs) {
      expect(points.length).toBeGreaterThanOrEqual(121);
      for (const [index, { x, y }] of points.entries()) {
        const E = startE + (endE - startE) * index / (points.length - 1);
        expect(x).toBeCloseTo(a * (Math.cos(E) - e), 12);
        expect(y).toBeCloseTo(b * Math.sin(E), 12);
      }
    }
  });

  it("plots all eight reference planets and the log–log period-law slope and mass offset", () => {
    const plot = computeKeplerPeriodPlot(orbitAt({ centralMass: 4 }));
    expect(plot.planets.map(({ a, period }) => [a, period])).toEqual([
      [0.387, 0.241], [0.723, 0.615], [1, 1], [1.524, 1.881],
      [5.203, 11.862], [9.537, 29.457], [19.19, 84.01], [30.07, 164.8],
    ]);
    expect(plot.planets.find((planet) => planet.id === "earth")).toMatchObject({ x: 0, y: 0 });
    expect(plot.current.x).toBeCloseTo(0, 12);
    expect(plot.current.y).toBeCloseTo(Math.log10(0.5), 12);
    const [start, end] = plot.modelLine;
    expect((end.y - start.y) / (end.x - start.x)).toBeCloseTo(1.5, 12);
    expect(start.y - plot.solarLine[0].y).toBeCloseTo(-Math.log10(2), 12);
  });
});

const edgeConfigs = focuses.flatMap((focus) => [0, 0.5].flatMap((progress) =>
  [0.3, 40].flatMap((semiMajorAxis) => [0.1, 10].flatMap((centralMass) =>
    [0.02, 0.25].map((sweepInterval) => ({ focus, progress, semiMajorAxis, centralMass, sweepInterval, eccentricity: 0.9 }))))));

function render(config: KeplerOrbitConfig) {
  const markup = renderToStaticMarkup(createElement(KeplerOrbitWidget, { config, onChange: () => {} }));
  expect(markup).toMatch(/^<(section|div)/);
  expect(markup).not.toMatch(/NaN|Infinity|undefined/);
  return markup;
}

describe("Kepler orbit SSR", () => {
  it("renders the default orbit with two sector polygons and a labelled SVG", () => {
    const markup = render(defaults);
    expect(markup).toContain('role="img"');
    expect(markup.match(/<polygon /g)).toHaveLength(2);
    expect(markup.match(/<polyline /g)).toHaveLength(1);
    expect(markup).toContain("比角动量 h 守恒");
  });

  it.each(edgeConfigs)("renders all boundaries ($focus, a=$semiMajorAxis M=$centralMass phase=$progress Δ=$sweepInterval)", (config) => {
    const markup = render(config);
    expect(markup).toContain('viewBox="0 0 680 515"');
    expect(markup.match(/<svg /g)).toHaveLength(config.focus === "period" ? 2 : 1);
  });

  it.each(focuses)("renders a circle with coincident foci in %s mode", (focus) => {
    const markup = render({ ...defaults, eccentricity: 0, focus });
    expect(markup).toContain("两个焦点重合于中心恒星");
    expect(markup).toContain("圆轨道：r 处处等于 a");
    expect(markup).not.toMatch(/近日点|远日点|×/);
  });

  it("renders a safe domain note even if an invalid config reaches the widget", () => {
    expect(render({ ...defaults, semiMajorAxis: Infinity })).toContain("参数超出椭圆轨道模型的适用范围");
  });
});

describe("Kepler period plot tooltips", () => {
  it("renders one non-empty title string per reference planet", () => {
    const markup = render({ ...defaults, focus: "period" });
    expect(markup).not.toContain("<title></title>");
    expect(markup).toMatch(/<title>水星 · [\d.]+ AU · [\d.]+ 年<\/title>/);
    expect(markup.match(/<title>[^<]+ AU · [^<]+<\/title>/g)).toHaveLength(8);
  });
});
