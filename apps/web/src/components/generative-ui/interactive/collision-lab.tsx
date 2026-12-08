"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import { COLLISION_TIMELINE_SECONDS, collisionState, collisionViewport, computeCollision, type CollisionLabConfig } from "@/lib/interactive/components/collision-lab";
import { WIDGET_COLORS as C } from "./palette";
import { SegmentedControl, SliderRow } from "./primitives/controls";
import { SceneFrame, useSceneLocale } from "./primitives/scene-frame";
import { ScenePlaybackControls, useScenePlayback } from "./primitives/scene-playback";

function format(value: number) {
  return value !== 0 && Math.abs(value) < 0.005 ? value.toExponential(1) : Number(value.toFixed(2));
}

function CollisionTrack({ config, frame, velocityScale }: {
  config: CollisionLabConfig;
  frame: ReturnType<typeof collisionState>;
  velocityScale: number;
}) {
  const t = useSceneLocale();
  const { xMin, xMax } = collisionViewport(config);
  const x = (point: number) => 76 + 528 * (point - xMin) / (xMax - xMin);
  const carts = [
    { name: t("A 车", "A"), left: x(frame.leftA), right: x(frame.xA), mass: config.massA, velocity: frame.vA, y: 27, color: C.series2 },
    { name: t("B 车", "B"), left: x(frame.xB), right: x(frame.rightB), mass: config.massB, velocity: frame.vB, y: 75, color: C.series1 },
  ];
  const cm = x(frame.xcm);
  return <svg viewBox="0 0 680 214" role="img" aria-label={t("两车、速度方向和质心", "Two carts, velocity directions, and centre of mass")} style={{ display: "block", width: "100%" }}>
    <line x1={24} x2={656} y1={163} y2={163} stroke={C.muted} strokeWidth={2} />
    {carts.map(({ name, left, right, mass, velocity, y, color }) => {
      const center = (left + right) / 2;
      const width = right - left;
      const dx = Math.max(-54, Math.min(54, velocity * velocityScale));
      const end = center + dx;
      const head = -Math.sign(dx) * Math.min(7, Math.abs(dx) / 2);
      const tipHeight = Math.min(4, Math.abs(head));
      return <g key={name}>
        <line x1={center} x2={center} y1={y + 21} y2={122} stroke={color} strokeOpacity={0.5} strokeDasharray="2 4" />
        <rect x={left} y={123} width={width} height={29} rx={Math.min(5, width / 4)} fill={color} />
        {[0.24, 0.76].map((offset) => <circle key={offset} cx={left + width * offset} cy={156} r={Math.min(6, width * 0.18)} fill={color} />)}
        <text x={center} y={y} textAnchor="middle" fill={color} fontSize={18} fontWeight={650}>{name} · {format(mass)} kg</text>
        <circle cx={center} cy={y + 15} r={2.5} fill={color} />
        {dx !== 0 ? <path d={`M${center},${y + 15}H${end}m${head},${-tipHeight}L${end},${y + 15}l${head},${tipHeight}`} fill="none" stroke={color} strokeWidth={2} /> : null}
      </g>;
    })}
    <line x1={cm} x2={cm} y1={163} y2={182} stroke={C.accent} strokeWidth={2} strokeDasharray="4 3" />
    <text x={cm} y={203} textAnchor="middle" fill={C.accent} fontSize={16} fontWeight={650}>{t("质心", "Centre of mass")}</text>
  </svg>;
}

