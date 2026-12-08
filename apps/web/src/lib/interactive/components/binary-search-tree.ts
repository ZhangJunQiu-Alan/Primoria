import { z } from "zod";
import type { ImplementedComponent } from "./types";

export const BST_MIN_KEY = 1;
export const BST_MAX_KEY = 99;
export const BST_MAX_VALUES = 15;

const keySchema = z.number().int().min(BST_MIN_KEY).max(BST_MAX_KEY);
const fields = {
  values: z.array(keySchema).min(1).max(BST_MAX_VALUES),
  operation: z.enum(["insert", "search"]),
  searchKey: keySchema,
  traversal: z.enum(["none", "inorder", "preorder", "postorder"]),
};
export const BinarySearchTreeConfigSchema = z.object({
  values: fields.values.default([50, 30, 70, 20, 40, 60, 80]),
  operation: fields.operation.default("insert"),
  searchKey: fields.searchKey.default(60),
  traversal: fields.traversal.default("inorder"),
}).strict();
export const BinarySearchTreePatchSchema = z.object(fields).partial().strict();
export type BinarySearchTreeConfig = z.infer<typeof BinarySearchTreeConfigSchema>;
export const DEFAULT_BINARY_SEARCH_TREE_CONFIG = BinarySearchTreeConfigSchema.parse({});

type Side = "left" | "right";
type Direction = Side | "equal";
type TerminalBranch = { parentId: number; side: Side };
type BstNode = {
  id: number;
  key: number;
  left: number | null;
  right: number | null;
  parent: number | null;
  depth: number;
  insertedAt: number;
};
type BstStep =
  | { kind: "compare"; key: number; nodeId: number; direction: Direction }
  | { kind: "place"; key: number; nodeId: number; parentId: number | null; side: Side | "root" }
  | { kind: "duplicate"; key: number; nodeId: number };

function walkBst(nodes: readonly BstNode[], rootId: number | null, key: number) {
  const visits: { nodeId: number; direction: Direction }[] = [];
  let nodeId = rootId;
  while (nodeId !== null) {
    const node: BstNode = nodes[nodeId];
    const direction = key === node.key ? "equal" : key < node.key ? "left" : "right";
    visits.push({ nodeId, direction });
    if (direction === "equal") break;
    nodeId = node[direction];
  }
  return visits;
}

function measureBst(nodes: readonly BstNode[]) {
  const nodeCount = nodes.length;
  return {
    nodeCount,
    height: Math.max(-1, ...nodes.map((node) => node.depth)),
    minHeight: Math.ceil(Math.log2(nodeCount + 1)) - 1,
    averageDepth: nodeCount === 0 ? 0 : nodes.reduce((sum, node) => sum + node.depth, 0) / nodeCount,
  };
}

export function buildBstTrace(values: readonly number[]) {
  const nodes: BstNode[] = [];
  const steps: BstStep[] = [];
  let rootId: number | null = null, comparisons = 0, duplicates = 0;
  const status = values.length === 0 ? "empty" : fields.values.safeParse(values).success ? "ok" : "invalid-values";

  if (status === "ok") for (const key of values) {
    const visits = walkBst(nodes, rootId, key);
    comparisons += visits.length;
    for (const { nodeId, direction } of visits) {
      steps.push({ kind: "compare", key, nodeId, direction });
    }

    const lastVisit = visits.at(-1);
    if (lastVisit?.direction === "equal") {
      steps.push({ kind: "duplicate", key, nodeId: lastVisit.nodeId });
      duplicates += 1;
      continue;
    }
    const id = nodes.length;
    const parent = lastVisit ? nodes[lastVisit.nodeId] : null;
    const side = lastVisit?.direction ?? "root";
    const parentId = parent?.id ?? null;
    nodes.push({ id, key, left: null, right: null, parent: parentId, depth: parent ? parent.depth + 1 : 0, insertedAt: steps.length });
    if (parent && side !== "root") parent[side] = id;
    else rootId = id;
    steps.push({ kind: "place", key, nodeId: id, parentId, side });
  }
  return { status, nodes, rootId, steps, ...measureBst(nodes), comparisons, duplicates };
}

type BstTrace = ReturnType<typeof buildBstTrace>;

export function bstSnapshot(trace: BstTrace, stepIndex: number) {
  const index = Number.isFinite(stepIndex) ? Math.max(-1, Math.min(Math.trunc(stepIndex), trace.steps.length - 1)) : -1;
  const step = trace.steps[index] ?? null;
  const nodes = trace.nodes.filter((node) => node.insertedAt <= index).map((node, _, visible) => ({
    ...node,
    left: node.left !== null && node.left < visible.length ? node.left : null,
    right: node.right !== null && node.right < visible.length ? node.right : null,
  }));
  let start = index;
  while (start > 0 && trace.steps[start - 1].kind === "compare") start -= 1;
  const path = step ? trace.steps.slice(start, index + 1).filter(({ kind }) => kind !== "duplicate").map(({ nodeId }) => nodeId) : [];
  const insertionComparisons = step ? path.length - Number(step.kind === "place") : 0;
  const comparisons = trace.steps.slice(0, index + 1).filter(({ kind }) => kind === "compare").length;
  return { nodes, rootId: nodes.length ? trace.rootId : null, step, stepIndex: index, path, insertionComparisons, comparisons, ...measureBst(nodes) };
}

