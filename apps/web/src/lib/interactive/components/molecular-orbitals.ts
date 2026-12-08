import { z } from "zod";
import type { SpatialVector } from "./molecular-geometry";
import type { ImplementedComponent } from "./types";

const fields = {
  molecule: z.enum(["H2", "He2", "Li2", "Be2", "B2", "C2", "N2", "O2", "F2", "Ne2"]),
  charge: z.number().int().min(-2).max(2),
  selectedOrbital: z.enum(["sigma-s", "sigma-star-s", "pi-p", "pi-star-p", "sigma-p", "sigma-star-p"]),
};
export const MolecularOrbitalsConfigSchema = z.object({
  molecule: fields.molecule.default("O2"),
  charge: fields.charge.default(0),
  selectedOrbital: fields.selectedOrbital.default("pi-star-p"),
}).strict();
export const MolecularOrbitalsPatchSchema = z.object(fields).partial().strict();
export type MolecularOrbitalsConfig = z.infer<typeof MolecularOrbitalsConfigSchema>;
export const DEFAULT_MOLECULAR_ORBITALS_CONFIG = MolecularOrbitalsConfigSchema.parse({});

type Molecule = MolecularOrbitalsConfig["molecule"];
type OrbitalFamily = MolecularOrbitalsConfig["selectedOrbital"];
type OrbitalId = OrbitalFamily | `${"pi-p" | "pi-star-p"}-${"x" | "y"}`;

export const MOLECULAR_ORBITAL_MOLECULES = fields.molecule.options;
export const MOLECULAR_ORBITAL_FAMILIES = fields.selectedOrbital.options;
export const MOLECULAR_ORBITAL_CHARGES = [-2, -1, 0, 1, 2] as const;
const atomicNumbers: Record<Molecule, number> = { H2: 1, He2: 2, Li2: 3, Be2: 4, B2: 5, C2: 6, N2: 7, O2: 8, F2: 9, Ne2: 10 };
const periodOne: readonly OrbitalFamily[] = ["sigma-s", "sigma-star-s"];
const mixedOrder: readonly OrbitalFamily[] = [...periodOne, "pi-p", "sigma-p", "pi-star-p", "sigma-star-p"];
const standardOrder: readonly OrbitalFamily[] = [...periodOne, "sigma-p", "pi-p", "pi-star-p", "sigma-star-p"];
const superscript = ["⁰", "¹", "²", "³", "⁴"] as const;

export function molecularOrbitalLabel(family: OrbitalFamily, period: 1 | 2) {
  switch (family) {
    case "sigma-s": return period === 1 ? "σ1s" : "σ2s";
    case "sigma-star-s": return period === 1 ? "σ*1s" : "σ*2s";
    case "pi-p": return "π2p";
    case "pi-star-p": return "π*2p";
    case "sigma-p": return "σ2p";
    case "sigma-star-p": return "σ*2p";
  }
}