function ComparisonBars({ label, kind, before, after, converted = 0 }: {
  label: string;
  kind: "momentum" | "energy";
  before: [number, number, number];
  after: [number, number, number];
  converted?: number;
}) {
  const t = useSceneLocale();
  const labels = [t("A 车", "A"), t("B 车", "B"), t("总量", "Total")];
  const zero = kind === "energy" ? 60 : 147;
  const magnitude = Math.max(...before.map(Math.abs), ...after.map(Math.abs), after[2] + converted) || 1;
  const barWidth = (value: number) => (234 - zero) * (value / magnitude);
  const rowTop = (index: number) => 10 + 48 * index;
  const afterOffset = 20;
  const bars = (values: number[], offset: number, color: string) => values.map((value, i) => {
    const extent = barWidth(value);
    const y = rowTop(i) + offset;
    return <g key={i}>
      <rect x={zero + Math.min(0, extent)} y={y} width={Math.abs(extent)} height={9} rx={2} fill={color} />
      <text x={350} y={y + 9.5} fill={color} fontSize={13} textAnchor="end">{format(value)}</text>
    </g>;
  });
  const details = labels.map((name, i) => `${name} ${format(before[i])} → ${format(after[i])}`).join(" · ");
  const conversion = converted > 0 ? ` · ${t("转化为内能", "Converted to internal energy")} ${format(converted)} J` : "";
  return <div style={{ minWidth: 0, border: `1px solid ${C.line}`, borderRadius: 8, padding: "9px 8px 4px" }}>
    <h3 style={{ margin: "0 0 3px 4px", color: C.ink, fontSize: 12 }}>{label}</h3>
    <svg viewBox="0 0 360 165" role="img" aria-label={`${label} · ${t("前 → 后", "Before → after")} · ${details}${conversion}`} style={{ display: "block", width: "100%" }}>
      <line x1={zero} x2={zero} y1={4} y2={141} stroke={C.muted} strokeWidth={1.2} />
      {labels.map((name, i) => <text key={name} x={4} y={rowTop(i) + 20} fill={C.ink} fontSize={15}>{name}</text>)}
      {bars(before, 0, C.series2)}
      {bars(after, afterOffset, C.accent)}
      {converted > 0 ? <rect x={zero + barWidth(after[2])} y={rowTop(2) + afterOffset} width={barWidth(converted)} height={9} fill={C.series3} /> : null}
      <text x={zero} y={160} fill={C.muted} textAnchor="middle" fontSize={14}>0</text>
    </svg>
  </div>;
}

