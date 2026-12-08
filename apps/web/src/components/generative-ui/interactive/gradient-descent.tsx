"use client";

import { memo, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  clipGradientTrace, computeGradientDescent, contourLines, gradientContourLevels, gradientLossPlot,
  GRADIENT_PLOT_MAX, GRADIENT_PLOT_MIN, isInGradientPlot, lossGrid, lossStationaryPoints, snapGradientStart,
  type GradientDescentConfig,
} from "@/lib/interactive/components/gradient-descent";
import { WIDGET_COLORS as C } from "./palette";
import { SegmentedControl, SliderRow } from "./primitives/controls";
import { CartesianPlot, plotCoordinates, SceneFrame, unplotCoordinates, useSceneLocale } from "./primitives/scene-frame";
import { ScenePlaybackControls, useScenePlayback } from "./primitives/scene-playback";
import { SvgDragHandle } from "./primitives/svg-drag-handle";

const min = GRADIENT_PLOT_MIN, max = GRADIENT_PLOT_MAX;
const surfacePlot = plotCoordinates(min, max, min, max);
const svgPoints = (points: readonly { x: number; y: number }[], plot: typeof surfacePlot) =>
  points.map(({ x, y }) => `${plot.x(x).toFixed(2)},${plot.y(y).toFixed(2)}`).join(" ");
const format = (value: number) => Number(value.toPrecision(5));

const SurfaceMap = memo(function SurfaceMap({ surface }: { surface: GradientDescentConfig["surface"] }) {
  const t = useSceneLocale();
  const { cells } = lossGrid(surface, 36, 24);
  const bands = Array.from({ length: 8 }, () => "");
  for (const cell of cells) {
    const left = surfacePlot.x(cell.xMin).toFixed(2), right = surfacePlot.x(cell.xMax).toFixed(2);
    const top = surfacePlot.y(cell.yMax).toFixed(2), bottom = surfacePlot.y(cell.yMin).toFixed(2);
    bands[Math.min(7, Math.floor(cell.level * 8))] += `M${left},${top}H${right}V${bottom}H${left}Z`;
  }
  const contours = contourLines(surface, gradientContourLevels(surface));
  const symbols = { global: "★", local: "○", saddle: "✕" };
  const names = { global: t("全局最小值", "Global minimum"), local: t("局部最小值", "Local minimum"), saddle: t("鞍点", "Saddle") };
  return <>
    {bands.map((path, i) => <path key={i} d={path} fill={i === 0 ? C.accentSoft : C.accent} opacity={i === 0 ? 0.65 : 0.07 + i * 0.045} />)}
    {contours.map((contour, i) => <g key={i} fill="none" stroke={C.accent} strokeOpacity={0.62} strokeWidth={1.2}>
      {contour.polylines.map((line, j) => <polyline key={j} points={svgPoints(line, surfacePlot)} />)}
    </g>)}
    {lossStationaryPoints(surface).map(({ x, y, kind }) => <text key={kind} x={surfacePlot.x(x)} y={surfacePlot.y(y)} textAnchor="middle" dominantBaseline="central"
      fontSize={20} fontWeight={700} fill={kind === "saddle" ? C.warn : C.ink} stroke={C.surface} strokeWidth={3} paintOrder="stroke">
      <title>{names[kind]}</title>{symbols[kind]}
    </text>)}
  </>;
});

