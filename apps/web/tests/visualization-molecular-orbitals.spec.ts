import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MolecularOrbitalsWidget } from "../src/components/generative-ui/interactive/molecular-orbitals";
import {
  computeMolecularOrbitals, DEFAULT_MOLECULAR_ORBITALS_CONFIG, getMolecularOrbitalGeometry,
  MOLECULAR_ORBITAL_CHARGES, MOLECULAR_ORBITAL_FAMILIES, MOLECULAR_ORBITAL_MOLECULES,
  MolecularOrbitalsConfigSchema, molecularOrbitalsComponent, MolecularOrbitalsPatchSchema,
  projectMolecularOrbital, projectOrbitalLobe, type OrbitalLobe, type MolecularOrbitalsConfig,
} from "../src/lib/interactive/components/molecular-orbitals";

const defaults = DEFAULT_MOLECULAR_ORBITALS_CONFIG;
const model = (molecule: MolecularOrbitalsConfig["molecule"], charge = 0) => computeMolecularOrbitals({ ...defaults, molecule, charge });
const markup = (config: MolecularOrbitalsConfig) => renderToStaticMarkup(createElement(MolecularOrbitalsWidget, { config, onChange: () => {} }));

describe("molecular orbital contracts", () => {
  it("parses empty input to the full default and keeps empty patches empty", () => {
    expect(MolecularOrbitalsConfigSchema.parse({})).toEqual({ molecule: "O2", charge: 0, selectedOrbital: "pi-star-p" });
    expect(MolecularOrbitalsPatchSchema.parse({})).toEqual({});
  });

  it.each([
    { charge: -3 }, { charge: 3 }, { charge: 0.5 }, { charge: Infinity }, { charge: NaN },
    { molecule: "CO" }, { selectedOrbital: "d" }, { html: "<b>" }, { script: "x" },
  ])("rejects invalid config and patch %j", (input) => {
    expect(MolecularOrbitalsConfigSchema.safeParse(input).success).toBe(false);
    expect(MolecularOrbitalsPatchSchema.safeParse(input).success).toBe(false);
  });

  it.each([{ molecule: "H2" }, { charge: -2 }, { selectedOrbital: "sigma-p" }])("merges the single-field patch %j", (input) => {
    const patch = MolecularOrbitalsPatchSchema.parse(input);
    expect(patch).toEqual(input);
    expect(MolecularOrbitalsConfigSchema.parse({ ...defaults, ...patch })).toEqual({ ...defaults, ...input });
  });

  it("keeps the fragment closed and exactly aligned with runtime defaults, enums and bounds", () => {
    const { components } = JSON.parse(readFileSync(new URL("../../../data/visualization-components/batches/agent-b-016.catalog.json", import.meta.url), "utf8"));
    expect(components).toHaveLength(1);
    const [entry] = components;
    const { properties } = z.toJSONSchema(MolecularOrbitalsConfigSchema);
    const { properties: patchProperties } = z.toJSONSchema(MolecularOrbitalsPatchSchema);
    expect(entry).toMatchObject({
      componentId: molecularOrbitalsComponent.componentId,
      version: 1,
      name: { "zh-CN": molecularOrbitalsComponent.name },
      catalogDescription: { "zh-CN": molecularOrbitalsComponent.catalogDescription },
      implementation: { status: "implemented", rendererKey: "molecularOrbitals" },
      configSchema: { type: "object", additionalProperties: false, default: MolecularOrbitalsConfigSchema.parse({}) },
    });
    expect(entry.catalogDescription["zh-CN"].length).toBeLessThanOrEqual(30);
    expect(entry.configSchema.properties).toEqual(properties);
    expect(entry.configSchema.required).toEqual(Object.keys(defaults));
    expect(patchProperties).toEqual({
      molecule: { type: "string", enum: entry.configSchema.properties.molecule.enum },
      charge: { type: "integer", minimum: entry.configSchema.properties.charge.minimum, maximum: entry.configSchema.properties.charge.maximum },
      selectedOrbital: { type: "string", enum: entry.configSchema.properties.selectedOrbital.enum },
    });
  });
});

