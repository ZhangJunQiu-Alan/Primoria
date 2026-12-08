"use client";

import { useEffect, useEffectEvent, useId, useMemo, useRef } from "react";
import { compareKeplerSectors, computeKeplerOrbit, computeKeplerOrbitPolyline, computeKeplerPeriodPlot, type KeplerOrbitConfig } from "@/lib/interactive/components/kepler-orbit";
import { WIDGET_COLORS as C } from "./palette";
import { SegmentedControl, SliderRow } from "./primitives/controls";
import { CartesianPlot, plotCoordinates, SceneFrame, useSceneLocale } from "./primitives/scene-frame";
import { ScenePlaybackControls, useScenePlayback } from "./primitives/scene-playback";

type Orbit = Extract<ReturnType<typeof computeKeplerOrbit>, { status: "ok" }>;
type Sectors = Extract<ReturnType<typeof compareKeplerSectors>, { status: "ok" }>;

const CENTER_X = 340, CENTER_Y = 245, ORBIT_RADIUS = 166;
const MAX_ARROW_LENGTH = 62;
const arrowLength = (orbit: Orbit) => 18 * orbit.speedRelativeToCircular;
const format = (value: number) => Number(value.toPrecision(5));

function OrbitDiagram({ orbit, outline, shape, sectors }: { orbit: Orbit; outline: readonly Orbit["position"][]; shape: boolean; sectors: Sectors | null }) {
  const t = useSceneLocale();
  const arrowId = useId();
  const x = (value: number) => CENTER_X + ORBIT_RADIUS * ((value + orbit.c) / orbit.a);
  const y = (value: number) => CENTER_Y - ORBIT_RADIUS * (value / orbit.a);
  const planetX = x(orbit.position.x), planetY = y(orbit.position.y);
  const starX = x(0), emptyFocusX = x(-2 * orbit.c);
  const perihelionX = x(orbit.perihelion), aphelionX = x(-orbit.aphelion);
  const length = Math.min(MAX_ARROW_LENGTH, arrowLength(orbit));
  const polygon = (points: readonly Orbit["position"][]) =>
    points.map((point) => `${x(point.x).toFixed(2)},${y(point.y).toFixed(2)}`).join(" ");
  const label = orbit.circular ? t("圆轨道、重合的焦点与行星速度方向", "Circular orbit, coincident foci and planetary velocity") :
    t("椭圆轨道、两个焦点与行星速度方向", "Elliptical orbit, both foci and planetary velocity");
  return <svg viewBox="0 0 680 515" role="img" aria-label={label} style={{ display: "block", width: "100%" }}>
    <defs><marker id={arrowId} viewBox="0 0 8 8" markerWidth={Math.min(8, length)} markerHeight={Math.min(8, length)} refX={8} refY={4} orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0,0 L8,4 L0,8 Z" fill={C.accent} />
    </marker></defs>
    {sectors ? <>
      <polygon points={polygon(sectors.perihelion.polygon)} fill={C.series1} fillOpacity={0.2} stroke={C.series1} strokeWidth={1.6} />
      <polygon points={polygon(sectors.aphelion.polygon)} fill={C.series2} fillOpacity={0.2} stroke={C.series2} strokeWidth={1.6} strokeDasharray="5 3" />
    </> : null}
    <line x1={aphelionX} x2={perihelionX} y1={CENTER_Y} y2={CENTER_Y} stroke={C.muted} strokeOpacity={0.7} strokeDasharray="5 5" />
    <polyline points={polygon(outline)} fill="none" stroke={C.ink} strokeWidth={2} />
    {orbit.circular ? <text x={CENTER_X} y={36} fill={C.muted} textAnchor="middle" fontSize={17}>{t("圆轨道：r 处处等于 a", "Circular orbit: r = a everywhere")}</text> : <>
      <circle cx={aphelionX} cy={CENTER_Y} r={4} fill={C.series2} />
      <circle cx={perihelionX} cy={CENTER_Y} r={4} fill={C.series1} />
      <text x={aphelionX - 15} y={CENTER_Y + 5} fill={C.series2} textAnchor="end" fontSize={17}>{t("远日点", "Aphelion")}</text>
      <text x={perihelionX + 15} y={CENTER_Y + 5} fill={C.series1} fontSize={17}>{t("近日点", "Perihelion")}</text>
    </>}
    {shape ? <>
      <line x1={CENTER_X} x2={CENTER_X} y1={CENTER_Y} y2={y(orbit.b)} stroke={C.muted} strokeDasharray="4 4" />
      <text x={CENTER_X - 10} y={(CENTER_Y + y(orbit.b)) / 2} textAnchor="end" fill={C.muted} fontSize={17}>b</text>
      <path d={`M${CENTER_X},${CENTER_Y + 20}v6 H${perihelionX}v-6`} fill="none" stroke={C.muted} />
      <text x={(CENTER_X + perihelionX) / 2} y={CENTER_Y + 46} textAnchor="middle" fill={C.muted} fontSize={17}>a</text>
      <line x1={starX} x2={planetX} y1={CENTER_Y} y2={planetY} stroke={C.series1} strokeWidth={3} />
      {orbit.circular ? null : <>
        <path d={`M${CENTER_X},${CENTER_Y - 18}v-6 H${starX}v6`} fill="none" stroke={C.muted} />
        <text x={(CENTER_X + starX) / 2} y={CENTER_Y - 30} textAnchor="middle" fill={C.muted} fontSize={17}>c</text>
        <line x1={emptyFocusX} x2={planetX} y1={CENTER_Y} y2={planetY} stroke={C.series2} strokeWidth={3} strokeDasharray="6 4" />
      </>}
    </> : null}
    <circle cx={starX} cy={CENTER_Y} r={7} fill={C.series1}>
      <title>{orbit.circular ? t("两个焦点重合于中心恒星", "Both foci coincide at the central star") : t("中心恒星所在的焦点", "Focus occupied by the central star")}</title>
    </circle>
    {orbit.circular ? null : <text x={emptyFocusX} y={CENTER_Y + 7} textAnchor="middle" fill={C.series2} fontSize={23} fontWeight={700} stroke={C.surface} strokeWidth={2} paintOrder="stroke">
      ×<title>{t("另一焦点", "The other focus")}</title>
    </text>}
    <circle cx={planetX} cy={planetY} r={6} fill={C.accent} stroke={C.surface} strokeWidth={2}><title>{t("行星", "Planet")}</title></circle>
    <line x1={planetX} y1={planetY} x2={planetX + length * orbit.direction.x} y2={planetY - length * orbit.direction.y} stroke={C.accent} strokeWidth={2.6} markerEnd={`url(#${arrowId})`} />
    <path d={`M42,482v8 h${ORBIT_RADIUS / 2}v-8`} fill="none" stroke={C.muted} strokeWidth={2} />
    <text x={42} y={474} fill={C.muted} fontSize={16}>{format(orbit.a / 2)} AU</text>
  </svg>;
}

