"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  ascendingInsertionOrder, balancedInsertionOrder, BinarySearchTreePatchSchema,
  BST_MAX_KEY, BST_MAX_VALUES, BST_MIN_KEY, bstSnapshot, buildBstTrace,
  projectBstLayout, searchBst, traverseBst, type BinarySearchTreeConfig,
} from "@/lib/interactive/components/binary-search-tree";
import { WIDGET_COLORS as C } from "./palette";
import { SegmentedControl, SliderRow } from "./primitives/controls";
import { SceneFrame, useSceneLocale } from "./primitives/scene-frame";
import { ScenePlaybackControls, useScenePlayback } from "./primitives/scene-playback";

const buttonStyle = {
  border: `1px solid ${C.line}`, borderRadius: 6, padding: "6px 10px", font: "inherit",
  fontSize: 12, color: C.ink, background: C.surface,
};
const rowStyle = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
const labelStyle = { fontSize: 12, color: C.muted };

const FINAL_STEP = Number.POSITIVE_INFINITY;

export function BinarySearchTreeWidget({ config, onChange }: { config: BinarySearchTreeConfig; onChange: (next: BinarySearchTreeConfig) => void }) {
  const t = useSceneLocale();
  const sceneRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");
  const [invalidDraft, setInvalidDraft] = useState(false);
  const { values, operation, searchKey, traversal } = config;
  const sequence = values.join(",");
  const [cursor, setCursor] = useState({ sequence, operation, index: FINAL_STEP });
  const trace = useMemo(() => buildBstTrace(values), [values]);
  const playback = useScenePlayback(sceneRef, trace.steps.length * 0.6);
  const resetForConfig = useEffectEvent(playback.reset);
  useEffect(() => { resetForConfig(); }, [sequence, operation]);

  const inserting = operation === "insert";
  const lastStep = trace.steps.length - 1;
  const cursorMatches = cursor.sequence === sequence && cursor.operation === operation;
  if (!cursorMatches) setCursor({ sequence, operation, index: FINAL_STEP });
  const stepIndex = !inserting || !cursorMatches ? lastStep : playback.fraction === null
    ? Math.min(lastStep, cursor.index) : Math.min(lastStep, Math.floor(playback.fraction * trace.steps.length));
  const snapshot = bstSnapshot(trace, stepIndex);
  const search = inserting ? null : searchBst(trace, searchKey);
  const diagram = projectBstLayout(trace, snapshot, search?.terminalBranch);
  const { emptyBranch } = diagram;
  const path = search?.path ?? snapshot.path;
  const highlighted = new Set(path);
  const activeNode = path.at(-1);
  const visits = traverseBst(snapshot, traversal);
  const step = snapshot.step;
  const full = values.length === BST_MAX_VALUES;

  function moveTo(index: number) {
    playback.reset();
    setCursor({ sequence, operation, index });
  }
  function changeValues(nextValues: number[], index = FINAL_STEP) {
    playback.reset();
    setCursor({ sequence: nextValues.join(","), operation: "insert", index });
    onChange({ ...config, values: nextValues, operation: "insert" });
  }

  let stepMessage = t("等待插入根节点。", "Ready to place the root.");
  if (trace.status === "invalid-values") {
    stepMessage = t("插入序列须包含 1–15 个 1–99 的整数。", "Use a sequence of 1–15 integer keys in the range 1–99.");
  } else if (search?.status === "invalid-key") {
    stepMessage = t("查找键须为 1–99 的整数。", "The search key must be an integer from 1 to 99.");
  } else if (search) {
    stepMessage = search.found
      ? t(`找到键 ${searchKey}，比较 ${search.comparisons} 次。`, `Found key ${searchKey} in ${search.comparisons} comparisons.`)
      : t(`沿高亮路径走到空分支，未找到键 ${searchKey}，比较 ${search.comparisons} 次。`, `The highlighted path ends at an empty branch. Key ${searchKey} was not found after ${search.comparisons} comparisons.`);
  } else if (step?.kind === "compare") {
    const compared = trace.nodes[step.nodeId].key;
    if (step.direction === "left") {
      stepMessage = t(`待插入 ${step.key} < 节点 ${compared}，向左。`, `Inserting ${step.key} < node ${compared}, go left.`);
    } else if (step.direction === "right") {
      stepMessage = t(`待插入 ${step.key} > 节点 ${compared}，向右。`, `Inserting ${step.key} > node ${compared}, go right.`);
    } else {
      stepMessage = t(`待插入 ${step.key} = 节点 ${compared}，两键相等。`, `Inserting ${step.key} = node ${compared}, the keys match.`);
    }
  } else if (step?.kind === "duplicate") {
    stepMessage = t(`${step.key} 已存在，忽略这个重复键。`, `${step.key} already exists. Skip the duplicate.`);
  } else if (step?.kind === "place") {
    const parent = step.parentId === null ? null : trace.nodes[step.parentId].key;
    stepMessage = step.side === "root"
      ? t(`把 ${step.key} 放在根节点。`, `Place ${step.key} at the root.`)
      : step.side === "left"
        ? t(`把 ${step.key} 放在 ${parent} 的左子节点。`, `Place ${step.key} as the left child of ${parent}.`)
        : t(`把 ${step.key} 放在 ${parent} 的右子节点。`, `Place ${step.key} as the right child of ${parent}.`);
  }

  return <div ref={sceneRef}><SceneFrame
    id="cs.binary-search-tree"
    title={t("二叉搜索树", "Binary search tree")}
    description={t("跟随每次比较走向左或右子树。用同一组键试试不同的插入顺序，再比较树高。", "Follow each comparison into the left or right subtree. Try different insertion orders for the same keys and compare the tree heights.")}
    readouts={[
      { label: t("节点数", "Nodes"), value: snapshot.nodeCount },
      { label: t("高度（按边数，单节点 = 0）", "Height (edges; single node = 0)"), value: snapshot.height },
      { label: t("最小高度", "Minimum height"), value: snapshot.minHeight, unit: t("条边", "edges") },
      { label: t("平均深度", "Mean depth"), value: snapshot.averageDepth.toFixed(2), unit: t("条边", "edges") },
      search
        ? { label: t("查找比较次数", "Search comparisons"), value: search.comparisons }
        : { label: t("本次 / 累计比较", "Current / cumulative comparisons"), value: `${snapshot.insertionComparisons} / ${snapshot.comparisons}` },
    ]}
    controls={<>
      <SegmentedControl label={t("遍历方式", "Traversal")} value={traversal} options={[
        ["none", t("隐藏", "Hide")], ["inorder", t("中序", "In-order")],
        ["preorder", t("前序", "Pre-order")], ["postorder", t("后序", "Post-order")],
      ]} onChange={(next) => onChange({ ...config, traversal: next })} />
      <form noValidate onSubmit={(event) => {
        event.preventDefault();
        if (full) return;
        const key = Number(draft);
        if (!BinarySearchTreePatchSchema.safeParse({ searchKey: key }).success) {
          setInvalidDraft(true);
          return;
        }
        changeValues([...values, key], trace.steps.length);
        setDraft("");
        setInvalidDraft(false);
      }} style={rowStyle}>
        <label style={rowStyle}>
          <span style={labelStyle}>{t("新键", "New key")}</span>
          <input type="number" min={BST_MIN_KEY} max={BST_MAX_KEY} step={1} value={draft}
            onChange={(event) => { setDraft(event.target.value); setInvalidDraft(false); }}
            aria-invalid={invalidDraft} disabled={full}
            style={{ ...buttonStyle, width: 75 }} />
        </label>
        <button type="submit" style={buttonStyle} disabled={full}>{t("插入", "Insert key")}</button>
        {invalidDraft && !full ? <span role="alert" style={{ ...labelStyle, color: C.warn }}>{t("请输入 1–99 的整数。", "Enter an integer from 1 to 99.")}</span> : null}
        {full ? <span style={labelStyle}>{t("序列已达到 15 项。", "The sequence has reached 15 entries.")}</span> : null}
      </form>
      <div style={rowStyle}>
        <button type="button" style={buttonStyle} disabled={values.length <= 1} onClick={() => changeValues(values.slice(0, -1))}>{t("撤销最后一个", "Undo last entry")}</button>
        <button type="button" style={buttonStyle} onClick={() => changeValues(ascendingInsertionOrder(values))}>{t("升序插入（同一组键）", "Ascending order (same keys)")}</button>
        <button type="button" style={buttonStyle} onClick={() => changeValues(balancedInsertionOrder(values))}>{t("平衡插入顺序", "Balanced insertion order")}</button>
      </div>
    </>}
    explanation={t("每个节点都满足：左子树所有键 < 节点 < 右子树所有键。等值比较计一次，下一步跳过重复键。模型没有自平衡旋转。若不同键的插入顺序等可能，平均树高为 O(log n)。若形成高度为 n − 1 的链，树高及最坏查找代价都是 O(n)。节点按中序分配横向位置，间距仅为示意。", "For every node, all keys in its left subtree are smaller and all keys in its right subtree are larger. Equality counts as one comparison. The next step skips the duplicate key. The model uses no balancing rotations. With equally likely insertion orders of distinct keys, expected height is O(log n). In a chain of height n − 1, height and worst-case search cost are O(n). Horizontal slots follow in-order rank and distances are schematic.")}
  >
    <div style={{ display: "grid", gap: 10, padding: "8px 18px 0" }}>
      <div style={labelStyle}>{t("插入顺序", "Insertion order")} · {values.join(" → ")}</div>
      <SegmentedControl label={t("操作", "Operation")} value={operation} options={[
        ["insert", t("逐步插入", "Step through insertion")], ["search", t("查找", "Search")],
      ]} onChange={(next) => {
        if (next === operation) return;
        playback.reset();
        onChange({ ...config, operation: next });
      }} />
      {inserting ? <>
        <div style={rowStyle}>
          <button type="button" style={buttonStyle} disabled={stepIndex <= 0} onClick={() => moveTo(stepIndex - 1)}>{t("上一步", "Previous step")}</button>
          <button type="button" style={buttonStyle} disabled={stepIndex >= lastStep} onClick={() => moveTo(stepIndex + 1)}>{t("下一步", "Next step")}</button>
          <button type="button" style={buttonStyle} disabled={stepIndex >= lastStep} onClick={() => moveTo(lastStep)}>{t("跳到最终树", "Jump to final tree")}</button>
          <ScenePlaybackControls playback={playback} initialFraction={lastStep <= 0 || stepIndex === lastStep ? 0 : (stepIndex + 0.5) / trace.steps.length} disabled={lastStep <= 0} />
        </div>
        {lastStep > 0 ? <SliderRow label={t("插入步骤", "Insertion step")} min={1} max={trace.steps.length} step={1} value={stepIndex + 1} onChange={(next) => moveTo(next - 1)} /> : null}
      </> : <SliderRow label={t("查找键", "Search key")} min={BST_MIN_KEY} max={BST_MAX_KEY} step={1} value={searchKey} onChange={(next) => onChange({ ...config, searchKey: next })} />}
      <div aria-live={playback.playing ? "off" : "polite"} style={{ ...labelStyle, color: C.ink }}>{stepMessage}</div>
      {trace.duplicates > 0 ? <div style={labelStyle}>{t("完整序列跳过的重复键", "Duplicates skipped in the full sequence")} · {trace.duplicates}</div> : null}
    </div>
    <svg viewBox={`0 0 ${diagram.width} ${diagram.height}`} role="img"
      aria-label={t("二叉搜索树及高亮路径", "Binary search tree and highlighted path")} style={{ display: "block", width: "100%" }}>
      {snapshot.nodes.map(({ id, parent }) => {
        if (parent === null) return null;
        const from = diagram.points[parent], to = diagram.points[id];
        const onPath = highlighted.has(id) && highlighted.has(parent);
        return <line key={id} x1={from.x} y1={from.y} x2={to.x} y2={to.y}
          stroke={onPath ? C.series2 : C.muted} strokeWidth={onPath ? 4 : 1.5} />;
      })}
      {emptyBranch ? <g>
        <line x1={emptyBranch.from.x} y1={emptyBranch.from.y} x2={emptyBranch.to.x} y2={emptyBranch.to.y}
          stroke={C.warn} strokeWidth={2.5} strokeDasharray="5 4" />
        <text x={emptyBranch.to.x} y={emptyBranch.labelY} textAnchor="middle" fontSize={18} fill={C.warn}>{t("空", "Empty")}</text>
      </g> : null}
      {snapshot.nodes.map(({ id, key }) => {
        const { x, y } = diagram.points[id];
        const active = id === activeNode;
        const placed = active && !search && step?.kind === "place";
        const tone = placed || (active && search?.found) ? C.accent
          : active && (step?.kind === "duplicate" || search?.status === "not-found") ? C.warn
            : highlighted.has(id) ? C.series2 : C.muted;
        return <g key={id}>
          <circle cx={x} cy={y} r={diagram.radius} fill={active ? tone : C.surface} stroke={tone}
            strokeWidth={placed ? 3 : 2} />
          <text x={x} y={y} dominantBaseline="central" textAnchor="middle" fontSize={20}
            fontWeight={650} fill={active ? C.surface : C.ink}>{key}</text>
        </g>;
      })}
    </svg>
    {traversal !== "none" ? <div style={{ display: "grid", gap: 6, padding: "0 18px 12px" }}>
      <ol aria-label={t("遍历访问顺序", "Traversal visit order")} role="list" style={{ ...rowStyle, margin: 0, padding: 0, listStyle: "none" }}>
        {visits.map((key) => <li key={key} style={{ ...labelStyle, color: C.ink, background: C.chipBg, borderRadius: 999, padding: "3px 8px" }}>{key}</li>)}
      </ol>
      <div style={labelStyle}>{t("中序遍历 = 从小到大，按中序重新插入会退化成链。按前序重新插入会重建同一棵树。", "In-order traversal visits keys from smallest to largest. Reinserting in that order forms a chain. Reinserting in pre-order rebuilds the same tree.")}</div>
    </div> : null}
  </SceneFrame></div>;
}
