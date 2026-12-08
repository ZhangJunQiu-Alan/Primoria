import { z } from "zod";
import type { ImplementedComponent } from "./types";

export const GRADIENT_PLOT_MIN = -3;
export const GRADIENT_PLOT_MAX = 3;

const fields = {
  surface: z.enum(["bowl", "narrow-valley", "two-minima"]),
  learningRate: z.number().min(0.01).max(1.2),
  momentum: z.number().min(0).max(0.95),
  startX: z.number().min(GRADIENT_PLOT_MIN).max(GRADIENT_PLOT_MAX),
  startY: z.number().min(GRADIENT_PLOT_MIN).max(GRADIENT_PLOT_MAX),
  steps: z.number().int().min(1).max(100),
};
export const GradientDescentConfigSchema = z.object({
  surface: fields.surface.default("narrow-valley"),
  learningRate: fields.learningRate.default(0.15),
  momentum: fields.momentum.default(0),
  startX: fields.startX.default(-2.5),
  startY: fields.startY.default(1.5),
  steps: fields.steps.default(30),
}).strict();
export const GradientDescentPatchSchema = z.object(fields).partial().strict();
export type GradientDescentConfig = z.infer<typeof GradientDescentConfigSchema>;
export const DEFAULT_GRADIENT_DESCENT_CONFIG = GradientDescentConfigSchema.parse({});

type Surface = GradientDescentConfig["surface"];
type Point = { x: number; y: number };
type Bounds = { xMin: number; xMax: number; yMin: number; yMax: number };
type StationaryKind = "global" | "local" | "saddle";
type StationaryPoint = Point & { kind: StationaryKind; loss: number; curvature: readonly [number, number] };
type Status = "converged" | "diverged" | "oscillating" | "growing" | "in-progress";
type StartStationary = "minimum" | "saddle" | null;

const PLOT_BOUNDS = { xMin: GRADIENT_PLOT_MIN, xMax: GRADIENT_PLOT_MAX, yMin: GRADIENT_PLOT_MIN, yMax: GRADIENT_PLOT_MAX };
const PLOT_SPAN = GRADIENT_PLOT_MAX - GRADIENT_PLOT_MIN;
const STATIONARY_TOLERANCE = 1e-12;
const CONVERGENCE_TOLERANCE = 1e-3;
const DIVERGENCE_LIMIT = 1e3;

export function gradientLoss(surface: Surface, x: number, y: number) {
  if (surface === "bowl") return x ** 2 + y ** 2;
  if (surface === "narrow-valley") return 0.5 * x ** 2 + 5 * y ** 2;
  return 0.25 * (x ** 2 - 1) ** 2 + 0.075 * x + y ** 2 + 0.1;
}

function doubleWellSlope(x: number) { return x * (x ** 2 - 1) + 0.075; }

export function lossGradient(surface: Surface, x: number, y: number): Point {
  if (surface === "bowl") return { x: 2 * x, y: 2 * y };
  if (surface === "narrow-valley") return { x, y: 10 * y };
  return { x: doubleWellSlope(x), y: 2 * y };
}

export function lossCurvature(surface: Surface, x: number): readonly [number, number] {
  if (surface === "bowl") return [2, 2];
  if (surface === "narrow-valley") return [1, 10];
  return [3 * x ** 2 - 1, 2];
}

function bisectStationaryX(left: number, right: number) {
  const leftSign = Math.sign(doubleWellSlope(left));
  for (let i = 0; i < 60; i++) {
    const middle = (left + right) / 2;
    const slope = doubleWellSlope(middle);
    if (slope === 0 || middle === left || middle === right) return middle;
    if (Math.sign(slope) === leftSign) left = middle;
    else right = middle;
  }
  return (left + right) / 2;
}

function stationaryPoint(surface: Surface, x: number, kind: StationaryKind): StationaryPoint {
  return { x, y: 0, kind, loss: gradientLoss(surface, x, 0), curvature: lossCurvature(surface, x) };
}

export function lossStationaryPoints(surface: Surface): StationaryPoint[] {
  if (surface !== "two-minima") return [stationaryPoint(surface, 0, "global")];

  const turn = 1 / Math.sqrt(3);
  const roots = [bisectStationaryX(GRADIENT_PLOT_MIN, -turn), bisectStationaryX(-turn, turn), bisectStationaryX(turn, GRADIENT_PLOT_MAX)];
  const points = roots.map((x) => stationaryPoint(surface, x, "local"));
  const minimumLoss = Math.min(...points.map((point) => point.loss));
  return points.map((point) => ({
    ...point,
    kind: point.curvature.some((value) => value < 0) ? "saddle" : point.loss === minimumLoss ? "global" : "local",
  }));
}