function PeriodPlot({ orbit }: { orbit: Orbit }) {
  const t = useSceneLocale();
  const plot = computeKeplerPeriodPlot(orbit);
  const bounds = { xMin: -0.65, xMax: 1.72, yMin: -1.6, yMax: 3.1 };
  const p = plotCoordinates(bounds.xMin, bounds.xMax, bounds.yMin, bounds.yMax);
  const points = (line: typeof plot.modelLine) => line.map(({ x, y }) => `${p.x(x).toFixed(2)},${p.y(y).toFixed(2)}`).join(" ");
  const names = {
    mercury: t("水星", "Mercury"), venus: t("金星", "Venus"), earth: t("地球", "Earth"), mars: t("火星", "Mars"),
    jupiter: t("木星", "Jupiter"), saturn: t("土星", "Saturn"), uranus: t("天王星", "Uranus"), neptune: t("海王星", "Neptune"),
  };
  return <figure style={{ margin: "0 14px 14px", border: `1px solid ${C.line}`, borderRadius: 8, background: C.surfaceSoft }}>
    <CartesianPlot {...bounds} xLabel={t("log₁₀(a / AU) · 半长轴", "log₁₀(a / AU) · semi-major axis")} yLabel={t("log₁₀(T / 年) · 周期", "log₁₀(T / yr) · period")} label={t("八颗行星的参考数据与当前轨道的周期双对数图", "Log–log period plot of eight reference planets and the current orbit")}>
      {orbit.mass !== 1 ? <polyline points={points(plot.solarLine)} fill="none" stroke={C.series2} strokeWidth={2} strokeDasharray="6 5" /> : null}
      <polyline points={points(plot.modelLine)} fill="none" stroke={C.accent} strokeWidth={2.5} />
      {plot.planets.map((planet, index) => {
        const x = p.x(planet.x), y = p.y(planet.y);
        const above = index % 2 === 1;
        return <g key={planet.id}>
          <title>{`${names[planet.id]} · ${planet.a} AU · ${planet.period} ${t("年", "yr")}`}</title>
          <circle cx={x} cy={y} r={4.5} fill={C.series2} stroke={C.surface} strokeWidth={1.5} />
          <text x={x} y={y + (above ? -12 : 24)} fill={C.series2} textAnchor="middle" fontSize={13}>{names[planet.id]}</text>
        </g>;
      })}
      <circle cx={p.x(plot.current.x)} cy={p.y(plot.current.y)} r={9} fill="none" stroke={C.accent} strokeWidth={2.5}><title>{t("当前轨道", "Current orbit")}</title></circle>
    </CartesianPlot>
    <figcaption style={{ padding: "0 12px 12px", color: C.muted, fontSize: 12, lineHeight: 1.65 }}>
      <span style={{ color: C.accent }}>{t("圆环：当前轨道。实线：", "Ring: current orbit. Solid line: ")}T = a³ᐟ² / √M.</span>
      {orbit.mass !== 1 ? <span style={{ color: C.series2 }}> {t("八颗参考行星分布在 M = 1 的虚线附近。", "The eight reference planets lie near the dashed M = 1 line.")}</span> : null}
      <div>{t("表中实测周期与模型略有差异，部分原因是模型忽略了行星自身的质量。时间单位是儒略年（365.25 天）。", "The tabled periods differ slightly from the model in part because it neglects the planets’ own masses. One Julian year is 365.25 days.")}</div>
    </figcaption>
  </figure>;
}

