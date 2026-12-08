"use client";

import { useRef, useState } from "react";
import {
  computeMolecularOrbitals, getMolecularOrbitalGeometry, projectMolecularOrbital,
  MOLECULAR_ORBITAL_CHARGES, MOLECULAR_ORBITAL_MOLECULES, type MolecularOrbitalsConfig,
} from "@/lib/interactive/components/molecular-orbitals";
import { WIDGET_COLORS as C } from "./palette";
import { SegmentedControl, SliderRow } from "./primitives/controls";
import { SceneFrame, useSceneLocale } from "./primitives/scene-frame";

const initialCamera = { yaw: 40, pitch: -18 };
const chargeLabels = ["2−", "−", "0", "+", "2+"] as const;
const formula = (molecule: MolecularOrbitalsConfig["molecule"]) => molecule.replace("2", "₂");
const chargeOptions = MOLECULAR_ORBITAL_CHARGES.map((charge, i) => [String(charge), chargeLabels[i]] as const);
const moleculeOptions = MOLECULAR_ORBITAL_MOLECULES.map((molecule) => [molecule, formula(molecule)] as const);
const cameraAngle = (degrees: number) => ((Math.round(degrees) + 180) % 360 + 360) % 360 - 180;
const diagramText = { fontSize: 17, paintOrder: "stroke", stroke: C.surface, strokeWidth: 5, strokeLinejoin: "round" } as const;
const noteStyle = { color: C.muted, fontSize: 12, lineHeight: 1.5, margin: "6px 0 0" };
const cameraButton = { font: "inherit", fontSize: 12, border: `1px solid ${C.line}`, borderRadius: 6, padding: "5px 8px", background: C.surface, color: C.ink, cursor: "pointer" };