describe("qualitative orbital filling", () => {
  it.each([
    ["H2", 1, 0], ["He2", 0, 0], ["Li2", 1, 0], ["Be2", 0, 0], ["B2", 1, 2],
    ["C2", 2, 0], ["N2", 3, 0], ["O2", 2, 2], ["F2", 1, 0], ["Ne2", 0, 0],
  ] as const)("gives neutral %s the expected bond order, spins and magnetism", (molecule, bondOrder, unpaired) => {
    const result = model(molecule);
    expect(result.status).toBe("ok");
    expect(result.bondOrder).toBeCloseTo(bondOrder);
    expect(result.unpaired).toBe(unpaired);
    expect(result.magnetism).toBe(unpaired > 0 ? "paramagnetic" : "diamagnetic");
    expect(result.unbound).toBe(bondOrder === 0);
  });

  it.each([
    ["H2", 1, 0.5, 1], ["He2", 1, 0.5, 1], ["O2", 1, 2.5, 1], ["O2", -1, 1.5, 1],
    ["O2", -2, 1, 0], ["N2", 1, 2.5, 1], ["O2", 2, 3, 0],
  ] as const)("fills %s at charge %i", (molecule, charge, bondOrder, unpaired) => {
    const result = model(molecule, charge);
    expect(result.status).toBe("ok");
    expect(result.bondOrder).toBeCloseTo(bondOrder);
    expect(result.unpaired).toBe(unpaired);
  });

  it("swaps π2p and σ2p between the two ordering regimes", () => {
    expect(model("B2").levels.map(({ family }) => family)).toEqual(["sigma-s", "sigma-star-s", "pi-p", "sigma-p", "pi-star-p", "sigma-star-p"]);
    const oxygen = model("O2");
    expect(oxygen.levels.map(({ family }) => family)).toEqual(["sigma-s", "sigma-star-s", "sigma-p", "pi-p", "pi-star-p", "sigma-star-p"]);
    expect(oxygen.configuration).toBe("KK (σ2s)² (σ*2s)² (σ2p)² (π2p)⁴ (π*2p)²");
    expect(model("H2").configuration).toBe("(σ1s)²");
  });

  it.each([
    ["O2", 0, { homo: "pi-star-p", somo: "pi-star-p", lumo: "sigma-star-p" }],
    ["N2", 0, { homo: "sigma-p", somo: null, lumo: "pi-star-p" }],
    ["B2", 0, { homo: "pi-p", somo: "pi-p", lumo: "sigma-p" }],
    ["O2", 1, { homo: "pi-star-p", somo: "pi-star-p", lumo: "pi-star-p" }],
    ["B2", 1, { homo: "pi-p", somo: "pi-p", lumo: "pi-p" }],
    ["O2", -1, { homo: "pi-star-p", somo: "pi-star-p", lumo: "sigma-star-p" }],
    ["O2", -2, { homo: "pi-star-p", somo: null, lumo: "sigma-star-p" }],
    ["Ne2", 0, { homo: "sigma-star-p", somo: null, lumo: null }],
  ] as const)("identifies HOMO, SOMO and LUMO levels for %s at charge %i", (molecule, charge, frontier) => {
    expect(model(molecule, charge).frontier).toEqual(frontier);
  });

  it("pairs an added electron in O₂'s π*2p SOMO before filling σ*2p", () => {
    const neutral = model("O2").levels.find(({ family }) => family === "pi-star-p")!;
    const anion = model("O2", -1).levels.find(({ family }) => family === "pi-star-p")!;
    expect(neutral.orbitals.map(({ spins }) => spins)).toEqual([["up"], ["up"]]);
    expect(anion.orbitals.map(({ spins }) => spins)).toEqual([["up", "down"], ["up"]]);
    expect(model("O2", -1).levels.find(({ family }) => family === "sigma-star-p")?.electrons).toBe(0);
  });

  it("places the two boron π electrons in distinct orbitals with parallel spin", () => {
    const pi = model("B2").levels.find(({ family }) => family === "pi-p")!;
    expect(pi.orbitals.map(({ id, spins }) => ({ id, spins }))).toEqual([
      { id: "pi-p-x", spins: ["up"] }, { id: "pi-p-y", spins: ["up"] },
    ]);
  });

  it("distinguishes bare H₂²⁺, core-only Li₂²⁺ and σ1s² in He₂²⁺", () => {
    expect(model("H2", 2)).toMatchObject({
      status: "no-electrons", totalElectrons: 0, valenceElectrons: 0, coreElectrons: 0, unpaired: 0, bondOrder: 0, unbound: true,
      frontier: { homo: null, somo: null, lumo: "sigma-s" },
    });
    expect(model("Li2", 2)).toMatchObject({
      status: "ok", totalElectrons: 4, valenceElectrons: 0, coreElectrons: 4, configuration: "KK", bondOrder: 0, unbound: true,
      frontier: { homo: null, somo: null, lumo: "sigma-s" },
    });
    const helium = model("He2", 2);
    expect(helium).toMatchObject({
      status: "ok", totalElectrons: 2, valenceElectrons: 2, coreElectrons: 0, configuration: "(σ1s)²", unpaired: 0,
      frontier: { homo: "sigma-s", somo: null, lumo: "sigma-star-s" },
    });
    expect(helium.bondOrder).toBeCloseTo(1);
  });

  it.each([["He2", -1], ["He2", -2], ["Ne2", -1], ["Ne2", -2]] as const)("leaves every orbital of %s at charge %i unfilled above model capacity", (molecule, charge) => {
    const result = model(molecule, charge);
    expect(result).toMatchObject({ status: "exceeds-model", bondOrder: null, unpaired: null, magnetism: null, configuration: null, frontier: { homo: null, somo: null, lumo: null } });
    expect(result.valenceElectrons).toBeGreaterThan(result.capacity);
    expect(result.orbitals.every(({ electrons, spins }) => electrons === 0 && spins.length === 0)).toBe(true);
  });

  it("compares all supported charge states, omitting states above model capacity", () => {
    expect(model("O2").chargeSeries).toEqual([
      { charge: -2, bondOrder: 1, unpaired: 0 }, { charge: -1, bondOrder: 1.5, unpaired: 1 },
      { charge: 0, bondOrder: 2, unpaired: 2 }, { charge: 1, bondOrder: 2.5, unpaired: 1 },
      { charge: 2, bondOrder: 3, unpaired: 0 },
    ]);
    expect(model("Ne2", -2).chargeSeries.map(({ charge }) => charge)).toEqual([0, 1, 2]);
    expect(model("B2", 2)).toMatchObject({ bondOrder: 0, unbound: true });
  });

  it("conserves electrons, spin and bond order throughout the molecule and charge grid", () => {
    for (const [i, molecule] of MOLECULAR_ORBITAL_MOLECULES.entries()) for (const charge of MOLECULAR_ORBITAL_CHARGES) {
      const result = model(molecule, charge);
      const total = 2 * (i + 1) - charge;
      const core = i < 2 ? 0 : 4;
      expect(result.totalElectrons).toBe(total);
      expect(result.coreElectrons).toBe(core);
      expect(result.valenceElectrons + result.coreElectrons).toBe(result.totalElectrons);
      expect(result.status === "no-electrons").toBe(total === 0);
      const filled = result.orbitals.reduce((sum, orbital) => sum + orbital.electrons, 0);
      expect(filled).toBe(total - core > result.capacity ? 0 : result.valenceElectrons);
      for (const { electrons, spins } of result.orbitals) {
        expect(electrons).toBeLessThanOrEqual(2);
        expect(spins).toEqual((["up", "down"] as const).slice(0, electrons));
      }
      if (result.status === "exceeds-model") continue;
      expect(filled + core).toBe(total);
      const imbalance = result.orbitals.reduce((sum, orbital) => sum + (orbital.kind === "bonding" ? 1 : -1) * orbital.electrons, 0);
      expect(result.bondOrder).toBeCloseTo(imbalance / 2);
      expect(result.unpaired).toBe(result.orbitals.filter(({ electrons }) => electrons === 1).length);
      expect(result.unbound).toBe(imbalance <= 0);
      for (const [index, level] of result.levels.entries()) {
        if (level.electrons < 2 * level.orbitals.length) expect(result.levels.slice(index + 1).every(({ electrons }) => electrons === 0)).toBe(true);
        if (level.orbitals.length === 2 && level.electrons === 2) expect(level.orbitals.map(({ electrons }) => electrons)).toEqual([1, 1]);
      }
    }
  });
});