export function KeplerOrbitWidget({ config, onChange }: { config: KeplerOrbitConfig; onChange: (next: KeplerOrbitConfig) => void }) {
  const t = useSceneLocale();
  const sceneRef = useRef<HTMLDivElement>(null);
  const playback = useScenePlayback(sceneRef, 8);
  const progress = playback.fraction ?? config.progress;
  const orbit = computeKeplerOrbit({ ...config, progress });
  const { focus, semiMajorAxis, eccentricity, centralMass, sweepInterval } = config;
  const resetForConfig = useEffectEvent(playback.reset);
  useEffect(() => { resetForConfig(); }, [focus, semiMajorAxis, eccentricity, centralMass, sweepInterval, config.progress]);
  const outline = useMemo(() => computeKeplerOrbitPolyline(semiMajorAxis, eccentricity), [semiMajorAxis, eccentricity]);
  const sectors = useMemo(() => focus === "areas" ? compareKeplerSectors(semiMajorAxis, eccentricity, sweepInterval) : null,
    [focus, semiMajorAxis, eccentricity, sweepInterval]);
  const set = <K extends keyof KeplerOrbitConfig>(key: K, value: KeplerOrbitConfig[K]) => {
    playback.reset();
    onChange({ ...config, [key]: value });
  };
  const title = t("开普勒轨道实验室", "Kepler orbit lab");
  const failure = orbit.status !== "ok" ? orbit.status : sectors?.status;
  if (orbit.status !== "ok" || outline.status !== "ok" || (sectors && sectors.status !== "ok")) {
    return <SceneFrame id="astronomy.kepler-orbit" title={title}
      description={failure === "non-convergent" ? t("开普勒方程在迭代上限内未收敛。", "Kepler’s equation did not converge within the iteration limit.") : t("参数超出椭圆轨道模型的适用范围。", "The parameters are outside the elliptical model’s domain.")}
      controls={null} readouts={[]} explanation={t("本实验采用无摄动的牛顿二体模型。", "This lab uses an unperturbed Newtonian two-body model.")}>{null}</SceneFrame>;
  }

  const nearLabel = orbit.circular ? t("相位 0 附近", "Near phase 0") : t("近日点附近", "Near perihelion");
  const farLabel = orbit.circular ? t("相位 0.5 附近", "Near phase 0.5") : t("远日点附近", "Near aphelion");
  const modeNotes = {
    shape: orbit.circular
      ? t("两个焦点重合于中心恒星。r₁ 和 r₂ 是同一条线，两段距离相加仍为 2a。", "Both foci coincide at the star. The segments r₁ and r₂ overlap, and their lengths still add to 2a.")
      : t("实线 r₁ 连向恒星，虚线 r₂ 连向另一焦点。行星到两个焦点的距离之和始终是 2a。", "Solid r₁ leads to the star and dashed r₂ to the other focus. Their lengths always add to 2a."),
    areas: orbit.circular
      ? t("圆轨道速度恒定，等时间扫过的面积与走过的弧长都相等。", "On a circular orbit the speed is constant, so equal times give equal areas and equal arc lengths.")
      : t("两块扇形用时相同、面积相等。近日点附近半径较短，扫过的角度更大，沿轨道走得更远。", "The sectors take equal time and have equal area. Near perihelion the shorter radius sweeps a wider angle and the planet travels farther along the orbit."),
    period: t("双对数图中，直线斜率为 3/2。半长轴相同时，质量越大，周期越短。", "On log–log axes the line has slope 3/2. At the same semi-major axis, greater mass gives a shorter period."),
  };
  return <div ref={sceneRef}><SceneFrame id="astronomy.kepler-orbit" title={title} description={modeNotes[focus]}
    readouts={[
      { label: t("周期 T", "Period T"), value: format(orbit.period), unit: t("年", "yr") },
      { label: t("距恒星 r", "Distance to star r"), value: format(orbit.r), unit: "AU" },
      { label: t("当前速度", "Current speed"), value: format(orbit.speedKmPerSecond), unit: "km/s" },
      { label: orbit.circular ? t("相隔半周的速度比", "Speed ratio half a period apart") : t("近远日点速度比 vₚ/vₐ", "Apsidal speed ratio vₚ/vₐ"), value: format(orbit.apsidalSpeedRatio) },
      ...(focus === "shape" ? [
        { label: t("到恒星 r₁（实线）", "To star r₁ (solid)"), value: format(orbit.r), unit: "AU" },
        { label: orbit.circular ? t("到重合焦点 r₂", "To coincident focus r₂") : t("到另一焦点 r₂（虚线）", "To other focus r₂ (dashed)"), value: format(orbit.otherFocusDistance), unit: "AU" },
        { label: t("距离和 r₁ + r₂ = 2a", "Sum r₁ + r₂ = 2a"), value: format(orbit.focusDistanceSum), unit: "AU" },
        { label: t("半短轴 b", "Semi-minor axis b"), value: format(orbit.b), unit: "AU" },
        { label: t("中心到焦点 c = ae", "Center to focus c = ae"), value: format(orbit.c), unit: "AU" },
      ] : []),
      ...(sectors ? [
        { label: t("每段用时 Δt", "Duration of each sweep Δt"), value: format(orbit.sweepTime), unit: t("年", "yr") },
        { label: t("面积速度 πab/T", "Areal velocity πab/T"), value: format(orbit.arealVelocity), unit: t("AU²/年", "AU²/yr") },
        { label: t("比角动量 h", "Specific angular momentum h"), value: format(orbit.specificAngularMomentum), unit: t("AU²/年", "AU²/yr") },
        { label: `${nearLabel} · ${t("面积（实线）", "area (solid)")}`, value: format(sectors.perihelion.area), unit: "AU²" },
        { label: `${farLabel} · ${t("面积（虚线）", "area (dashed)")}`, value: format(sectors.aphelion.area), unit: "AU²" },
        { label: `${nearLabel} · ${t("弧长", "arc length")}`, value: format(sectors.perihelion.arcLength), unit: "AU" },
        { label: `${farLabel} · ${t("弧长", "arc length")}`, value: format(sectors.aphelion.arcLength), unit: "AU" },
      ] : []),
      ...(focus === "period" ? [{ label: t("周期律 T²/a³ = 1/M", "Period law T²/a³ = 1/M"), value: format(orbit.periodRatio), unit: t("年²/AU³", "yr²/AU³") }] : []),
    ]}
    controls={<>
      <SegmentedControl label={t("观察定律", "Law to explore")} value={focus}
        options={[["shape", t("轨道形状", "Orbit shape")], ["areas", t("等时等面积", "Equal areas")], ["period", t("周期定律", "Period law")]]} onChange={(value) => set("focus", value)} />
      <ScenePlaybackControls playback={playback} initialFraction={config.progress} />
      <SliderRow label={t("时间进度 t/T", "Time progress t/T")} min={0} max={1} step={0.001} value={progress} onChange={(value) => set("progress", value)} />
      <SliderRow label={t("半长轴 a", "Semi-major axis a")} min={0.3} max={40} step={0.001} value={semiMajorAxis} unit=" AU" onChange={(value) => set("semiMajorAxis", value)} />
      <SliderRow label={t("偏心率 e", "Eccentricity e")} min={0} max={0.9} step={0.001} value={eccentricity} onChange={(value) => set("eccentricity", value)} />
      <SliderRow label={t("中心质量 M", "Central mass M")} min={0.1} max={10} step={0.1} value={centralMass} unit=" M☉" onChange={(value) => set("centralMass", value)} />
      <SliderRow label={t("扫掠时长 Δt/T", "Sweep duration Δt/T")} min={0.02} max={0.25} step={0.001} value={sweepInterval} onChange={(value) => set("sweepInterval", value)} />
    </>}
    explanation={<>
      {t("这是牛顿二体模型：中心恒星远重于行星，忽略其他天体的摄动。", "This Newtonian two-body model treats the star as much heavier than the planet and ignores perturbations.")}
      {focus === "areas" ? <p style={{ margin: "6px 0 0" }}>{t("恒星引力对恒星焦点的力矩为零，因此比角动量 h 守恒。面积速度等于 h/2，等时间就扫过等面积。", "The star’s gravity exerts zero torque about the focus, so specific angular momentum h is conserved. The areal velocity is h/2, giving equal areas in equal times.")}</p> : null}
      <p style={{ margin: "6px 0 0" }}>{t("多数行星轨道接近圆形（地球 e ≈ 0.017）。默认 e = 0.5 用来放大演示。地轴倾斜造成地球的四季。", "Most planetary orbits are nearly circular (Earth e ≈ 0.017). The default e = 0.5 exaggerates the effect for visibility. Earth’s axial tilt drives its seasons.")}</p>
      <p style={{ margin: "6px 0 0" }}>{t("轨道按比例缩放以适合画面，天体大小是示意。动画将每个轨道周期压缩为 8 秒。速度箭头用于比较当前轨道内的快慢，长度设有上限。", "The orbit is rescaled to fit, and body sizes are schematic. Playback compresses each orbital period into eight seconds. Arrow length compares speeds within this orbit and has a maximum.")}
        {arrowLength(orbit) > MAX_ARROW_LENGTH ? <> {t("当前箭头已达到长度上限。", "The current arrow has reached the length limit.")}</> : null}
      </p>
    </>}>
    <OrbitDiagram orbit={orbit} outline={outline.points} shape={focus === "shape"} sectors={sectors} />
    {focus === "period" ? <PeriodPlot orbit={orbit} /> : null}
  </SceneFrame></div>;
}