function MolecularEnergyDiagram({ config, model, family, onSelect }: {
  config: MolecularOrbitalsConfig;
  model: ReturnType<typeof computeMolecularOrbitals>;
  family: MolecularOrbitalsConfig["selectedOrbital"];
  onSelect: (family: MolecularOrbitalsConfig["selectedOrbital"]) => void;
}) {
  const t = useSceneLocale();
  const firstPeriod = model.period === 1;
  const levelY = (i: number) => firstPeriod ? 288 - i * 176 : 328 - i * 51;
  const aoY = (isP: boolean) => firstPeriod ? 200 : isP ? (levelY(3) + levelY(4)) / 2 : 304;
  const symbol = config.molecule.slice(0, -1);
  const ion = formula(config.molecule) + (["²⁻", "⁻", "", "⁺", "²⁺"] as const)[config.charge + 2];

  return <svg viewBox="0 0 480 353" role="group" aria-label={t("定性分子轨道能级图", "Qualitative molecular orbital energy diagram")} style={{ width: "100%", display: "block" }}>
    <style>{`.primoria-orbital-level:focus-visible > rect { stroke: ${C.accent}; stroke-width: 2px; }`}</style>
    <path d="M31,328V53m-5,8 5,-8 5,8" stroke={C.muted} fill="none" strokeWidth={1.5} />
    <text x={31} y={43} fill={C.muted} textAnchor="middle" style={diagramText}>{t("能量", "Energy")}</text>
    <text x={73} y={23} fill={C.muted} textAnchor="middle" style={diagramText}>{t("原子 A", "Atom A")} · {symbol}</text>
    <text x={240} y={23} fill={C.ink} textAnchor="middle" fontWeight={650} style={diagramText}>{ion}</text>
    <text x={407} y={23} fill={C.muted} textAnchor="middle" style={diagramText}>{t("原子 B", "Atom B")} · {symbol}</text>
    {model.levels.map(({ family, orbitals }, i) => {
      const y = levelY(i), sourceY = aoY(family.endsWith("-p"));
      const left = orbitals.length === 2 ? 198 : 215, right = 480 - left;
      return <path key={family} d={`M95,${sourceY}L${left},${y} M385,${sourceY}L${right},${y}`} stroke={C.muted} strokeOpacity={0.55} strokeDasharray="4 4" fill="none" />;
    })}
    {[73, 407].map((x) => <g key={x}>
      <line x1={x - 22} x2={x + 22} y1={aoY(false)} y2={aoY(false)} stroke={C.muted} strokeWidth={2} />
      <text x={x} y={aoY(false) + 21} fill={C.muted} textAnchor="middle" style={diagramText}>{firstPeriod ? "1s" : "2s"}</text>
      {!firstPeriod ? <>
        <path d={`M${x - 22},${aoY(true)}h12 m4,0h12 m4,0h12`} stroke={C.muted} strokeWidth={2} />
        <text x={x} y={aoY(true) + 21} fill={C.muted} textAnchor="middle" style={diagramText}>2p</text>
      </> : null}
    </g>)}
    {model.levels.map((level, i) => {
      const y = levelY(i), selected = family === level.family;
      const isSomo = model.frontier.somo === level.family;
      const isHomo = model.frontier.homo === level.family;
      const isLumo = model.frontier.lumo === level.family;
      const splitPair = isSomo && isLumo;
      const color = selected ? C.accent : C.ink;
      const occupancy = level.orbitals.length === 2 ? t(`（两个简并轨道各 ${level.orbitals[0].electrons}、${level.orbitals[1].electrons} 个）`, ` (${level.orbitals[0].electrons} and ${level.orbitals[1].electrons} in the degenerate pair)`) : "";
      const frontierTags = [isSomo ? "SOMO" : isHomo ? "HOMO" : null, isLumo ? "LUMO" : null].filter(Boolean).join(" · ");
      const label = model.status === "exceeds-model" ? level.label
        : `${level.label} · ${level.electrons} ${t("个电子", "electrons")}${occupancy}${frontierTags ? ` · ${frontierTags}` : ""}`;
      return <g key={level.family} className="primoria-orbital-level" role="button" tabIndex={0} aria-label={label} aria-pressed={selected}
        onClick={() => onSelect(level.family)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(level.family); } }}
        style={{ cursor: "pointer" }}>
        <rect x={126} y={y - 30} width={228} height={45} rx={7} fill={selected ? C.accentSoft : C.surface} fillOpacity={selected ? 0.88 : 0} stroke="none" />
        {level.orbitals.map(({ id, spins, electrons }, orbitalIndex) => {
          const pair = level.orbitals.length === 2;
          const x = pair ? 217 + orbitalIndex * 46 : 240;
          const width = pair ? 19 : 25;
          return <g key={id}>
            <line x1={x - width} x2={x + width} y1={y} y2={y} stroke={color} strokeWidth={2.5} strokeLinecap="round" />
            {spins.map((spin, j) => {
              const sx = x + (j === 0 ? -6 : 6);
              const arrow = spin === "up" ? `M${sx},${y - 6}v-17l-4,5` : `M${sx},${y - 23}v17l4,-5`;
              return <path key={spin} d={arrow} stroke={spin === "up" ? C.series2 : C.series1} strokeWidth={2} strokeLinecap="round" fill="none" />;
            })}
            {splitPair ? <text x={x} y={y + 14} textAnchor="middle" fill={electrons === 1 ? C.series2 : C.series3} style={{ ...diagramText, fontSize: 10, strokeWidth: 3 }}>
              {electrons === 1 ? "SOMO" : "LUMO"}
            </text> : null}
          </g>;
        })}
        <text x={292} y={y + 5} fill={color} style={diagramText} fontWeight={selected ? 700 : 500}>{level.label}</text>
        {splitPair ? null : isHomo ? <text x={188} y={isSomo ? y : y + 4} textAnchor="end" fill={C.series2} style={{ ...diagramText, fontSize: 14 }}>
          {isSomo ? <>SOMO<tspan x={188} dy={12} style={{ fontSize: 11 }}>{t("（半满）", " (singly occupied)")}</tspan></> : "HOMO"}
        </text> : isLumo ? <text x={188} y={y + 4} textAnchor="end" fill={C.series3} style={{ ...diagramText, fontSize: 14 }}>LUMO</text> : null}
      </g>;
    })}
  </svg>;
}