function fillMolecularOrbitals(molecule: Molecule, charge: number) {
  const atomicNumber = atomicNumbers[molecule];
  const period = atomicNumber <= 2 ? 1 : 2;
  const spMixing = period === 2 && atomicNumber <= 7;
  const coreElectrons = period === 1 ? 0 : 4;
  const totalElectrons = 2 * atomicNumber - charge;
  const valenceElectrons = totalElectrons - coreElectrons;
  const capacity = period === 1 ? 4 : 16;
  const status = valenceElectrons > capacity ? "exceeds-model" : totalElectrons === 0 ? "no-electrons" : "ok";
  let remaining = status === "exceeds-model" ? 0 : valenceElectrons;
  const order = period === 1 ? periodOne : spMixing ? mixedOrder : standardOrder;
  const levels = order.map((family) => {
    const label = molecularOrbitalLabel(family, period);
    const kind = family.includes("star") ? "antibonding" : "bonding";
    const ids: OrbitalId[] = family === "pi-p" || family === "pi-star-p" ? [`${family}-x`, `${family}-y`] : [family];
    const electrons = Math.min(2 * ids.length, remaining);
    remaining -= electrons;
    const orbitals = ids.map((id, index) => {
      const spins: Array<"up" | "down"> = [];
      if (electrons > index) spins.push("up");
      if (electrons > ids.length + index) spins.push("down");
      return { id, label, kind, electrons: spins.length, spins } as const;
    });
    return { family, label, electrons, orbitals };
  });
  const orbitals = levels.flatMap((level) => level.orbitals);
  const bondingElectrons = orbitals.reduce((sum, orbital) => sum + (orbital.kind === "bonding" ? orbital.electrons : 0), 0);
  const bondOrder = status === "exceeds-model" ? null : (2 * bondingElectrons - valenceElectrons) / 2;
  const unpaired = status === "exceeds-model" ? null : orbitals.filter((orbital) => orbital.electrons === 1).length;
  // Frontier ids refer to drawn levels. HOMO is the highest occupied level.
  // SOMO is that level if it has a singly occupied orbital. LUMO is the level of the lowest empty orbital,
  // which shares the SOMO level when only one member of a degenerate pair is occupied.
  const highestOccupied = levels.findLast((level) => level.electrons > 0);
  const frontier = {
    homo: highestOccupied?.family ?? null,
    somo: highestOccupied?.orbitals.some(({ electrons }) => electrons === 1) ? highestOccupied.family : null,
    lumo: status === "exceeds-model" ? null : levels.find(({ orbitals }) => orbitals.some(({ electrons }) => electrons === 0))?.family ?? null,
  };
  const configuration = status === "exceeds-model" ? null : [
    ...(coreElectrons ? ["KK"] : []),
    ...levels.filter((level) => level.electrons > 0).map((level) => `(${level.label})${superscript[level.electrons]}`),
  ].join(" ");
  return {
    period, spMixing, coreElectrons, valenceElectrons, totalElectrons, capacity, status, levels, orbitals, bondOrder, unpaired, configuration, frontier,
    magnetism: unpaired === null ? null : unpaired > 0 ? "paramagnetic" : "diamagnetic",
    unbound: bondOrder !== null && bondOrder <= 0,
  } as const;
}

export function computeMolecularOrbitals({ molecule, charge }: MolecularOrbitalsConfig) {
  const result = fillMolecularOrbitals(molecule, charge);
  const chargeSeries = MOLECULAR_ORBITAL_CHARGES.flatMap((q) => {
    const sample = q === charge ? result : fillMolecularOrbitals(molecule, q);
    return sample.bondOrder === null || sample.unpaired === null ? [] : [{ charge: q, bondOrder: sample.bondOrder, unpaired: sample.unpaired }];
  });
  return { ...result, chargeSeries };
}

export type OrbitalLobe = {
  center: SpatialVector;
  semiAxes: readonly [SpatialVector, SpatialVector, SpatialVector];
  phase: 1 | -1;
};
type NodalPlane = { normal: SpatialVector; offset: number };

function lobe(y: number, z: number, rx: number, ry: number, rz: number, phase: OrbitalLobe["phase"]): OrbitalLobe {
  return { center: [0, y, z], semiAxes: [[rx, 0, 0], [0, ry, 0], [0, 0, rz]], phase };
}