export function GradientDescentWidget({ config, onChange }: { config: GradientDescentConfig; onChange: (next: GradientDescentConfig) => void }) {
  const t = useSceneLocale();
  const sceneRef = useRef<HTMLDivElement>(null);
  const { surface, learningRate, momentum, startX, startY, steps } = config;
  const r = useMemo(() => computeGradientDescent({ surface, learningRate, momentum, startX, startY, steps }), [surface, learningRate, momentum, startX, startY, steps]);
  const [lossScale, setLossScale] = useState<"linear" | "log">("linear");
  const lossRange = useMemo(() => gradientLossPlot(surface, r.losses, lossScale), [surface, r.losses, lossScale]);
  const runKey = [surface, learningRate, momentum, startX, startY, steps].join("|");
  const [review, setReview] = useState<{ runKey: string; step: number | null }>({ runKey, step: null });
  const reviewStep = review.runKey === runKey ? review.step : null;
  const setReviewStep = (step: number | null) => setReview({ runKey, step });
  const lastStep = r.path.length - 1;
  const playback = useScenePlayback(sceneRef, lastStep === 0 ? 0 : Math.max(1.8, lastStep * 0.16));
  const currentStep = Math.min(lastStep, playback.fraction === null ? reviewStep ?? lastStep : Math.floor(playback.fraction * (lastStep + 1)));
  const shownPath = r.path.slice(0, currentStep + 1);
  const current = r.path[currentStep], currentLoss = r.losses[currentStep];
  const currentPlotLoss = lossRange.values[currentStep];
  const lossBounds = { xMin: 0, xMax: Math.max(1, lastStep), yMin: lossRange.yMin, yMax: lossRange.yMax };
  const lossPlot = plotCoordinates(lossBounds.xMin, lossBounds.xMax, lossBounds.yMin, lossBounds.yMax);
  const shownLosses = shownPath.map((_, i) => ({ x: i, y: lossRange.values[i] }));

  const reset = () => { playback.reset(); setReviewStep(null); };
  const resetPlaybackForRun = useEffectEvent(playback.reset);
  useEffect(() => { resetPlaybackForRun(); }, [runKey]);
  const update = (next: GradientDescentConfig) => { reset(); onChange(next); };
  const set = <K extends keyof GradientDescentConfig>(key: K, value: GradientDescentConfig[K]) => update({ ...config, [key]: value });
  const moveStart = (sx: number, sy: number) => {
    const point = unplotCoordinates(sx, sy, min, max, min, max);
    update({ ...config, startX: snapGradientStart(point.x), startY: snapGradientStart(point.y) });
  };
  const status = {
    converged: surface === "two-minima" && !r.reachedMinimum
      ? t("梯度已达到停止阈值", "Gradient stopping criterion met") : t("已收敛", "Converged"),
    diverged: t("发散", "Diverged"),
    oscillating: t("持续振荡", "Sustained oscillation"),
    growing: t("振荡放大", "Growing oscillation"),
    "in-progress": t("已用完迭代预算", "Iteration budget exhausted"),
  }[r.status];
  const formula = {
    bowl: "ℓ = θ₁² + θ₂²", "narrow-valley": "ℓ = 0.5θ₁² + 5θ₂²",
    "two-minima": "ℓ = 0.25(θ₁² − 1)² + 0.075θ₁ + θ₂² + 0.1",
  }[surface];
  const chartNoteStyle = { margin: "0 18px 10px", color: C.muted, fontSize: 12, lineHeight: 1.6 };
  return <div ref={sceneRef}><SceneFrame id="cs.gradient-descent" title={t("梯度下降实验室", "Gradient descent lab")}
    description={`${formula} · ${t("拖动起点，或用滑块改变学习率和动量，观察每一步如何移动。", "Drag the start or change the learning rate and momentum to see how each step moves.")}`}
    readouts={[
      { label: t("运行结果", "Run outcome"), value: <span style={{ color: r.status === "diverged" || r.status === "growing" ? C.warn : C.ink }}>{status}</span> },
      { label: t("已用迭代", "Iterations used"), value: `${r.iterations} / ${steps}` },
      { label: t("末次保留损失", "Last recorded loss"), value: format(r.finalLoss) },
      {
        label: surface === "two-minima" ? t("当前 η / 局部稳定上界", "Current η / local stability limit") : t("当前 η / 稳定上界", "Current η / stability limit"),
        value: `${format(learningRate)} / ${format(r.stabilityThreshold)}`,
      },
      ...(r.startStationary ? [{
        label: t("起点类型", "Starting point"),
        value: r.startStationary === "minimum" ? t("极小点", "Minimum") : t("鞍点", "Saddle"),
      }] : []),
      ...(r.reachedMinimum ? [{
        label: t("到达的极小点", "Minimum reached"),
        value: r.reachedMinimum === "global" ? t("全局最小值", "Global minimum") : t("局部最小值", "Local minimum"),
      }] : []),
      ...(surface === "two-minima" ? [{ label: t("距最近极小点", "Distance to nearest minimum"), value: format(r.distanceToMinimum) }] : []),
    ]}
    controls={<>
      <ScenePlaybackControls playback={{ ...playback, reset }} disabled={lastStep === 0}
        initialFraction={currentStep > 0 && currentStep < lastStep ? (currentStep + 0.5) / (lastStep + 1) : 0} />
      {lastStep > 0 ? <SliderRow label={t("查看迭代", "Inspect iteration")} min={0} max={lastStep} step={1} value={currentStep}
        onChange={(value) => { playback.reset(); setReviewStep(value); }} /> : null}
      <SegmentedControl label={t("损失曲面", "Loss surface")} value={surface}
        options={[["bowl", t("圆碗", "Bowl")], ["narrow-valley", t("狭长谷", "Narrow valley")], ["two-minima", t("双极小值", "Two minima")]]}
        onChange={(value) => set("surface", value)} />
      <SliderRow label={t("学习率 η", "Learning rate η")} min={0.01} max={1.2} step={0.01} value={learningRate} onChange={(value) => set("learningRate", value)} />
      <SliderRow label={t("动量 β", "Momentum β")} min={0} max={0.95} step={0.05} value={momentum} onChange={(value) => set("momentum", value)} />
      <SliderRow label={t("迭代预算", "Iteration budget")} min={1} max={100} step={1} value={steps} onChange={(value) => set("steps", value)} />
      <SliderRow label={t("起点 θ₁", "Start θ₁")} min={min} max={max} step={0.01} value={startX} onChange={(value) => set("startX", value)} />
      <SliderRow label={t("起点 θ₂", "Start θ₂")} min={min} max={max} step={0.01} value={startY} onChange={(value) => set("startY", value)} />
    </>}
    explanation={<>
      <p style={{ margin: "0 0 8px" }}>{t(
        "这是确定性的二维全批量模型，初速度为零，每步按 v ← βv − η∇ℓ、θ ← θ + v 更新。真实训练常用带噪的小批量梯度，参数也远多于两个。底图用 ln(1 + ℓ − ℓmin) 着色，等值线和点间连线是采样示意。",
        "This deterministic two-parameter model uses full-batch gradients. It starts at zero velocity and updates v ← βv − η∇ℓ, then θ ← θ + v. Real training often uses noisy mini-batch gradients and many more parameters. The map colors ln(1 + ℓ − ℓmin), with sampled contours and straight lines between iterates.",
      )}</p>
      <p style={{ margin: 0 }}>{surface === "two-minima" ? t(
        "起点会影响落入哪个谷。局部稳定条件为 η < 2(1 + β)/L，其中 L 是已到达的极小点（或最近极小点）的最大曲率。这一条件只适用于该点附近。",
        "The start can change which basin the path enters. The local stability condition is η < 2(1 + β)/L, where L is the largest curvature at the reached or nearest minimum. It applies only near that point.",
      ) : t(
        `重球稳定条件为 0 < η < 2(1 + β)/L，此处 L = ${surface === "bowl" ? 2 : 10}。狭长谷中，陡峭方向可以来回跨越谷底，同时损失仍在下降。`,
        `Heavy-ball updates are stable for 0 < η < 2(1 + β)/L, with L = ${surface === "bowl" ? 2 : 10} here. In a narrow valley, steps can cross the valley floor back and forth while the loss keeps falling.`,
      )}</p>
    </>}>
    <CartesianPlot xMin={min} xMax={max} yMin={min} yMax={max} xTicks={[-3, -2, -1, 0, 1, 2, 3]}
      xLabel="θ₁" yLabel="θ₂" label={t("损失曲面等值线与梯度下降轨迹", "Loss contours and gradient descent path")}>
      <SurfaceMap surface={surface} />
      <g data-gradient-path="" fill="none" stroke={C.series2} strokeWidth={2.5} strokeLinejoin="round">
        {clipGradientTrace(shownPath).map((line, i) => <polyline key={i} points={svgPoints(line, surfacePlot)} />)}
      </g>
      {shownPath.map((point, i) => isInGradientPlot(point) ? <circle key={i} cx={surfacePlot.x(point.x)} cy={surfacePlot.y(point.y)} r={2.8} fill={C.series2} /> : null)}
      <SvgDragHandle x={surfacePlot.x(startX)} y={surfacePlot.y(startY)} tone={C.series3} onMove={moveStart}
        label={t("拖动起点，也可用起点滑块", "Drag the start or use the start sliders")} />
      {isInGradientPlot(current) ? <circle data-gradient-current="" cx={surfacePlot.x(current.x)} cy={surfacePlot.y(current.y)} r={6}
        fill={C.series2} stroke={C.surface} strokeWidth={2} pointerEvents="none" /> : null}
    </CartesianPlot>
    <p style={chartNoteStyle}>{surface === "two-minima"
      ? t("★ 全局最小值 · ○ 局部最小值 · ✕ 鞍点", "★ Global minimum · ○ Local minimum · ✕ Saddle")
      : t("★ 全局最小值", "★ Global minimum")} · {t("深色表示较高损失，圆点是离散迭代。", "Darker shading means higher loss. Dots mark individual iterates.")}</p>
    {r.leftPlot ? <p style={chartNoteStyle}>{t("有迭代点离开 [−3, 3] 绘图区，图中轨迹已裁剪。", "An iterate left the [−3, 3] plot. The visible path is clipped.")}</p> : null}
    {r.status === "diverged" ? <p role="status" style={{ ...chartNoteStyle, color: C.warn }}>{t(
      `第 ${r.iterations} 步超出发散界限（|θ₁| 或 |θ₂| > 1000，或损失非有限），图与末值保留此前的迭代。`,
      `Step ${r.iterations} exceeded the divergence limit (|θ₁| or |θ₂| > 1000, or non-finite loss). The plots and final readout retain the preceding iterates.`,
    )}</p> : null}
    {r.status === "growing" ? <p role="status" style={{ ...chartNoteStyle, color: C.warn }}>{t(
      "最近的迭代中振荡幅度持续放大，继续迭代可能发散。",
      "The oscillation amplitude kept growing over the recent iterations. More iterations may diverge.",
    )}</p> : null}
    <div style={{ maxWidth: 480, margin: "0 auto" }}>
      <div role="group" aria-label={t("损失纵轴", "Loss scale")} style={{ margin: "0 18px" }}>
        <SegmentedControl label={t("损失纵轴", "Loss scale")} value={lossScale}
          options={[["linear", t("线性", "Linear")], ["log", t("对数", "Log")]]} onChange={setLossScale} />
      </div>
      <CartesianPlot {...lossBounds} xLabel={t("迭代", "Iteration")} yLabel={lossScale === "log" ? "ln(1 + ℓ − ℓmin)" : t("损失 ℓ", "Loss ℓ")}
        xTicks={[...new Set([0, Math.floor(lastStep / 4), Math.floor(lastStep / 2), Math.floor(lastStep * 3 / 4), lastStep])]}
        label={t("损失随迭代的变化", "Loss by iteration")}>
        <g data-gradient-loss="" fill="none" stroke={C.series2} strokeWidth={2.5}>
          {clipGradientTrace(shownLosses, lossBounds).map((line, i) => <polyline key={i} points={svgPoints(line, lossPlot)} />)}
        </g>
        {currentPlotLoss <= lossBounds.yMax ? <circle cx={lossPlot.x(currentStep)} cy={lossPlot.y(currentPlotLoss)} r={5} fill={C.series2} stroke={C.surface} strokeWidth={2} /> : null}
      </CartesianPlot>
    </div>
    <p style={chartNoteStyle}>{t(`第 ${currentStep} 步的损失为 ${format(currentLoss)}。`, `Loss at step ${currentStep} is ${format(currentLoss)}.`)}
      {lossRange.clamped ? ` ${t(`纵轴上限已截到 ${format(lossRange.yMax)}，以保留较小损失的变化细节。`, `The linear axis is capped at ${format(lossRange.yMax)} to keep smaller losses legible.`)}` : null}</p>
  </SceneFrame></div>;
}