export function searchBst(trace: BstTrace, key: number) {
  if (trace.status === "invalid-values") return { status: "invalid-values", path: [], found: false, comparisons: 0, terminalBranch: null } as const;
  if (!keySchema.safeParse(key).success) return { status: "invalid-key", path: [], found: false, comparisons: 0, terminalBranch: null } as const;
  const visits = walkBst(trace.nodes, trace.rootId, key);
  const lastVisit = visits.at(-1);
  const found = lastVisit?.direction === "equal";
  const terminalBranch: TerminalBranch | null = lastVisit && lastVisit.direction !== "equal"
    ? { parentId: lastVisit.nodeId, side: lastVisit.direction }
    : null;
  return { status: found ? "found" : "not-found", path: visits.map(({ nodeId }) => nodeId), found, comparisons: visits.length, terminalBranch } as const;
}

function traversalNodes(tree: Pick<BstTrace, "nodes" | "rootId">, order: BinarySearchTreeConfig["traversal"]) {
  const result: BstNode[] = [];
  const visit = (id: number | null) => {
    if (id === null) return;
    const node = tree.nodes[id];
    if (order === "preorder") result.push(node);
    visit(node.left);
    if (order === "inorder") result.push(node);
    visit(node.right);
    if (order === "postorder") result.push(node);
  };
  if (order !== "none") visit(tree.rootId);
  return result;
}

export function traverseBst(trace: Pick<BstTrace, "nodes" | "rootId">, order: BinarySearchTreeConfig["traversal"]) {
  return traversalNodes(trace, order).map(({ key }) => key);
}

export function ascendingInsertionOrder(keys: readonly number[]) {
  return [...new Set(keys)].sort((a, b) => a - b);
}

export function balancedInsertionOrder(keys: readonly number[]) {
  const sorted = ascendingInsertionOrder(keys);
  const result: number[] = [];
  const visit = (first: number, last: number) => {
    if (first > last) return;
    const median = Math.floor((first + last) / 2);
    result.push(sorted[median]);
    visit(first, median - 1);
    visit(median + 1, last);
  };
  visit(0, sorted.length - 1);
  return result;
}

export function layoutBst(trace: BstTrace) {
  const points: { x: number; y: number }[] = [];
  traversalNodes(trace, "inorder").forEach(({ id, depth }, rank) => { points[id] = { x: rank, y: depth }; });
  return points;
}

export function projectBstLayout(trace: BstTrace, snapshot: Pick<ReturnType<typeof bstSnapshot>, "nodes" | "height">, terminalBranch?: TerminalBranch | null) {
  const width = 680, radius = 17, ranks = layoutBst(trace);
  const halfSpan = (trace.nodeCount - 1) / 2;
  const spacing = Math.min(88, 552 / Math.max(1, trace.nodeCount - 1));
  const levelSpacing = 44, top = 26;
  const points = snapshot.nodes.map(({ id }) => ({
    x: width / 2 + (ranks[id].x - halfSpan) * spacing,
    y: top + ranks[id].y * levelSpacing,
  }));
  const parent = terminalBranch ? points[terminalBranch.parentId] : null;
  const emptyBranch = terminalBranch && parent ? {
    from: parent,
    to: { x: parent.x + (terminalBranch.side === "left" ? -26 : 26), y: parent.y + 32 },
    labelY: parent.y + 53,
  } : null;
  return {
    width,
    height: Math.max(76, 2 * top + snapshot.height * levelSpacing, emptyBranch ? emptyBranch.labelY + 16 : 0),
    radius,
    points,
    emptyBranch,
  };
}

export const binarySearchTreeComponent: ImplementedComponent = {
  implemented: true, componentId: "cs.binary-search-tree", name: "二叉搜索树",
  catalogDescription: "逐步插入与查找键、树高与遍历顺序",
  configSchema: BinarySearchTreeConfigSchema, patchSchema: BinarySearchTreePatchSchema,
  schemaDoc: `cs.binary-search-tree config（四个字段均有默认值）：
- values：按插入顺序排列的 1–15 个键，每个键是 [1,99] 的整数（无单位），默认 [50,30,70,20,40,60,80]。
- operation：操作模式（无单位），insert（逐步插入）或 search（查找），默认 insert。
- searchKey：要查找的键，[1,99] 的整数（无单位），默认 60。
- traversal：遍历方式（无单位），none（隐藏）、inorder（中序）、preorder（前序）或 postorder（后序），默认 inorder。
普通二叉搜索树满足左子树所有键 < 节点 < 右子树所有键。比较相等后单独显示跳过重复键。查找未命中时显示终止的空分支。树高按边数计算，单节点高度为 0。按前序重新插入会重建同一棵树，按中序重新插入会退化成链。无自平衡旋转，图中间距仅为示意。`,
  patchHints: `「再插入一个 X」在 values 末尾追加一个键，最多 15 项，满 15 项就维持原序列；X 必须是 1–99 的整数。允许追加已存在的键，演示先比较相等再跳过。若当前在查找模式，切换到 insert。
「按从小到大插入」去重并将 values 改为升序；「改成平衡插入顺序」去重后递归先放中位键，偶数项取较小中位键。两者均使用 insert。
「查找 X」设 operation=search、searchKey=X；「查大一点的键 / 查小一点的键」令 searchKey 加 / 减 1，并限制在 [1,99]，同时设 operation=search。
「看中序 / 前序遍历」只设 traversal=inorder / preorder，保留 values；「按中序重新插入」按从小到大插入处理。`,
};
