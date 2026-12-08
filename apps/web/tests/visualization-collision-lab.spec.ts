import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import fragment from "../../../data/visualization-components/batches/agent-b-012.catalog.json";
import { CollisionLabWidget } from "../src/components/generative-ui/interactive/collision-lab";
import {
  CollisionLabConfigSchema, CollisionLabPatchSchema, DEFAULT_COLLISION_LAB_CONFIG as defaults,
  collisionLabComponent, collisionState, collisionViewport, computeCollision, type CollisionLabConfig,
} from "../src/lib/interactive/components/collision-lab";

describe("collision lab contracts", () => {
  it("defaults all six teaching parameters and accepts continuous numbers", () => {
    expect(CollisionLabConfigSchema.parse({})).toEqual({ massA: 2, massB: 1, velocityA: 3, velocityB: 0, restitution: 1, progress: 0.25 });
    const fractions = { massA: 1.25, massB: 3.14, velocityA: 2.3, velocityB: -0.1, restitution: 0.73, progress: 0.125 };
    expect(CollisionLabConfigSchema.parse(fractions)).toEqual(fractions);
    expect(CollisionLabPatchSchema.parse(fractions)).toEqual(fractions);
  });

  it("rejects both ends of every numeric range, non-numbers, and unknown keys in both schemas", () => {
    const invalid = [
      { massA: 0.49 }, { massA: 10.01 }, { massB: 0.49 }, { massB: 10.01 },
      { velocityA: -10.01 }, { velocityA: 10.01 }, { velocityB: -10.01 }, { velocityB: 10.01 },
      { restitution: -0.01 }, { restitution: 1.01 }, { progress: -0.01 }, { progress: 1.01 },
      { massA: NaN }, { velocityB: Infinity }, { restitution: "elastic" }, { progress: null },
      { html: "markup" }, { script: "code" },
    ];
    for (const value of invalid) {
      expect(CollisionLabConfigSchema.safeParse(value).success).toBe(false);
      expect(CollisionLabPatchSchema.safeParse(value).success).toBe(false);
    }
  });

  it("applies a minimal patch without adding defaults or disturbing other fields", () => {
    const patch = CollisionLabPatchSchema.parse({ restitution: 0.5 });
    expect(patch).toEqual({ restitution: 0.5 });
    expect(CollisionLabPatchSchema.parse({})).toEqual({});
    expect(CollisionLabPatchSchema.safeParse({ restitution: 1.5 }).success).toBe(false);
    expect(CollisionLabConfigSchema.parse({ ...defaults, ...patch })).toEqual({ ...defaults, restitution: 0.5 });
  });

  it("keeps the single catalog entry in sync with the module and both schemas", () => {
    expect(fragment.components).toHaveLength(1);
    const [entry] = fragment.components;
    expect(entry.componentId).toBe(collisionLabComponent.componentId);
    expect(entry.version).toBe(1);
    expect(entry.implementation).toEqual({ status: "implemented", rendererKey: "collisionLab" });
    expect(entry.name["zh-CN"]).toBe(collisionLabComponent.name);
    expect(entry.catalogDescription["zh-CN"]).toBe(collisionLabComponent.catalogDescription);
    expect(entry.catalogDescription["zh-CN"].length).toBeLessThanOrEqual(30);
    expect(entry.configSchema.default).toEqual(CollisionLabConfigSchema.parse({}));
    expect(collisionLabComponent.schemaDoc).toContain("默认 0.25");
    for (const hint of entry.patchHints) expect(collisionLabComponent.patchHints).toContain(hint["zh-CN"]);
    const full = z.toJSONSchema(CollisionLabConfigSchema);
    const patch = z.toJSONSchema(CollisionLabPatchSchema);
    expect(full.required).toEqual(entry.configSchema.required);
    expect(full.additionalProperties).toBe(entry.configSchema.additionalProperties);
    expect(full.properties).toEqual(entry.configSchema.properties);
    expect(patch.properties).toEqual(Object.fromEntries(Object.entries(entry.configSchema.properties)
      .map(([field, property]) => [field, { type: property.type, minimum: property.minimum, maximum: property.maximum }])));
  });
});