export function isInGradientPlot(point: Point) {
  return Math.abs(point.x) <= GRADIENT_PLOT_MAX && Math.abs(point.y) <= GRADIENT_PLOT_MAX;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function snapGradientStart(value: number) {
  return Math.round(clamp(value, GRADIENT_PLOT_MIN, GRADIENT_PLOT_MAX) * 100) / 100;
}

export function classifyOscillation(path: readonly Point[], losses: readonly number[], minimumLoss: number): "sustained" | "growing" | null {
  const window = 10;
  let reversals = 0;
  for (let i = Math.max(2, path.length - window); i < path.length; i++) {
    const a = path[i - 2], b = path[i - 1], c = path[i];
    const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
    if (dot < 0) reversals++;
  }
  if (reversals < 3) return null;

  const updates = losses.slice(1);
  const split = updates.length >= 2 * window ? updates.length - window : Math.floor(updates.length / 2);
  const earlier = updates.slice(Math.max(0, split - window), split);
  const recent = updates.slice(split);
  const previousPeak = Math.max(...earlier) - minimumLoss;
  const recentPeak = Math.max(...recent) - minimumLoss;
  if (recentPeak > 1.01 * previousPeak) return "growing";
  return recentPeak >= 0.99 * previousPeak ? "sustained" : null;
}

export function computeGradientDescent(config: GradientDescentConfig) {
  const { surface, learningRate, momentum, steps, startX, startY } = config;
  let point = { x: startX, y: startY };
  let gradient = lossGradient(surface, point.x, point.y);
  let velocity = { x: 0, y: 0 };
  const path = [point];
  const losses = [gradientLoss(surface, point.x, point.y)];
  let iterations = 0;
  let status: Status = "in-progress";
  let leftPlot = false;

  const initialNorm = Math.hypot(gradient.x, gradient.y);
  const stationary = surface === "two-minima" ? initialNorm <= STATIONARY_TOLERANCE : initialNorm === 0;
  const startStationary: StartStationary = !stationary ? null : lossCurvature(surface, point.x).some((value) => value < 0) ? "saddle" : "minimum";
  if (startStationary) status = "converged";
  while (status === "in-progress" && iterations < steps) {
    iterations += 1;
    velocity = {
      x: momentum * velocity.x - learningRate * gradient.x,
      y: momentum * velocity.y - learningRate * gradient.y,
    };
    const next = { x: point.x + velocity.x, y: point.y + velocity.y };
    const loss = gradientLoss(surface, next.x, next.y);
    leftPlot ||= !isInGradientPlot(next);
    if (Math.abs(next.x) > DIVERGENCE_LIMIT || Math.abs(next.y) > DIVERGENCE_LIMIT || !Number.isFinite(loss)) {
      status = "diverged";
      break;
    }
    point = next;
    path.push(point);
    losses.push(loss);
    gradient = lossGradient(surface, point.x, point.y);
    const residualMomentum = momentum * Math.hypot(velocity.x, velocity.y);
    if (Math.hypot(gradient.x, gradient.y) < CONVERGENCE_TOLERANCE && residualMomentum < learningRate * CONVERGENCE_TOLERANCE) status = "converged";
  }

  const finalLoss = losses[losses.length - 1];
  const stationaryPoints = lossStationaryPoints(surface);
  const minimumLoss = Math.min(...stationaryPoints.map((candidate) => candidate.loss));
  const oscillation = status === "in-progress" ? classifyOscillation(path, losses, minimumLoss) : null;
  if (oscillation) status = oscillation === "growing" ? "growing" : "oscillating";
  const minima = stationaryPoints.filter(
    (candidate): candidate is StationaryPoint & { kind: "global" | "local" } => candidate.kind !== "saddle",
  );
  const distance = (candidate: Point) => Math.hypot(point.x - candidate.x, point.y - candidate.y);
  const nearest = minima.reduce((a, b) => distance(b) < distance(a) ? b : a);
  const reachedMinimum = surface === "two-minima" && status === "converged"
    && lossCurvature(surface, point.x).every((value) => value > 0) ? nearest.kind : null;

  return {
    path, losses, finalPoint: point, finalLoss, iterations, status, startStationary, leftPlot, reachedMinimum,
    distanceToMinimum: distance(nearest), stabilityThreshold: 2 * (1 + momentum) / Math.max(...nearest.curvature),
  };
}

export function gradientLossRange(surface: Surface) {
  const stationary = lossStationaryPoints(surface);
  return {
    min: Math.min(...stationary.map((point) => point.loss)),
    max: Math.max(...[GRADIENT_PLOT_MIN, GRADIENT_PLOT_MAX, ...stationary.map((point) => point.x)]
      .map((x) => gradientLoss(surface, x, GRADIENT_PLOT_MAX))),
  };
}

type LossCell = Bounds & { level: number };

function logShiftedLoss(loss: number, minimumLoss: number) {
  return Math.log1p(Math.max(0, loss - minimumLoss));
}

export function lossGrid(surface: Surface, nx: number, ny: number): { status: "ok" | "invalid-grid"; cells: LossCell[] } {
  if (![nx, ny].every((n) => Number.isInteger(n) && n >= 1 && n <= 256)) return { status: "invalid-grid", cells: [] };
  const { min, max } = gradientLossRange(surface);
  const logRange = logShiftedLoss(max, min);
  const dx = PLOT_SPAN / nx, dy = PLOT_SPAN / ny;
  const cells = Array.from({ length: nx * ny }, (_, index) => {
    const column = index % nx, row = Math.floor(index / nx);
    const xMin = GRADIENT_PLOT_MIN + PLOT_SPAN * column / nx, yMin = GRADIENT_PLOT_MIN + PLOT_SPAN * row / ny;
    const loss = gradientLoss(surface, xMin + dx / 2, yMin + dy / 2);
    return {
      xMin, yMin, xMax: GRADIENT_PLOT_MIN + PLOT_SPAN * (column + 1) / nx, yMax: GRADIENT_PLOT_MIN + PLOT_SPAN * (row + 1) / ny,
      level: clamp(logShiftedLoss(loss, min) / logRange, 0, 1),
    };
  });
  return { status: "ok", cells };
}

export function gradientContourLevels(surface: Surface) {
  const { min, max } = gradientLossRange(surface);
  return Array.from({ length: 7 }, (_, i) => min + Math.expm1(Math.log1p(max - min) * (i + 1) / 8));
}

type Contour = { level: number; status: "ok"; polylines: Point[][] } | { level: null; status: "out-of-range"; polylines: [] };

export function contourLines(surface: Surface, levels: readonly number[]) {
  const count = 96, stride = count + 1;
  const { min, max } = gradientLossRange(surface);
  const vertices = Array.from({ length: stride ** 2 }, (_, index) => {
    const x = GRADIENT_PLOT_MIN + PLOT_SPAN * (index % stride) / count;
    const y = GRADIENT_PLOT_MIN + PLOT_SPAN * Math.floor(index / stride) / count;
    return { x, y, loss: gradientLoss(surface, x, y) };
  });

  return levels.map((level): Contour => {
    if (!Number.isFinite(level) || level < min || level > max) return { level: null, status: "out-of-range", polylines: [] };
    const crossings = new Map<number, Point>();
    const neighbors = new Map<number, number[]>();
    const connect = (a: number, b: number) => {
      const from = neighbors.get(a) ?? [], to = neighbors.get(b) ?? [];
      from.push(b);
      to.push(a);
      neighbors.set(a, from);
      neighbors.set(b, to);
    };

    for (let row = 0; row < count; row++) for (let column = 0; column < count; column++) {
      const base = row * stride + column;
      const cornerIds = [base, base + 1, base + stride + 1, base + stride];
      const offsets = cornerIds.map((id) => vertices[id].loss - level);
      const edges: number[] = [];
      for (let edge = 0; edge < 4; edge++) {
        const end = (edge + 1) % 4;
        if ((offsets[edge] >= 0) === (offsets[end] >= 0)) continue;
        const id = 2 * Math.min(cornerIds[edge], cornerIds[end]) + (edge % 2);
        edges.push(id);
        if (crossings.has(id)) continue;
        const a = vertices[cornerIds[edge]], b = vertices[cornerIds[end]];
        const t = offsets[edge] / (offsets[edge] - offsets[end]);
        crossings.set(id, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
      if (edges.length === 2) connect(edges[0], edges[1]);
      if (edges.length === 4) {
        if (offsets[0] * offsets[2] >= offsets[1] * offsets[3]) {
          connect(edges[0], edges[1]);
          connect(edges[2], edges[3]);
        } else {
          connect(edges[0], edges[3]);
          connect(edges[1], edges[2]);
        }
      }
    }

    const polylines: Point[][] = [];
    const visited = new Set<number>();
    const trace = (start: number) => {
      const line: Point[] = [];
      let id: number | undefined = start;
      let previous: number | undefined;
      while (id !== undefined) {
        const point = crossings.get(id)!;
        const last = line[line.length - 1];
        if (!last || point.x !== last.x || point.y !== last.y) line.push(point);
        if (visited.has(id)) break;
        visited.add(id);
        const next: number | undefined = neighbors.get(id)?.find((neighbor) => neighbor !== previous);
        previous = id;
        id = next;
      }
      if (line.length > 1) polylines.push(line);
    };
    for (const [id, adjacent] of neighbors) if (adjacent.length === 1 && !visited.has(id)) trace(id);
    for (const id of neighbors.keys()) if (!visited.has(id)) trace(id);
    return { level, status: "ok", polylines };
  });
}

function clipSegment(a: Point, b: Point, bounds: Bounds): [Point, Point] | null {
  let first = 0, last = 1;
  for (const axis of ["x", "y"] as const) {
    const min = bounds[`${axis}Min`], max = bounds[`${axis}Max`], delta = b[axis] - a[axis];
    if (delta === 0) {
      if (a[axis] < min || a[axis] > max) return null;
      continue;
    }
    const enter = (min - a[axis]) / delta, exit = (max - a[axis]) / delta;
    first = Math.max(first, Math.min(enter, exit));
    last = Math.min(last, Math.max(enter, exit));
    if (first > last) return null;
  }
  const at = (t: number) => ({
    x: clamp(a.x + (b.x - a.x) * t, bounds.xMin, bounds.xMax),
    y: clamp(a.y + (b.y - a.y) * t, bounds.yMin, bounds.yMax),
  });
  return [first === 0 ? a : at(first), last === 1 ? b : at(last)];
}

export function clipGradientTrace(points: readonly Point[], bounds: Bounds = PLOT_BOUNDS) {
  const lines: Point[][] = [];
  let current: Point[] | null = null;
  for (let i = 1; i < points.length; i++) {
    const segment = clipSegment(points[i - 1], points[i], bounds);
    if (!segment) {
      current = null;
      continue;
    }
    const [start, end] = segment;
    const last = current?.[current.length - 1];
    if (current && last?.x === start.x && last.y === start.y) current.push(end);
    else {
      current = [start, end];
      lines.push(current);
    }
  }
  return lines;
}

export function gradientLossPlot(surface: Surface, losses: readonly number[], scale: "linear" | "log" = "linear") {
  const { min } = gradientLossRange(surface);
  if (scale === "log") {
    const values = losses.map((loss) => logShiftedLoss(loss, min));
    const span = Math.max(0.1, ...values);
    return { values, yMin: -0.08 * span, yMax: 1.08 * span, clamped: false };
  }
  const initial = losses[0] ?? min;
  const cap = min + 2 * Math.max(1, initial - min);
  const peak = Math.max(initial, ...losses);
  const span = Math.max(0.1, Math.min(peak, cap) - min);
  return { values: losses, yMin: min - 0.08 * span, yMax: Math.min(cap, min + 1.08 * span), clamped: peak > cap };
}

export const gradientDescentComponent: ImplementedComponent = {
  implemented: true, componentId: "cs.gradient-descent", name: "梯度下降实验室", catalogDescription: "二维损失曲面上的梯度下降、学习率与动量",
  configSchema: GradientDescentConfigSchema, patchSchema: GradientDescentPatchSchema,
  schemaDoc: `cs.gradient-descent config
- surface 损失曲面（无单位），bowl（圆碗）| narrow-valley（狭长谷）| two-minima（双极小值），默认 narrow-valley。
- learningRate 学习率 η（无单位），[0.01, 1.2]，默认 0.15。
- momentum 重球动量系数 β（无单位），[0, 0.95]，默认 0。
- startX 起点参数 θ₁（无单位），[−3, 3]，默认 −2.5。
- startY 起点参数 θ₂（无单位），[−3, 3]，默认 1.5。
- steps 最大迭代次数（步），整数 [1, 100]，默认 30。
采用二维解析损失、确定性全批量梯度、固定学习率和零初始速度的重球更新。双极小值曲面为 0.25(x² − 1)² + 0.075x + y² + 0.1，最小损失为正。稳定上界为 2(1 + β)/L，双极小值曲面使用最近或已到达极小点的最大 Hessian 特征值作为 L，只适用于该点附近。曲面俯视图只显示两参数在 [−3, 3] 内的区域。`,
  patchHints: "「学习率大一点」learningRate ×2，上限 1.2；「学习率小一点」learningRate ÷2，下限 0.01。「加动量」momentum=0.9；「关闭动量」momentum=0。「从另一边出发」startX 取相反数，仍在 [−3, 3]。「换损失曲面」只改 surface，保留 η 和 β。稳定上界随 β 变化；双极小值曲面的上界仅适用于极小点附近。",
};