describe("orbital geometry and projection", () => {
  const zPlane = (offset: number) => ({ normal: [0, 0, 1], offset });
  const axialPlane = { normal: [0, 1, 0], offset: 0 };

  it.each([
    ["sigma-s", [1], []],
    ["sigma-star-s", [1, -1], [zPlane(0)]],
    ["sigma-p", [-1, 1, -1], [zPlane(-0.7), zPlane(0.7)]],
    ["sigma-star-p", [1, -1, 1, -1], [zPlane(-0.7), zPlane(0), zPlane(0.7)]],
    ["pi-p", [1, -1], [axialPlane]],
    ["pi-star-p", [1, -1, -1, 1], [axialPlane, zPlane(0)]],
  ] as const)("returns %s lobe phases and nodal planes", (selectedOrbital, phases, planes) => {
    const geometry = getMolecularOrbitalGeometry({ ...defaults, selectedOrbital });
    expect(geometry.status).toBe("ok");
    expect(geometry.nuclei).toEqual([[0, 0, -0.7], [0, 0, 0.7]]);
    expect(geometry.lobes.map(({ phase }) => phase)).toEqual(phases);
    expect(geometry.nodalPlanes).toEqual(planes);
    for (const { center, semiAxes } of geometry.lobes) for (const { normal, offset } of geometry.nodalPlanes) {
      const dot = (vector: OrbitalLobe["center"]) => vector.reduce((sum, value, i) => sum + value * normal[i], 0);
      expect(Math.abs(dot(center) - offset)).toBeGreaterThan(Math.hypot(...semiAxes.map(dot)));
    }
  });

  it("separates σ2p and σ*2p lobes into successive regions along the internuclear axis", () => {
    const bonding = getMolecularOrbitalGeometry({ ...defaults, selectedOrbital: "sigma-p" });
    const antibonding = getMolecularOrbitalGeometry({ ...defaults, selectedOrbital: "sigma-star-p" });
    expect(bonding.lobes.map(({ center: [, , z] }) => Math.sign(z))).toEqual([-1, 0, 1]);
    expect(antibonding.lobes.map(({ center: [, , z] }) => z < -0.7 ? 0 : z < 0 ? 1 : z < 0.7 ? 2 : 3)).toEqual([0, 1, 2, 3]);
    const projection = projectMolecularOrbital(antibonding, Math.PI / 2, 0);
    expect(projection.status).toBe("ok");
    if (projection.status !== "ok") return;
    for (const { x } of projection.planes[0]) expect(x).toBeLessThan(0);
    for (const { x } of projection.planes[1]) expect(x).toBeCloseTo(0, 12);
    for (const { x } of projection.planes[2]) expect(x).toBeGreaterThan(0);
  });

  it("reports unavailable period-one p orbitals and substitutes σ1s", () => {
    expect(getMolecularOrbitalGeometry({ ...defaults, molecule: "H2", selectedOrbital: "pi-p" })).toMatchObject({
      status: "unavailable", family: "sigma-s", label: "σ1s",
    });
    expect(getMolecularOrbitalGeometry({ ...defaults, molecule: "He2", selectedOrbital: "sigma-star-s" })).toMatchObject({
      status: "ok", family: "sigma-star-s", label: "σ*1s",
    });
  });

  const cameraGrid = [-Math.PI, -Math.PI / 2, -Math.PI / 4, 0, Math.PI / 4, Math.PI / 2, Math.PI];
  const sphere = { center: [0, 0, 0], semiAxes: [[0.75, 0, 0], [0, 0.75, 0], [0, 0, 0.75]], phase: 1 } as const;

  it("projects a sphere at the camera rotation origin to a circle of the same radius", () => {
    for (const yaw of cameraGrid) for (const pitch of cameraGrid) {
      const projection = projectOrbitalLobe(sphere, yaw, pitch);
      expect(projection.status).toBe("ok");
      if (projection.status !== "ok") continue;
      expect(projection.perspective).toBe(1);
      expect(projection.rx).toBeCloseTo(0.75, 12);
      expect(projection.ry).toBeCloseTo(0.75, 12);
    }
  });

  it("recovers the covariance ellipse's major axis and applies the center's perspective factor", () => {
    const angle = Math.PI / 6, c = Math.cos(angle), s = Math.sin(angle);
    const projection = projectOrbitalLobe({
      center: [0.3, 0, 0.7], semiAxes: [[2 * c, 2 * s, 0], [-s, c, 0], [0, 0, 0.25]], phase: 1,
    }, 0, 0);
    expect(projection.status).toBe("ok");
    if (projection.status !== "ok") return;
    expect(projection.angle).toBeCloseTo(angle, 12);
    expect(projection.perspective).toBeCloseTo(1.25, 12);
    expect(projection.x).toBeCloseTo(0.375, 12);
    expect(projection.rx).toBeCloseTo(2.5, 12);
    expect(projection.ry).toBeCloseTo(1.25, 12);
  });

  it("returns a status for the camera singularity, nonfinite angles and degenerate ellipsoids", () => {
    expect(projectOrbitalLobe({ ...sphere, center: [0, 0, 3.5] }, 0, 0)).toEqual({ status: "invalid-projection" });
    expect(projectOrbitalLobe({ ...sphere, semiAxes: [[1, 0, 0], [0, 0, 0], [0, 0, 0]] }, 0, 0)).toEqual({ status: "invalid-projection" });
    expect(projectMolecularOrbital(getMolecularOrbitalGeometry(defaults), Infinity, 0)).toEqual({ status: "invalid-projection" });
  });

  it("fits every lobe, nucleus and nodal plane throughout the camera grid in depth order", () => {
    for (const selectedOrbital of MOLECULAR_ORBITAL_FAMILIES) {
      const geometry = getMolecularOrbitalGeometry({ ...defaults, selectedOrbital });
      for (const yaw of cameraGrid) for (const pitch of cameraGrid) {
        const projection = projectMolecularOrbital(geometry, yaw, pitch);
        expect(projection.status).toBe("ok");
        if (projection.status !== "ok") continue;
        const { fit, lobes, nuclei, planes } = projection;
        expect(fit).toBeGreaterThan(0);
        expect(fit).toBeLessThanOrEqual(1);
        expect(lobes.map(({ depth }) => depth)).toEqual(lobes.map(({ depth }) => depth).sort((a, b) => a - b));
        for (const { x, y, rx, ry, halfWidth, halfHeight, angle, depth, perspective } of lobes) {
          expect([x, y, rx, ry, halfWidth, halfHeight, angle, depth, perspective].every(Number.isFinite)).toBe(true);
          expect((Math.abs(x) + halfWidth) * fit).toBeLessThanOrEqual(1.800001);
          expect((Math.abs(y) + halfHeight) * fit).toBeLessThanOrEqual(1.800001);
        }
        for (const point of [...nuclei, ...planes.flat()]) {
          expect(Object.values(point).every(Number.isFinite)).toBe(true);
          expect(Math.max(Math.abs(point.x), Math.abs(point.y)) * fit).toBeLessThanOrEqual(1.800001);
        }
      }
    }
  });

  it("uniformly scales a wide projected lobe into the scene", () => {
    const geometry = getMolecularOrbitalGeometry({ ...defaults, selectedOrbital: "sigma-s" });
    const projection = projectMolecularOrbital({
      ...geometry, lobes: [{ ...sphere, semiAxes: [[3, 0, 0], [0, 1, 0], [0, 0, 1]] }],
    }, 0, 0);
    expect(projection.status).toBe("ok");
    if (projection.status !== "ok") return;
    expect(projection.fit).toBeCloseTo(0.6, 12);
    expect(projection.lobes[0].halfWidth * projection.fit).toBeCloseTo(1.8, 12);
  });
});

