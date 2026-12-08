import { z } from "zod";
import type { ImplementedComponent } from "./types";

const MIN_SEMI_MAJOR_AXIS = 0.3;
const MAX_SEMI_MAJOR_AXIS = 40;
const fields = {
  semiMajorAxis: z.number().min(MIN_SEMI_MAJOR_AXIS).max(MAX_SEMI_MAJOR_AXIS),
  eccentricity: z.number().min(0).max(0.9),
  centralMass: z.number().min(0.1).max(10),
  progress: z.number().min(0).max(1),
  sweepInterval: z.number().min(0.02).max(0.25),
  focus: z.enum(["shape", "areas", "period"]),
};
export const KeplerOrbitConfigSchema = z.object({
  semiMajorAxis: fields.semiMajorAxis.default(1),
  eccentricity: fields.eccentricity.default(0.5),
  centralMass: fields.centralMass.default(1),
  progress: fields.progress.default(0.1),
  sweepInterval: fields.sweepInterval.default(0.1),
  focus: fields.focus.default("areas"),
}).strict();
export const KeplerOrbitPatchSchema = z.object(fields).partial().strict();
export type KeplerOrbitConfig = z.infer<typeof KeplerOrbitConfigSchema>;
export const DEFAULT_KEPLER_ORBIT_CONFIG = KeplerOrbitConfigSchema.parse({});

const TAU = 2 * Math.PI;
const AU_PER_YEAR_TO_KM_PER_SECOND = 4.740470463;
const ELLIPSE_STEPS = 256;
type OrbitFailure = "out-of-domain" | "non-convergent";

export function solveKeplerEquation(eccentricity: number, mean: number):
  | { status: "ok"; E: number; iterations: number; converged: true }
  | { status: OrbitFailure; E: null; iterations: number; converged: false } {
  if (!fields.eccentricity.safeParse(eccentricity).success || !Number.isFinite(mean) || mean < -TAU || mean > 2 * TAU) {
    return { status: "out-of-domain", E: null, iterations: 0, converged: false };
  }
  let E = eccentricity < 0.8 ? mean : mean < 0 ? -Math.PI : mean > TAU ? 3 * Math.PI : Math.PI;
  for (let iterations = 1; iterations <= 50; iterations++) {
    const delta = (E - eccentricity * Math.sin(E) - mean) / (1 - eccentricity * Math.cos(E));
    E -= delta;
    if (Math.abs(delta) < 1e-13) return { status: "ok", E, iterations, converged: true };
  }
  return { status: "non-convergent", E: null, iterations: 50, converged: false };
}

type OrbitPoint = { x: number; y: number };

function ellipsePoint(a: number, b: number, e: number, cosE: number, sinE: number): OrbitPoint {
  return { x: a * (cosE - e), y: b * sinE };
}

export function computeKeplerOrbitPolyline(a: number, e: number) {
  if (!fields.semiMajorAxis.safeParse(a).success || !fields.eccentricity.safeParse(e).success) {
    return { status: "out-of-domain" } as const;
  }
  const b = a * Math.sqrt(1 - e * e);
  const points = Array.from({ length: ELLIPSE_STEPS }, (_, index) => {
    const E = TAU * index / ELLIPSE_STEPS;
    return ellipsePoint(a, b, e, Math.cos(E), Math.sin(E));
  });
  points.push(points[0]);
  return { status: "ok", points } as const;
}

function orbitalPeriod(a: number, mass: number) {
  return Math.sqrt(a ** 3 / mass);
}

export function computeKeplerOrbit(config: KeplerOrbitConfig) {
  const parsed = KeplerOrbitConfigSchema.safeParse(config);
  if (!parsed.success) return { status: "out-of-domain" } as const;
  const { semiMajorAxis: a, eccentricity: e, centralMass: mass, progress, sweepInterval } = parsed.data;
  const phase = progress === 1 ? 0 : progress;
  const solution = solveKeplerEquation(e, TAU * phase);
  if (!solution.converged) return { status: solution.status } as const;

  const cosE = phase === 0 ? 1 : phase === 0.5 ? -1 : Math.cos(solution.E);
  const sinE = phase === 0 || phase === 0.5 ? 0 : Math.sin(solution.E);
  const minorAxisRatio = Math.sqrt(1 - e * e);
  const b = a * minorAxisRatio, c = a * e;
  const period = orbitalPeriod(a, mass), gm = TAU ** 2 * mass;
  const radiusFactor = 1 - e * cosE;
  const r = a * radiusFactor;
  const position = ellipsePoint(a, b, e, cosE, sinE);
  const trueAnomaly = Math.atan2(minorAxisRatio * sinE, cosE - e);
  const speed = Math.sqrt(gm * (2 / r - 1 / a));
  const anomalyRate = TAU / period / radiusFactor;
  const velocity = { vx: -a * anomalyRate * sinE, vy: b * anomalyRate * cosE };
  const direction = { x: velocity.vx / speed, y: velocity.vy / speed };
  const otherFocusDistance = a * (1 + e * cosE);
  const specificAngularMomentum = TAU * a * b / period;

  return {
    status: "ok", circular: e === 0, a, b, c, mass, gm, period, r, position, trueAnomaly, speed, velocity, direction,
    speedKmPerSecond: speed * AU_PER_YEAR_TO_KM_PER_SECOND,
    speedRelativeToCircular: speed / Math.sqrt(gm / a),
    otherFocusDistance, focusDistanceSum: r + otherFocusDistance,
    sweepTime: sweepInterval * period,
    perihelion: a * (1 - e), aphelion: a * (1 + e), apsidalSpeedRatio: (1 + e) / (1 - e),
    arealVelocity: specificAngularMomentum / 2, specificAngularMomentum,
    periodRatio: period ** 2 / a ** 3,
  } as const;
}