const midplane: NodalPlane = { normal: [0, 0, 1], offset: 0 };
const axialPlane: NodalPlane = { normal: [0, 1, 0], offset: 0 };
const nuclei: ReadonlyArray<SpatialVector> = [[0, 0, -0.7], [0, 0, 0.7]];
const nearNucleusPlanes = nuclei.map(([, , offset]): NodalPlane => ({ normal: midplane.normal, offset }));
const orbitalShapes: Record<OrbitalFamily, { lobes: OrbitalLobe[]; nodalPlanes: NodalPlane[] }> = {
  "sigma-s": { lobes: [lobe(0, 0, 0.43, 0.43, 1.12, 1)], nodalPlanes: [] },
  "sigma-star-s": {
    lobes: [lobe(0, -0.93, 0.42, 0.42, 0.59, 1), lobe(0, 0.93, 0.42, 0.42, 0.59, -1)],
    nodalPlanes: [midplane],
  },
  "sigma-p": {
    lobes: [lobe(0, -1.1, 0.23, 0.23, 0.38, -1), lobe(0, 0, 0.42, 0.42, 0.68, 1), lobe(0, 1.1, 0.23, 0.23, 0.38, -1)],
    nodalPlanes: nearNucleusPlanes,
  },
  "sigma-star-p": {
    lobes: [lobe(0, -1.16, 0.36, 0.36, 0.42, 1), lobe(0, -0.35, 0.19, 0.19, 0.33, -1), lobe(0, 0.35, 0.19, 0.19, 0.33, 1), lobe(0, 1.16, 0.36, 0.36, 0.42, -1)],
    nodalPlanes: [nearNucleusPlanes[0], midplane, nearNucleusPlanes[1]],
  },
  "pi-p": {
    lobes: [lobe(0.32, 0, 0.31, 0.28, 1.13, 1), lobe(-0.32, 0, 0.31, 0.28, 1.13, -1)],
    nodalPlanes: [axialPlane],
  },
  "pi-star-p": {
    lobes: [lobe(0.36, -0.72, 0.28, 0.31, 0.58, 1), lobe(0.36, 0.72, 0.28, 0.31, 0.58, -1), lobe(-0.36, -0.72, 0.28, 0.31, 0.58, -1), lobe(-0.36, 0.72, 0.28, 0.31, 0.58, 1)],
    nodalPlanes: [axialPlane, midplane],
  },
};

export function getMolecularOrbitalGeometry({ molecule, selectedOrbital }: MolecularOrbitalsConfig) {
  const period = atomicNumbers[molecule] <= 2 ? 1 : 2;
  const available = period === 2 || periodOne.includes(selectedOrbital);
  const family = available ? selectedOrbital : "sigma-s";
  return {
    status: available ? "ok" : "unavailable", family, label: molecularOrbitalLabel(family, period), nuclei, ...orbitalShapes[family],
  } as const;
}

const cameraDistance = 3.5;

function rotateVector([x, y, z]: SpatialVector, yaw: number, pitch: number): SpatialVector {
  const rx = x * Math.cos(yaw) + z * Math.sin(yaw);
  const rz = -x * Math.sin(yaw) + z * Math.cos(yaw);
  return [rx, y * Math.cos(pitch) - rz * Math.sin(pitch), y * Math.sin(pitch) + rz * Math.cos(pitch)];
}

function projectPoint(point: SpatialVector, yaw: number, pitch: number) {
  const [x, y, depth] = rotateVector(point, yaw, pitch);
  if (![x, y, depth].every(Number.isFinite) || depth >= cameraDistance - 0.01) return null;
  const perspective = cameraDistance / (cameraDistance - depth);
  return { x: x * perspective, y: y * perspective, depth, perspective };
}

export function projectOrbitalLobe({ center, semiAxes, phase }: OrbitalLobe, yaw: number, pitch: number) {
  const projected = projectPoint(center, yaw, pitch);
  if (!projected) return { status: "invalid-projection" } as const;
  const axes = semiAxes.map((axis) => rotateVector(axis, yaw, pitch));
  const xx = axes.reduce((sum, [x]) => sum + x * x, 0);
  const xy = axes.reduce((sum, [x, y]) => sum + x * y, 0);
  const yy = axes.reduce((sum, [, y]) => sum + y * y, 0);
  const discriminant = Math.hypot(xx - yy, 2 * xy);
  const major = (xx + yy + discriminant) / 2;
  const minor = Math.max(0, (xx + yy - discriminant) / 2);
  const angle = discriminant <= Number.EPSILON * major * 8 ? 0 : Math.atan2(2 * xy, xx - yy) / 2;
  const { perspective } = projected;
  const rx = Math.sqrt(major) * perspective, ry = Math.sqrt(minor) * perspective;
  const halfWidth = Math.sqrt(xx) * perspective, halfHeight = Math.sqrt(yy) * perspective;
  if (minor <= 0 || ![rx, ry, angle, halfWidth, halfHeight, projected.x, projected.y].every(Number.isFinite)) {
    return { status: "invalid-projection" } as const;
  }
  return { status: "ok", ...projected, phase, rx, ry, angle, halfWidth, halfHeight } as const;
}