export function CollisionLabWidget({ config, onChange }: { config: CollisionLabConfig; onChange: (next: CollisionLabConfig) => void }) {
  const t = useSceneLocale();
  const sceneRef = useRef<HTMLDivElement>(null);
  const playback = useScenePlayback(sceneRef, COLLISION_TIMELINE_SECONDS);
  const resetForConfig = useEffectEvent(playback.reset);
  const { massA, massB, velocityA, velocityB, restitution, progress: configProgress } = config;
  useEffect(() => { resetForConfig(); }, [massA, massB, velocityA, velocityB, restitution, configProgress]);
  const progress = playback.fraction ?? config.progress;
  const frame = collisionState(config, COLLISION_TIMELINE_SECONDS * progress);
  const r = computeCollision(config);
  const set = (field: keyof CollisionLabConfig, value: number) => { playback.reset(); onChange({ ...config, [field]: value }); };
  const types = {
    elastic: t("弹性碰撞", "Elastic"),
    inelastic: t("非弹性碰撞", "Inelastic"),
    "perfectly-inelastic": t("完全非弹性碰撞", "Perfectly inelastic"),
    "no-collision": t("未发生碰撞", "No collision"),
  };
  const phases = { before: t("接触前", "Before contact"), contact: t("接触瞬间", "At contact"), after: t("接触后", "After contact") };
  const converted = r.kineticEnergyLost;
  const velocityScale = 54 / Math.max(10, Math.abs(r.vAAfter), Math.abs(r.vBAfter));
  return <div ref={sceneRef}><SceneFrame id="physics.collision-lab" title={t("一维碰撞实验室", "One-dimensional collision lab")}
    description={t("改变恢复系数，比较同一组小车在碰撞前后的总动量和总动能。", "Change the coefficient of restitution and compare the carts’ total momentum and kinetic energy before and after.")}
    readouts={[
      { label: t("碰撞类型", "Collision type"), value: types[r.status] },
      { label: t("A 车速度", "Cart A velocity"), value: format(frame.vA), unit: "m/s" },
      { label: t("B 车速度", "Cart B velocity"), value: format(frame.vB), unit: "m/s" },
      { label: t("质心速度", "Centre-of-mass velocity"), value: format(r.vcm), unit: "m/s" },
      { label: t("总动量（前 → 后）", "Total momentum (before → after)"), value: `${format(r.before.pTotal)} → ${format(r.after.pTotal)}`, unit: "kg·m/s" },
      { label: t("动能损失", "Kinetic energy lost"), value: `${format(r.kineticEnergyLost)} J · ${format(r.fractionLost * 100)}%` },
      { label: t("B 车所受冲量 J", "Impulse J on cart B"), value: r.impulse === null ? t("不适用", "Not applicable") : format(r.impulse), unit: r.impulse === null ? undefined : "N·s" },
    ]}
    controls={<>
      <ScenePlaybackControls playback={playback} initialFraction={config.progress} />
      <SliderRow label={t("时间进度", "Timeline progress")} min={0} max={1} step={0.01} value={Number(progress.toFixed(2))} onChange={(v) => set("progress", v)} />
      <SegmentedControl label={t("恢复系数预设", "Restitution presets")} value={String(config.restitution)}
        options={[["1", t("弹性 e=1", "Elastic e=1")], ["0.5", t("非弹性 e=0.5", "Inelastic e=0.5")], ["0", t("完全非弹性 e=0", "Perfectly inelastic e=0")]]}
        onChange={(v) => set("restitution", Number(v))} />
      <SliderRow label={t("A 车质量", "Cart A mass")} min={0.5} max={10} step={0.1} value={config.massA} unit=" kg" onChange={(v) => set("massA", v)} />
      <SliderRow label={t("B 车质量", "Cart B mass")} min={0.5} max={10} step={0.1} value={config.massB} unit=" kg" onChange={(v) => set("massB", v)} />
      <SliderRow label={t("A 车初速度", "Cart A initial velocity")} min={-10} max={10} step={0.1} value={config.velocityA} unit=" m/s" onChange={(v) => set("velocityA", v)} />
      <SliderRow label={t("B 车初速度", "Cart B initial velocity")} min={-10} max={10} step={0.1} value={config.velocityB} unit=" m/s" onChange={(v) => set("velocityB", v)} />
      <SliderRow label={t("恢复系数 e", "Restitution e")} min={0} max={1} step={0.01} value={config.restitution} onChange={(v) => set("restitution", v)} />
    </>}
    explanation={t("两辆小车组成孤立系统，在无摩擦的水平轨道上做一维运动，向右为正。相遇时假定第 1 秒瞬时碰撞，接触帧显示碰后速度。总动量始终守恒，B 车所受冲量 J = ΔpB = −ΔpA。碰撞时 e=1 保持总动能，e<1 时动能转化为内能。即使 e=0，只要总动量非零，两车仍以质心速度一起运动，保有 ½(mA + mB)vcm² 的动能。恢复系数 e = 分离速率 ÷ 接近速率。",
      "The carts form an isolated system and move along a frictionless track, with rightward velocity positive. When they meet, contact is instantaneous at 1 s and the contact frame shows the outgoing velocities. Total momentum is conserved, and the impulse on cart B is J = ΔpB = −ΔpA. At e=1 a collision conserves kinetic energy. At e<1 it converts kinetic energy to internal energy. Even at e=0, whenever total momentum is nonzero the carts move together at the centre-of-mass velocity and retain ½(mA + mB)vcm² of kinetic energy. Restitution e = separation speed ÷ approach speed.")}>
    <div style={{ padding: "4px 18px 12px" }}>
      <p style={{ margin: "4px 0 0", color: C.ink, fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
        {frame.time.toFixed(2)} s · {r.status === "no-collision" ? t("A 车追不上 B 车", "Cart A does not catch cart B") : phases[frame.phase]}
      </p>
      <CollisionTrack config={config} frame={frame} velocityScale={velocityScale} />
      <p style={{ margin: "0 0 12px", color: C.muted, fontSize: 11 }}>
        {t("轨道按整段运动缩放。车身尺寸为示意，速度箭头在每次实验中共用比例。", "The track is scaled to fit the full run. Cart sizes are schematic, and velocity arrows share a scale within each run.")}
      </p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 6, fontSize: 11 }}>
        <span style={{ color: C.series2 }}>{r.status === "no-collision" ? t("起点", "Start") : t("碰前", "Before")}</span>
        <span style={{ color: C.accent }}>{r.status === "no-collision" ? t("终点", "End") : t("碰后", "After")}</span>
        {converted > 0 ? <span style={{ color: C.series3 }}>{t("ΔKE 转化为内能", "ΔKE converted to internal energy")}</span> : null}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 245px), 1fr))", gap: 8 }}>
        <ComparisonBars kind="momentum" label={t("动量 p (kg·m/s)", "Momentum p (kg·m/s)")} before={[r.before.pA, r.before.pB, r.before.pTotal]} after={[r.after.pA, r.after.pB, r.after.pTotal]} />
        <ComparisonBars kind="energy" label={t("动能 KE (J)", "Kinetic energy KE (J)")} before={[r.before.keA, r.before.keB, r.before.keTotal]} after={[r.after.keA, r.after.keB, r.after.keTotal]} converted={converted} />
      </div>
    </div>
  </SceneFrame></div>;
}