describe("one-dimensional collisions", () => {
  it("solves the default elastic collision and reports the energy and momentum of each cart", () => {
    const r = computeCollision(defaults);
    expect(r.status).toBe("elastic");
    expect(r.vAAfter).toBeCloseTo(1, 12);
    expect(r.vBAfter).toBeCloseTo(4, 12);
    expect(r.vcm).toBeCloseTo(2, 12);
    expect(r.approachSpeed).toBeCloseTo(3, 12);
    expect(r.separationSpeed).toBeCloseTo(3, 12);
    expect(r.impulse).toBeCloseTo(4, 12);
    expect(r.before).toEqual({ pA: 6, pB: 0, pTotal: 6, keA: 9, keB: 0, keTotal: 9 });
    expect(r.after).toEqual({ pA: 2, pB: 4, pTotal: 6, keA: 1, keB: 8, keTotal: 9 });
    expect(r.kineticEnergyLost).toBeCloseTo(0, 12);
    expect(r.fractionLost).toBeCloseTo(0, 12);
  });

  it("exchanges velocities for equal masses in an elastic collision", () => {
    const r = computeCollision({ ...defaults, massA: 1 });
    expect(r.vAAfter).toBeCloseTo(0, 12);
    expect(r.vBAfter).toBeCloseTo(defaults.velocityA, 12);
  });

  it("joins both carts at the centre-of-mass velocity for e=0", () => {
    const config = { ...defaults, restitution: 0 };
    const r = computeCollision(config);
    expect(r.status).toBe("perfectly-inelastic");
    expect(r.vAAfter).toBeCloseTo(r.vcm, 12);
    expect(r.vBAfter).toBeCloseTo(r.vcm, 12);
    expect(r.separationSpeed).toBeCloseTo(0, 12);
    expect(r.kineticEnergyLost).toBeCloseTo(3, 12);
    expect(r.fractionLost).toBeCloseTo(1 / 3, 12);
    expect(r.after.keTotal).toBeGreaterThan(0);
    expect(r.after.keTotal).toBeCloseTo(0.5 * (config.massA + config.massB) * r.vcm ** 2, 12);
    expect(collisionState(config, 2).xB - collisionState(config, 2).xA).toBeCloseTo(0, 12);
  });

  it("converts all kinetic energy for e=0 when total momentum is zero", () => {
    const r = computeCollision({ ...defaults, massA: 1, velocityB: -3, restitution: 0 });
    expect(r.after.keTotal).toBeCloseTo(0, 12);
    expect(r.kineticEnergyLost).toBeCloseTo(r.before.keTotal, 12);
    expect(r.fractionLost).toBeCloseTo(1, 12);
  });

  it("reports partial kinetic energy conversion for 0<e<1", () => {
    const r = computeCollision({ ...defaults, restitution: 0.5 });
    expect(r.status).toBe("inelastic");
    expect(r.vAAfter).toBeCloseTo(1.5, 12);
    expect(r.vBAfter).toBeCloseTo(3, 12);
    expect(r.separationSpeed).toBeCloseTo(1.5, 12);
    expect(r.kineticEnergyLost).toBeCloseTo(2.25, 12);
    expect(r.fractionLost).toBeCloseTo(0.25, 12);
  });

  it("transfers nearly twice the impact speed from heavy to light and rebounds from light to heavy", () => {
    const heavy = computeCollision({ ...defaults, massA: 10, massB: 0.5, velocityA: 4 });
    expect(heavy.vBAfter).toBeCloseTo(2 * 10 / 10.5 * 4, 12);
    const light = computeCollision({ ...defaults, massA: 0.5, massB: 10, velocityA: 4 });
    expect(light.vAAfter).toBeLessThan(0);
    expect(light.vAAfter).toBeCloseTo((0.5 - 10) / 10.5 * 4, 12);
  });

  it.each([
    [5e-13, "perfectly-inelastic"], [2e-12, "inelastic"], [1 - 2e-12, "inelastic"], [1 - 5e-13, "elastic"],
  ] as const)("classifies e=%s as %s while using the actual coefficient in the solver", (restitution, status) => {
    const r = computeCollision({ ...defaults, restitution });
    expect(r.status).toBe(status);
    expect(r.separationSpeed).toBeCloseTo(3 * restitution, 14);
  });

  it.each([[-3, 2, 0], [3, 3, 1], [0, 0, 1 - 5e-13]])("leaves velocities %s and %s unchanged without a collision at e=%s", (velocityA, velocityB, restitution) => {
    const config = { ...defaults, velocityA, velocityB, restitution };
    const r = computeCollision(config);
    expect(r.status).toBe("no-collision");
    expect(r.vAAfter).toBe(velocityA);
    expect(r.vBAfter).toBe(velocityB);
    expect(r.before).toEqual(r.after);
    expect(r.kineticEnergyLost).toBe(0);
    expect(r.fractionLost).toBe(0);
    expect(r.approachSpeed).toBeNull();
    expect(r.separationSpeed).toBeNull();
    expect(r.impulse).toBeNull();
    const frame = collisionState(config, 2);
    expect(frame.phase).toBe("before");
    expect(frame.xA).toBeCloseTo(-0.5 + 2 * velocityA, 12);
    expect(frame.xB).toBeCloseTo(0.5 + 2 * velocityB, 12);
  });

  it("shows exact contact at one second and post-impulse velocities at that instant", () => {
    const before = collisionState(defaults, 0.75);
    expect(before.phase).toBe("before");
    expect(before.xA).toBeCloseTo(-0.75, 12);
    expect(before.xB).toBeCloseTo(0, 12);
    expect(before.vA).toBeCloseTo(3, 12);
    expect(before.vB).toBeCloseTo(0, 12);
    expect(collisionState(defaults, 1 - Number.EPSILON)).toMatchObject({ phase: "before", vA: 3, vB: 0 });
    const contact = collisionState(defaults, 1);
    expect(contact).toMatchObject({ status: "ok", phase: "contact", xA: 0, xB: 0, vA: 1, vB: 4 });
    const after = collisionState(defaults, 1.25);
    expect(after).toMatchObject({ phase: "after", vA: 1, vB: 4 });
    expect(after.xA).toBeCloseTo(0.25, 12);
    expect(after.xB).toBeCloseTo(1, 12);
  });

  it("returns an explicit status and a finite endpoint for out-of-domain times", () => {
    for (const [time, clamped] of [[-0.1, 0], [2.1, 2], [NaN, 0], [-Infinity, 0], [Infinity, 2]]) {
      expect(collisionState(defaults, time)).toEqual({ ...collisionState(defaults, clamped), status: "out-of-domain" });
    }
  });

  it("reports a zero loss fraction when tiny velocities give zero representable initial energy", () => {
    const r = computeCollision({ ...defaults, massA: 1, massB: 1, velocityA: 1e-200, velocityB: -1e-200, restitution: 0 });
    expect(r.status).toBe("perfectly-inelastic");
    expect(r.before.keTotal).toBe(0);
    expect(r.kineticEnergyLost).toBe(0);
    expect(r.fractionLost).toBe(0);
  });

  it("conserves momentum, accounts for energy, keeps the centre of mass uniform, and fits both carts over the full grid", () => {
    const masses = [0.5, 1, 3, 10], velocities = [-10, -3, 0, 2, 10];
    for (const massA of masses) for (const massB of masses) {
      for (const velocityA of velocities) for (const velocityB of velocities) {
        for (const restitution of [0, 0.3, 0.7, 1]) {
          const config = { ...defaults, massA, massB, velocityA, velocityB, restitution };
          const r = computeCollision(config);
          expect(r.after.pTotal).toBeCloseTo(r.before.pTotal, 9);
          if (velocityA > velocityB) {
            const reducedMass = massA * massB / (massA + massB);
            const approachSpeed = velocityA - velocityB;
            const separationSpeed = restitution * approachSpeed;
            expect(r.status).not.toBe("no-collision");
            expect(r.approachSpeed).toBeCloseTo(approachSpeed, 9);
            expect(r.separationSpeed).toBeCloseTo(separationSpeed, 9);
            expect(r.vBAfter - r.vAAfter).toBeCloseTo(separationSpeed, 9);
            expect(r.after.keTotal).toBeLessThanOrEqual(r.before.keTotal + 1e-9);
            if (restitution === 1) expect(r.after.keTotal).toBeCloseTo(r.before.keTotal, 9);
            expect(r.kineticEnergyLost).toBeCloseTo(reducedMass * (1 - restitution ** 2) * approachSpeed ** 2 / 2, 9);
            expect(r.kineticEnergyLost).toBeCloseTo(r.before.keTotal - r.after.keTotal, 9);
            expect(r.fractionLost).toBeCloseTo(r.kineticEnergyLost / r.before.keTotal, 9);
            expect(r.impulse).toBeCloseTo(reducedMass * (1 + restitution) * approachSpeed, 9);
            expect(r.impulse).toBeCloseTo(r.after.pB - r.before.pB, 9);
            expect(r.impulse).toBeCloseTo(r.before.pA - r.after.pA, 9);
            expect([r.approachSpeed, r.separationSpeed, r.impulse].every(Number.isFinite)).toBe(true);
          } else {
            expect(r).toMatchObject({
              status: "no-collision", approachSpeed: null, separationSpeed: null, impulse: null, kineticEnergyLost: 0, fractionLost: 0,
            });
            expect(r.before).toEqual(r.after);
          }
          const { xMin, xMax } = collisionViewport(config);
          const initial = collisionState(config, 0);
          expect(xMax).toBeGreaterThan(xMin);
          expect([
            r.vAAfter, r.vBAfter, r.vcm, r.kineticEnergyLost, r.fractionLost,
            ...Object.values(r.before), ...Object.values(r.after), xMin, xMax,
          ].every(Number.isFinite)).toBe(true);

          for (const time of [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) {
            const f = collisionState(config, time);
            expect([f.xA, f.xB, f.leftA, f.rightB, f.xcm, f.vA, f.vB, f.time].every(Number.isFinite)).toBe(true);
            expect(f.xB - f.xA).toBeGreaterThanOrEqual(r.status === "no-collision" ? 1 - 1e-9 : -1e-9);
            expect(f.leftA).toBeGreaterThanOrEqual(xMin - 1e-9);
            expect(f.rightB).toBeLessThanOrEqual(xMax + 1e-9);
            expect(f.xcm).toBeCloseTo(initial.xcm + r.vcm * time, 9);
            expect(f.xcm).toBeCloseTo((massA * (f.leftA + f.xA) + massB * (f.rightB + f.xB)) / (2 * (massA + massB)), 9);
          }
        }
      }
    }
  });
});

function render(config: CollisionLabConfig) {
  const html = renderToStaticMarkup(createElement(CollisionLabWidget, { config, onChange: () => {} }));
  expect(html).toMatch(/^<(section|div)\b/);
  expect(html).not.toMatch(/NaN|Infinity|undefined/);
  expect(html.match(/<svg /g)).toHaveLength(3);
}

describe("collision lab SSR", () => {
  it("renders the default config", () => render(defaults));

  it("renders every combination of the six field boundaries", () => {
    for (const massA of [0.5, 10]) for (const massB of [0.5, 10]) {
      for (const velocityA of [-10, 10]) for (const velocityB of [-10, 10]) {
        for (const restitution of [0, 1]) for (const progress of [0, 1]) {
          render({ massA, massB, velocityA, velocityB, restitution, progress });
        }
      }
    }
  });
});

describe("collision momentum readout", () => {
  it("reports the same total momentum before and after despite floating-point roundoff", () => {
    const r = computeCollision({ ...defaults, massA: 0.6, massB: 0.8, velocityA: 0.8, velocityB: -0.6, restitution: 0.5 });
    expect(r.status).not.toBe("no-collision");
    expect(r.after.pTotal).toBe(r.before.pTotal);
    expect(r.after.pA + r.after.pB).toBeCloseTo(r.before.pTotal, 12);
    const html = renderToStaticMarkup(createElement(CollisionLabWidget, { config: { ...defaults, massA: 0.6, massB: 0.8, velocityA: 0.8, velocityB: -0.6, restitution: 0.5 }, onChange: () => {} }));
    expect(html).not.toMatch(/e-1\d/);
  });
});