export function projectMolecularOrbital(geometry: ReturnType<typeof getMolecularOrbitalGeometry>, yaw: number, pitch: number) {
  const lobes = geometry.lobes.map((shape) => projectOrbitalLobe(shape, yaw, pitch));
  const points = geometry.nuclei.map((point) => projectPoint(point, yaw, pitch));
  const planes = geometry.nodalPlanes.map(({ normal, offset }) => {
    const corners = [[-1.12, -1.12], [1.12, -1.12], [1.12, 1.12], [-1.12, 1.12]];
    return corners.map(([a, b]) => projectPoint(normal[2] === 1 ? [a, b, offset] : [a, offset, b], yaw, pitch));
  });
  if (!lobes.every((shape) => shape.status === "ok") || !points.every((point) => point !== null)
    || !planes.every((plane) => plane.every((point) => point !== null))) {
    return { status: "invalid-projection" } as const;
  }
  const extent = Math.max(
    ...lobes.map(({ x, y, halfWidth, halfHeight }) => Math.max(Math.abs(x) + halfWidth, Math.abs(y) + halfHeight)),
    ...[...points, ...planes.flat()].map(({ x, y }) => Math.max(Math.abs(x), Math.abs(y))),
  );
  return { status: "ok", lobes: lobes.sort((a, b) => a.depth - b.depth), nuclei: points, planes, fit: Math.min(1, 1.8 / extent) } as const;
}

export const molecularOrbitalsComponent: ImplementedComponent = {
  implemented: true, componentId: "chem.molecular-orbitals", name: "分子轨道能级图", catalogDescription: "同核双原子分子轨道、电子填充、键级与磁性",
  configSchema: MolecularOrbitalsConfigSchema, patchSchema: MolecularOrbitalsPatchSchema,
  schemaDoc: `chem.molecular-orbitals 教学配置
molecule：同核双原子分子（无单位），H2|He2|Li2|Be2|B2|C2|N2|O2|F2|Ne2，默认 O2。
charge：总电荷（以元电荷 e 为单位），整数 [−2, 2]，默认 0。
selectedOrbital：观察的轨道类别（无单位），sigma-s|sigma-star-s|pi-p|pi-star-p|sigma-p|sigma-star-p，默认 pi-star-p。
定性 LCAO 模型。总电子数为 2Z−charge。第一周期只画 1s，第二周期的价电子数扣除 4 个 KK 核心电子。各离子沿用相应中性分子的轨道顺序。总电子数为零时标记无电子，价电子超出容量时停止填充。HOMO 为图中最高占据能级，若含单占轨道则标为 SOMO，LUMO 为能量最低的空轨道所在能级；简并 π 组只占一个成员时，空的另一成员即 LUMO，与 SOMO 同级。能级间距、瓣形及 σ2p 和 σ*2p 在原子核附近的平面节面均为示意。`,
  patchHints: "「加一个电子」→ charge 减 1，最低 −2；「变成负离子」→ charge ≥ 0 时设 −1，已是负离子则保持；「失去一个电子」→ charge 加 1，最高 +2。「看反键 π 轨道」→ selectedOrbital=pi-star-p；「看中性 O₂ 的 SOMO」→ molecule=O2、charge=0、selectedOrbital=pi-star-p。「换成氮气」→ molecule=N2，保留现有 charge（中性为 0）；明确要求中性时设 charge=0。",
};