describe("molecular orbital SSR", () => {
  it("renders the default O₂ diagram and its paramagnetism explanation", () => {
    const html = markup(defaults);
    expect(html).toMatch(/^<(section|div)\b/);
    expect(html).toMatch(/SOMO<tspan[^>]*>\s*(?:（半满）|\(singly occupied\))/);
    expect(html).toContain("LUMO");
    expect(html).toContain("KK (σ2s)² (σ*2s)² (σ2p)² (π2p)⁴ (π*2p)²");
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
  });

  it.each([0, -1])("explains the Lewis prediction, liquid oxygen and SOMO filling when showing O₂ at charge %i", (charge) => {
    const html = markup({ ...defaults, charge });
    expect(html).toMatch(/路易斯结构将所有电子画成对，由此会预测抗磁性|Lewis structure of neutral O₂ pairs all electrons and would predict diamagnetism/);
    expect(html).toMatch(/各放一个未成对电子，预测顺磁性|predicts paramagnetism from two unpaired electrons/);
    expect(html).toMatch(/液氧吸附在强磁铁的磁极之间|Liquid oxygen visibly clings between the poles of a strong magnet/);
    expect(html).toMatch(/先在 SOMO（π\*2p）中与一个电子配对，之后才会填到 σ\*2p|pairs in the π\*2p SOMO before σ\*2p starts to fill/);
  });

  it.each(MOLECULAR_ORBITAL_MOLECULES)("renders finite markup for every charge and selection of %s", (molecule) => {
    for (const charge of MOLECULAR_ORBITAL_CHARGES) for (const selectedOrbital of MOLECULAR_ORBITAL_FAMILIES) {
      const html = markup({ molecule, charge, selectedOrbital });
      expect(html).toMatch(/^<(section|div)\b/);
      expect(html.match(/<svg\b/g)).toHaveLength(2);
      expect(html).not.toMatch(/NaN|Infinity|undefined/);
    }
  });

  it("renders the H₂ p-orbital fallback and gives separate explanations for model limits", () => {
    const unavailable = markup({ ...defaults, molecule: "H2", selectedOrbital: "pi-p" });
    expect(unavailable).toMatch(/改为显示 σ1s|Displaying σ1s instead/);
    expect(unavailable).toContain("<ellipse");
    expect(markup({ ...defaults, molecule: "Be2" })).toMatch(/极弱的结合|very weak binding/);
    expect(markup({ ...defaults, molecule: "Ne2", charge: -1 })).toMatch(/超过图中容量|exceeds the displayed capacity/);
    expect(markup({ ...defaults, molecule: "Ne2" })).toMatch(/图中没有 LUMO|none of them is the LUMO/);
    expect(markup({ ...defaults, molecule: "H2", charge: 2 })).toMatch(/总电子数为零|zero total electrons/);
  });
});
