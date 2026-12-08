import { z } from "zod";
import type { ImplementedComponent } from "./types";

const fields = {
  massA: z.number().min(0.5).max(10),
  massB: z.number().min(0.5).max(10),
  velocityA: z.number().min(-10).max(10),
  velocityB: z.number().min(-10).max(10),
  restitution: z.number().min(0).max(1),
  progress: z.number().min(0).max(1),
};

export const CollisionLabConfigSchema = z.object({
  massA: fields.massA.default(2),
  massB: fields.massB.default(1),
  velocityA: fields.velocityA.default(3),
  velocityB: fields.velocityB.default(0),
  restitution: fields.restitution.default(1),
  progress: fields.progress.default(0.25),
}).strict();
export const CollisionLabPatchSchema = z.object(fields).partial().strict();
export type CollisionLabConfig = z.infer<typeof CollisionLabConfigSchema>;
export const DEFAULT_COLLISION_LAB_CONFIG = CollisionLabConfigSchema.parse({});
export const COLLISION_TIMELINE_SECONDS = 2;
const contactTime = COLLISION_TIMELINE_SECONDS / 2;
const restitutionTolerance = 1e-12;

function solveCollision({ massA, massB, velocityA, velocityB, restitution }: CollisionLabConfig) {
  const totalMass = massA + massB;
  const momentum = massA * velocityA + massB * velocityB;
  const vcm = momentum / totalMass;
  if (velocityA <= velocityB) {
    return { status: "no-collision" as const, vcm, vAAfter: velocityA, vBAfter: velocityB, approachSpeed: null, separationSpeed: null };
  }

  const approachSpeed = velocityA - velocityB;
  const separationSpeed = restitution * approachSpeed;
  const status: "elastic" | "perfectly-inelastic" | "inelastic" = restitution >= 1 - restitutionTolerance ? "elastic"
    : restitution <= restitutionTolerance ? "perfectly-inelastic" : "inelastic";
  return {
    status, vcm, approachSpeed, separationSpeed,
    vAAfter: (momentum - massB * separationSpeed) / totalMass,
    vBAfter: (momentum + massA * separationSpeed) / totalMass,
  };
}

function energyAndMomentum(massA: number, massB: number, vA: number, vB: number) {
  const pA = massA * vA, pB = massB * vB;
  const keA = pA * vA / 2, keB = pB * vB / 2;
  return { pA, pB, pTotal: pA + pB, keA, keB, keTotal: keA + keB };
}

export function computeCollision(config: CollisionLabConfig) {
  const { massA, massB, velocityA, velocityB, restitution } = config;
  const result = solveCollision(config);
  const before = energyAndMomentum(massA, massB, velocityA, velocityB);
  if (result.status === "no-collision") {
    return { ...result, before, after: before, kineticEnergyLost: 0, fractionLost: 0, impulse: null };
  }

  const after = { ...energyAndMomentum(massA, massB, result.vAAfter, result.vBAfter), pTotal: before.pTotal };
  const reducedMass = massA * massB / (massA + massB);
  const impulse = reducedMass * (1 + restitution) * result.approachSpeed;
  const kineticEnergyLost = 0.5 * (1 - restitution) * impulse * result.approachSpeed;
  const fractionLost = before.keTotal === 0 ? 0 : Math.min(1, kineticEnergyLost / before.keTotal);
  return { ...result, before, after, kineticEnergyLost, fractionLost, impulse };
}

export function collisionState(config: CollisionLabConfig, t: number) {
  const time = Number.isNaN(t) ? 0 : Math.min(COLLISION_TIMELINE_SECONDS, Math.max(0, t));
  const status: "ok" | "out-of-domain" = time === t ? "ok" : "out-of-domain";
  const result = solveCollision(config);
  const collides = result.status !== "no-collision";
  const phase: "before" | "contact" | "after" = !collides || time < contactTime ? "before" : time === contactTime ? "contact" : "after";
  // The contact phase already uses the post-impulse velocities.
  const vA = phase === "before" ? config.velocityA : result.vAAfter;
  const vB = phase === "before" ? config.velocityB : result.vBAfter;
  const elapsed = collides ? time - contactTime : time;
  const originA = collides ? 0 : -0.5;
  const originB = collides ? 0 : 0.5;
  const widthA = 1.6 * Math.cbrt(config.massA);
  const widthB = 1.6 * Math.cbrt(config.massB);
  const xA = originA + vA * elapsed;
  const xB = originB + vB * elapsed;
  const xcm = (config.massA * (xA - widthA / 2) + config.massB * (xB + widthB / 2)) / (config.massA + config.massB);
  return { status, phase, time, xA, xB, vA, vB, leftA: xA - widthA, rightB: xB + widthB, xcm };
}

export function collisionViewport(config: CollisionLabConfig) {
  const frames = [0, contactTime, COLLISION_TIMELINE_SECONDS].map((time) => collisionState(config, time));
  return { xMin: Math.min(...frames.map((frame) => frame.leftA)), xMax: Math.max(...frames.map((frame) => frame.rightB)) };
}

export const collisionLabComponent: ImplementedComponent = {
  implemented: true, componentId: "physics.collision-lab", name: "一维碰撞实验室",
  catalogDescription: "两车一维碰撞：动量守恒、动能损失与恢复系数",
  configSchema: CollisionLabConfigSchema, patchSchema: CollisionLabPatchSchema,
  schemaDoc: `massA：A 车质量，kg，[0.5, 10]，默认 2。
massB：B 车质量，kg，[0.5, 10]，默认 1。
velocityA：A 车初速度，m/s，向右为正，[−10, 10]，默认 3。
velocityB：B 车初速度，m/s，向右为正，[−10, 10]，默认 0。
restitution：恢复系数 e，无量纲，[0, 1]，默认 1。分类的端点容差为 10⁻¹²，公式使用实际 e。
progress：2 秒时间轴的进度，无量纲，[0, 1]，默认 0.25。进度达到 0.5 时显示碰后速度。
模型假设：A 车起初在 B 车左侧。无外力冲量、无摩擦的水平轨道上一维运动。仅当 velocityA > velocityB 时在第 1 秒瞬时碰撞。无碰撞时两车速度不变，接近速率、分离速率和碰撞冲量均不适用。`,
  patchHints: "「粘在一起／完全非弹性」设 restitution=0，「部分非弹性」用 0.5，「弹性」设为 1；比较碰撞类型时保留两车质量和初速度。「B 静止」设 velocityB=0；「迎面相撞」取 velocityA>0、velocityB<0。「再快一点」使 A 车速率增加 1 m/s 并保持方向（velocityA=0 时取 +1），|velocityA| 上限 10；「A 再重一点」使 massA 增加 0.5 kg，上限 10。「看碰撞前」设 progress=0.25；「看接触瞬间」设 progress=0.5，此时显示碰后速度。",
};