export function computeKeplerSector(a: number, e: number, startProgress: number, endProgress: number) {
  const duration = endProgress - startProgress;
  if (!fields.semiMajorAxis.safeParse(a).success || !Number.isFinite(duration) ||
      startProgress < -1 || startProgress > 1 || endProgress < startProgress || endProgress > startProgress + 1) {
    return { status: "out-of-domain" } as const;
  }
  const start = solveKeplerEquation(e, TAU * startProgress);
  if (!start.converged) return { status: start.status } as const;
  const end = solveKeplerEquation(e, TAU * endProgress);
  if (!end.converged) return { status: end.status } as const;

  const b = a * Math.sqrt(1 - e * e);
  const step = (end.E - start.E) / ELLIPSE_STEPS;
  let weightedLength = 0;
  const polygon: OrbitPoint[] = [{ x: 0, y: 0 }];
  for (let index = 0; index <= ELLIPSE_STEPS; index++) {
    const E = start.E + index * step;
    const cosE = Math.cos(E), sinE = Math.sin(E);
    polygon.push(ellipsePoint(a, b, e, cosE, sinE));
    const weight = index === 0 || index === ELLIPSE_STEPS ? 1 : index % 2 === 0 ? 2 : 4;
    weightedLength += weight * Math.hypot(a * sinE, b * cosE);
  }
  return {
    status: "ok", polygon, startE: start.E, endE: end.E,
    area: Math.PI * a * b * duration,
    arcLength: e === 0 ? TAU * a * duration : weightedLength * step / 3,
  } as const;
}

export function compareKeplerSectors(a: number, e: number, sweepInterval: number) {
  if (!fields.sweepInterval.safeParse(sweepInterval).success) return { status: "out-of-domain" } as const;
  const half = sweepInterval / 2;
  const perihelion = computeKeplerSector(a, e, -half, half);
  if (perihelion.status !== "ok") return { status: perihelion.status } as const;
  const aphelion = computeKeplerSector(a, e, 0.5 - half, 0.5 + half);
  if (aphelion.status !== "ok") return { status: aphelion.status } as const;
  return {
    status: "ok", perihelion,
    aphelion: { ...aphelion, area: perihelion.area, arcLength: e === 0 ? perihelion.arcLength : aphelion.arcLength },
  } as const;
}

export const KEPLER_REFERENCE_PLANETS = [
  { id: "mercury", a: 0.387, period: 0.241 },
  { id: "venus", a: 0.723, period: 0.615 },
  { id: "earth", a: 1.000, period: 1.000 },
  { id: "mars", a: 1.524, period: 1.881 },
  { id: "jupiter", a: 5.203, period: 11.862 },
  { id: "saturn", a: 9.537, period: 29.457 },
  { id: "uranus", a: 19.19, period: 84.01 },
  { id: "neptune", a: 30.07, period: 164.8 },
] as const;

function logPoint(a: number, period: number) {
  return { x: Math.log10(a), y: Math.log10(period) };
}

type ComputedOrbit = Extract<ReturnType<typeof computeKeplerOrbit>, { status: "ok" }>;

export function computeKeplerPeriodPlot(orbit: ComputedOrbit) {
  const axes = [MIN_SEMI_MAJOR_AXIS, MAX_SEMI_MAJOR_AXIS];
  return {
    current: logPoint(orbit.a, orbit.period),
    planets: KEPLER_REFERENCE_PLANETS.map((planet) => ({ ...planet, ...logPoint(planet.a, planet.period) })),
    solarLine: axes.map((a) => logPoint(a, orbitalPeriod(a, 1))),
    modelLine: axes.map((a) => logPoint(a, orbitalPeriod(a, orbit.mass))),
  };
}

export const keplerOrbitComponent: ImplementedComponent = {
  implemented: true, componentId: "astronomy.kepler-orbit", name: "开普勒轨道实验室", catalogDescription: "单个天体的二维椭圆轨道、面积定律与周期定律",
  configSchema: KeplerOrbitConfigSchema, patchSchema: KeplerOrbitPatchSchema,
  schemaDoc: `astronomy.kepler-orbit 的 config 字段
- semiMajorAxis：轨道半长轴，单位 AU，范围 [0.3, 40]，默认 1。
- eccentricity：轨道偏心率，无量纲，范围 [0, 0.9]，默认 0.5。
- centralMass：中心恒星质量，单位为太阳质量，范围 [0.1, 10]，默认 1。
- progress：从近日点起算的时间除以周期，无量纲，范围 [0, 1]，默认 0.1。1 回到 0 的位置，圆轨道从任取的参考点起算。
- sweepInterval：面积比较的等时区间长度除以周期，无量纲，范围 [0.02, 0.25]，默认 0.1。
- focus：观察重点，无单位，shape（形状）| areas（面积）| period（周期），默认 areas。
模型假设：采用无摄动的牛顿二体椭圆轨道，忽略行星质量。时间单位为儒略年（365.25 天）。等面积定律来自比角动量守恒。偏心率为 0 时两个焦点重合，r 处处等于 a；默认 0.5 用于放大演示，地球约为 0.017。`,
  patchHints: `「更扁一点」eccentricity 加 0.1，最多 0.9；「更圆一点」减 0.1，最少 0。
「像火星／木星」分别设 semiMajorAxis 为 1.524／5.203 AU；只改变半长轴时保留 eccentricity 和 centralMass。
「正圆」设 eccentricity=0；「和地球一样圆」只将 eccentricity 设为约 0.017。
「中心天体质量加倍」centralMass 乘 2，最多 10。`,
};