function MolecularOrbitalView({ geometry }: { geometry: ReturnType<typeof getMolecularOrbitalGeometry> }) {
  const t = useSceneLocale();
  const [camera, setCamera] = useState(initialCamera);
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const projection = projectMolecularOrbital(geometry, camera.yaw * Math.PI / 180, camera.pitch * Math.PI / 180);
  const scale = 62 * (projection.status === "ok" ? projection.fit : 1);
  const screenX = (x: number) => 188 + x * scale;
  const screenY = (y: number) => 130 - y * scale;
  const rotate = (yaw: number, pitch: number) => setCamera((c) => ({ yaw: cameraAngle(c.yaw + yaw), pitch: cameraAngle(c.pitch + pitch) }));

  return <div style={{ minWidth: 0 }}>
    <svg viewBox="0 0 376 260" role="img" aria-label={`${geometry.label} · ${t("可旋转轨道示意", "Rotatable orbital schematic")}`} style={{ width: "100%", display: "block", touchAction: "none", cursor: "grab" }}
      onPointerDown={(e) => {
        if (e.button !== 0 || pointer.current) return;
        pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onLostPointerCapture={() => { pointer.current = null; }}
      onPointerUp={(e) => { if (pointer.current?.id === e.pointerId) pointer.current = null; }}
      onPointerCancel={(e) => { if (pointer.current?.id === e.pointerId) pointer.current = null; }}
      onPointerMove={(e) => {
        if (pointer.current?.id !== e.pointerId || e.buttons === 0) return;
        const dx = e.clientX - pointer.current.x, dy = e.clientY - pointer.current.y;
        pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        rotate(dx * 0.6, dy * 0.6);
      }}>
      {projection.status === "ok" ? <>
        {projection.lobes.map(({ x, y, rx, ry, angle, phase }, i) => {
          const color = phase === 1 ? C.series2 : C.series1;
          return <ellipse key={i} cx={screenX(x)} cy={screenY(y)} rx={rx * scale} ry={ry * scale}
            transform={`rotate(${-angle * 180 / Math.PI} ${screenX(x)} ${screenY(y)})`} fill={color} fillOpacity={0.26} stroke={color} strokeWidth={1.8} />;
        })}
        {projection.planes.map((plane, i) => <polygon key={i} points={plane.map(({ x, y }) => `${screenX(x)},${screenY(y)}`).join(" ")} stroke={C.muted} strokeWidth={1.4} strokeDasharray="5 4" fill="none" />)}
        {projection.nuclei.map(({ x, y }, i) => <circle key={i} cx={screenX(x)} cy={screenY(y)} r={4.5} fill={C.ink} stroke={C.surface} strokeWidth={1.5} />)}
      </> : null}
    </svg>
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", color: C.muted, fontSize: 12 }}>
      <span style={{ color: C.series2 }}>{t("+ 相位", "+ phase")}</span>
      {geometry.lobes.some(({ phase }) => phase === -1) ? <span style={{ color: C.series1 }}>{t("− 相位", "− phase")}</span> : null}
      <span>{t("● 原子核", "● Nuclei")}</span>
      {geometry.nodalPlanes.length > 0 ? <span>{t("虚线 · 节面", "Dashed · nodal plane")}</span> : null}
    </div>
    {geometry.status === "unavailable" ? <p role="status" style={noteStyle}>{t("此分子只绘制 1s 轨道，当前改为显示 σ1s。", "Only 1s orbitals are shown for this molecule. Displaying σ1s instead.")}</p> : null}
    {geometry.family.startsWith("pi-") ? <p style={noteStyle}>{t("仅绘制简并 π 轨道中的一个，另一个绕核间轴旋转 90° 即可得到。", "One member of the degenerate π pair is shown. Rotate it 90° about the internuclear axis to get the other.")}</p> : null}
    {projection.status === "invalid-projection" ? <p role="status" style={noteStyle}>{t("当前视角无法投影，请重置视角。", "This view cannot be projected. Reset the view.")}</p> : null}
    {projection.status === "ok" && projection.fit < 1 ? <p style={noteStyle}>{t("图形已等比缩小以完整显示。", "The schematic was uniformly scaled to fit.")}</p> : null}
    <div role="group" aria-label={t("轨道视角", "Orbital camera")} style={{ display: "grid", gap: 8, marginTop: 12 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        <button type="button" style={cameraButton} onClick={() => rotate(-18, 0)}>{t("向左旋转", "Rotate left")}</button>
        <button type="button" style={cameraButton} onClick={() => rotate(18, 0)}>{t("向右旋转", "Rotate right")}</button>
        <button type="button" style={cameraButton} onClick={() => rotate(0, 18)}>{t("改变俯仰", "Tilt view")}</button>
        <button type="button" style={cameraButton} onClick={() => setCamera(initialCamera)}>{t("重置视角", "Reset view")}</button>
      </div>
      <SliderRow label={t("水平视角", "Yaw")} min={-180} max={180} step={1} value={camera.yaw} unit="°" onChange={(yaw) => setCamera((c) => ({ ...c, yaw }))} />
    </div>
  </div>;
}

export function MolecularOrbitalsWidget({ config, onChange }: { config: MolecularOrbitalsConfig; onChange: (next: MolecularOrbitalsConfig) => void }) {
  const t = useSceneLocale();
  const model = computeMolecularOrbitals(config);
  const geometry = getMolecularOrbitalGeometry(config);
  const select = (selectedOrbital: MolecularOrbitalsConfig["selectedOrbital"]) => onChange({ ...config, selectedOrbital });
  const orbitalOptions = model.levels.map(({ family, label }) => [family, label] as const);
  const magnetism = model.magnetism === "paramagnetic" ? t("顺磁性", "Paramagnetic") : model.magnetism === "diamagnetic" ? t("抗磁性", "Diamagnetic") : "—";

  return <SceneFrame id="chem.molecular-orbitals" title={t("分子轨道能级图", "Molecular orbital diagram")}
    description={t("选择分子和电荷，比较电子如何占据能级。选中能级后可拖动轨道示意图观察相位与节面。", "Compare how electrons occupy the levels as you change the molecule and charge. Select a level and drag its orbital schematic to inspect phases and nodes.")}
    readouts={[
      { label: t("总电子数", "Total electrons"), value: model.totalElectrons },
      { label: t("价电子数", "Valence electrons"), value: model.valenceElectrons },
      { label: t("键级", "Bond order"), value: model.bondOrder ?? "—" },
      { label: t("未成对电子", "Unpaired electrons"), value: model.unpaired ?? "—" },
      { label: t("磁性", "Magnetism"), value: magnetism },
    ]}
    controls={<>
      <SegmentedControl label={t("分子", "Molecule")} value={config.molecule} options={moleculeOptions} onChange={(molecule) => onChange({ ...config, molecule })} />
      <SegmentedControl label={t("电荷", "Charge")} value={String(config.charge)} options={chargeOptions} onChange={(charge) => onChange({ ...config, charge: Number(charge) })} />
      <SegmentedControl label={t("观察轨道 · 能量由低到高", "Orbital to inspect · low to high energy")} value={geometry.family} options={orbitalOptions} onChange={select} />
    </>}
    explanation={<>
      {t("定性 LCAO 模型用原子轨道的线性组合构成分子轨道。按能量从低到高填充，每个轨道最多容纳两个自旋相反的电子。简并 π 轨道先各填一个同向自旋的电子，再配对。键级 =（成键电子数 − 反键电子数）÷ 2。", "In this qualitative LCAO model, molecular orbitals are linear combinations of atomic orbitals. Fill from lowest to highest energy, with at most two electrons of opposite spin in each orbital. Degenerate π orbitals each receive one electron of parallel spin before pairing. Bond order = (bonding electrons − antibonding electrons) ÷ 2.")}
      <p style={{ margin: "6px 0 0" }}>{t("能级间距、轨道瓣形及核附近的平面节面均为示意。正负号表示波函数相位，电子密度需另行计算。价电子填入图中能级。HOMO 是图中最高已占据能级，含单占轨道时标为 SOMO。LUMO 是能量最低的空轨道。简并 π 组只占一个成员时，空着的另一成员就是 LUMO，与 SOMO 处在同一能级。", "Level spacing, orbital lobes, and the planar nodes near the nuclei are schematic. Signs indicate wavefunction phase. Electron density requires a separate calculation. Valence electrons fill the displayed levels. HOMO is the highest occupied level, labeled SOMO if it contains a singly occupied orbital. LUMO is the lowest empty orbital. When only one member of a degenerate π pair is occupied, the empty member is the LUMO and shares the SOMO level.")}</p>
      {model.period === 2 ? <p style={{ margin: "6px 0 0" }}>{t("Li₂ 至 N₂ 的 s–p 混合使 π2p 低于 σ2p。O₂ 至 Ne₂ 的顺序相反。本图中各离子沿用对应中性分子的能级顺序。", "For Li₂ through N₂, s–p mixing places π2p below σ2p. The order reverses for O₂ through Ne₂. Ions use the same ordering as their neutral counterparts.")}</p> : null}
      {config.molecule === "O2" ? <p style={{ margin: "6px 0 0", fontWeight: 650 }}>{t("中性 O₂ 的路易斯结构将所有电子画成对，由此会预测抗磁性。分子轨道模型在两个简并 π*2p 轨道上各放一个未成对电子，预测顺磁性。实验中可见液氧吸附在强磁铁的磁极之间。O₂ 加一个电子形成 O₂⁻ 时，新电子先在 SOMO（π*2p）中与一个电子配对，之后才会填到 σ*2p。", "The Lewis structure of neutral O₂ pairs all electrons and would predict diamagnetism. The MO model predicts paramagnetism from two unpaired electrons, one in each π*2p orbital. Liquid oxygen visibly clings between the poles of a strong magnet. When O₂ gains an electron to form O₂⁻, the electron pairs in the π*2p SOMO before σ*2p starts to fill.")}</p> : null}
    </>}>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", gap: "16px 20px", padding: "8px 18px 16px" }}>
      <div style={{ minWidth: 0 }}>
        <MolecularEnergyDiagram config={config} model={model} family={geometry.family} onSelect={select} />
        <p style={noteStyle}>{t("虚线连接来源原子轨道。能级间距不按比例。", "Dashed lines connect the contributing atomic orbitals. Energy spacing is schematic.")}</p>
        {model.coreElectrons ? <p style={noteStyle}>{t("KK 闭壳层（σ1s）²（σ*1s）² 共 4 个电子，省略于图中，对键级的贡献相抵。", "The four KK core electrons in (σ1s)² (σ*1s)² are omitted. Their contributions to bond order cancel.")}</p> : null}
        {model.configuration ? <p style={{ ...noteStyle, color: C.ink }}><b>{t("电子组态", "Configuration")}</b> {model.configuration}</p> : null}
        {model.status === "no-electrons" ? <p role="status" style={noteStyle}>{t("当前离子的总电子数为零。", "This ion has zero total electrons.")}</p> : null}
        {model.status === "ok" && model.valenceElectrons === 0 ? <p style={noteStyle}>{t("当前离子仅有 4 个 KK 核心电子，图中的价电子能级均为空。", "This ion retains its four KK core electrons. The displayed valence levels are empty.")}</p> : null}
        {model.status === "exceeds-model" ? <p role="status" style={noteStyle}>{t(`价电子数超过图中容量（${model.capacity}），因此不填充任何能级。`, `The valence electron count exceeds the displayed capacity (${model.capacity}), so no levels are filled.`)}</p> : null}
        {model.status === "ok" && model.frontier.lumo === null ? <p style={noteStyle}>{t("图中每个轨道都有电子占据，因此图中没有 LUMO。", "Every displayed orbital is occupied, so none of them is the LUMO.")}</p> : null}
        {model.unbound ? <p style={noteStyle}>{config.molecule === "Be2" && config.charge === 0
          ? t("简化模型给出 Be₂ 键级为 0。实验中观察到极弱的结合。", "The simple model gives Be₂ a bond order of zero. Experiments detect very weak binding.")
          : t("键级 ≤ 0，简化模型预测无稳定共价键。", "At bond order ≤ 0, the model predicts no stable covalent bond.")}</p> : null}
      </div>
      <MolecularOrbitalView geometry={geometry} />
      <div style={{ gridColumn: "1 / -1" }}>
        <div style={{ color: C.muted, fontSize: 12 }}>{t("不同电荷下的键级", "Bond order by charge")}</div>
        <ul style={{ display: "flex", flexWrap: "wrap", listStyle: "none", gap: 6, margin: "6px 0 0", padding: 0 }}>
          {model.chargeSeries.map(({ charge, bondOrder }) => {
            const current = charge === config.charge;
            return <li key={charge} aria-current={current ? "true" : undefined} style={{ fontSize: 12, border: `1px solid ${current ? C.accent : C.line}`, background: current ? C.accentSoft : C.surface, color: current ? C.accent : C.muted, padding: "3px 9px", borderRadius: 999 }}>
              {chargeLabels[charge + 2]} → <b>{bondOrder}</b>
            </li>;
          })}
        </ul>
      </div>
    </div>
  </SceneFrame>;
}
