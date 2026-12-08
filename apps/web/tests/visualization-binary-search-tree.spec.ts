import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import fragment from "../../../data/visualization-components/batches/agent-b-015.catalog.json";
import { BinarySearchTreeWidget } from "../src/components/generative-ui/interactive/binary-search-tree";
import { getDictionary } from "../src/lib/i18n/dictionaries";
import {
  ascendingInsertionOrder, balancedInsertionOrder, binarySearchTreeComponent, BinarySearchTreeConfigSchema,
  BinarySearchTreePatchSchema, bstSnapshot, buildBstTrace, DEFAULT_BINARY_SEARCH_TREE_CONFIG, layoutBst,
  projectBstLayout, searchBst, traverseBst,
} from "../src/lib/interactive/components/binary-search-tree";

const defaults = DEFAULT_BINARY_SEARCH_TREE_CONFIG;
const ascending = Array.from({ length: 15 }, (_, i) => i + 1);

describe("binary search tree config", () => {
  it("defaults every field", () => {
    expect(BinarySearchTreeConfigSchema.parse({})).toEqual({
      values: [50, 30, 70, 20, 40, 60, 80], operation: "insert", searchKey: 60, traversal: "inorder",
    });
    expect(BinarySearchTreePatchSchema.parse({})).toEqual({});
  });

  it.each([BinarySearchTreeConfigSchema, BinarySearchTreePatchSchema])("rejects invalid fields and unknown keys", (schema) => {
    for (const config of [
      { values: [] }, { values: [...ascending, 16] }, { values: [0] }, { values: [100] },
      { values: [1.5] }, { values: ["3"] }, { operation: "delete" }, { traversal: "breadth-first" },
      { searchKey: 0 }, { searchKey: 100 }, { searchKey: 1.5 }, { searchKey: NaN },
      { searchKey: Infinity }, { html: "x" }, { script: "x" },
    ]) {
      expect(schema.safeParse(config).success, JSON.stringify(config)).toBe(false);
    }
  });

  it("merges independent single-field patches", () => {
    for (const patch of [{ values: [99, 1, 99] }, { operation: "search" }, { searchKey: 1 }, { traversal: "postorder" }]) {
      expect(BinarySearchTreePatchSchema.parse(patch)).toEqual(patch);
      expect(BinarySearchTreeConfigSchema.parse({ ...defaults, ...patch })).toEqual({ ...defaults, ...patch });
    }
    expect(BinarySearchTreePatchSchema.safeParse({ searchKey: 100 }).success).toBe(false);
  });

  it("keeps the fragment metadata, defaults, numeric bounds and enums in sync", () => {
    expect(fragment.components).toHaveLength(1);
    const entry = fragment.components[0];
    expect(entry.componentId).toBe(binarySearchTreeComponent.componentId);
    expect(entry.name["zh-CN"]).toBe(binarySearchTreeComponent.name);
    expect(entry.catalogDescription["zh-CN"]).toBe(binarySearchTreeComponent.catalogDescription);
    expect(entry.catalogDescription["zh-CN"].length).toBeLessThanOrEqual(30);
    expect(entry.implementation).toEqual({ status: "implemented", rendererKey: "binarySearchTree" });
    expect(entry.configSchema.default).toEqual(BinarySearchTreeConfigSchema.parse({}));
    const schema = z.toJSONSchema(BinarySearchTreeConfigSchema);
    expect(entry.configSchema).toMatchObject({
      type: schema.type, additionalProperties: schema.additionalProperties,
      properties: schema.properties, required: schema.required,
    });
    expect(entry.configSchema.properties).toEqual(schema.properties);
  });
});

describe("binary search tree calculations", () => {
  it("places the default tree and traverses each order", () => {
    const trace = buildBstTrace(defaults.values);
    expect(trace.status).toBe("ok");
    expect(trace.steps[0]).toEqual({ kind: "place", key: 50, nodeId: trace.rootId, parentId: null, side: "root" });
    expect(trace.nodes.map(({ key, left, right }) => [key, left === null ? null : trace.nodes[left].key, right === null ? null : trace.nodes[right].key])).toEqual([
      [50, 30, 70], [30, 20, 40], [70, 60, 80], [20, null, null], [40, null, null], [60, null, null], [80, null, null],
    ]);
    expect(trace).toMatchObject({ nodeCount: 7, height: 2, minHeight: 2, comparisons: 10, duplicates: 0 });
    expect(trace.averageDepth).toBeCloseTo(10 / 7);
    expect(traverseBst(trace, "inorder")).toEqual([20, 30, 40, 50, 60, 70, 80]);
    expect(traverseBst(trace, "preorder")).toEqual([50, 30, 20, 40, 70, 60, 80]);
    expect(traverseBst(trace, "postorder")).toEqual([20, 40, 30, 60, 80, 70, 50]);
    expect(traverseBst(trace, "none")).toEqual([]);
  });

  it("measures the chain and a minimum-height tree with identical keys", () => {
    const chain = buildBstTrace(ascending);
    const balanced = buildBstTrace(balancedInsertionOrder(ascending));
    expect(chain).toMatchObject({ height: 14, minHeight: 3, comparisons: 105 });
    expect(chain.averageDepth).toBeCloseTo(7);
    expect(balanced).toMatchObject({ height: 3, minHeight: 3, comparisons: 34 });
    expect(balanced.averageDepth).toBeCloseTo(34 / 15);
    expect(balancedInsertionOrder([4, 1, 3, 2, 2])).toEqual([2, 1, 3, 4]);
    expect(ascendingInsertionOrder([4, 1, 3, 2, 2])).toEqual([1, 2, 3, 4]);
  });

  it("records equality before skipping a duplicate and counts the comparison once", () => {
    const trace = buildBstTrace([5, 3, 5]);
    expect(trace).toMatchObject({ nodeCount: 2, height: 1, comparisons: 2, duplicates: 1 });
    expect(trace.steps).toEqual([
      { kind: "place", key: 5, nodeId: 0, parentId: null, side: "root" },
      { kind: "compare", key: 3, nodeId: 0, direction: "left" },
      { kind: "place", key: 3, nodeId: 1, parentId: 0, side: "left" },
      { kind: "compare", key: 5, nodeId: 0, direction: "equal" },
      { kind: "duplicate", key: 5, nodeId: 0 },
    ]);
    expect(buildBstTrace([5, 3, 3])).toMatchObject({ comparisons: 3, duplicates: 1 });
    expect(buildBstTrace(Array(15).fill(99))).toMatchObject({ nodeCount: 1, height: 0, comparisons: 14, duplicates: 14, averageDepth: 0 });
  });

  it("searches one path and distinguishes a match from an empty branch", () => {
    const trace = buildBstTrace(defaults.values);
    const found = searchBst(trace, 60);
    expect(found).toMatchObject({ status: "found", found: true, comparisons: 3, terminalBranch: null });
    expect(found.path.map((id) => trace.nodes[id].key)).toEqual([50, 70, 60]);
    const missing = searchBst(trace, 65);
    expect(missing).toMatchObject({ status: "not-found", found: false, comparisons: 3 });
    expect(missing.path.map((id) => trace.nodes[id].key)).toEqual([50, 70, 60]);
    expect(missing.terminalBranch).toEqual({ parentId: missing.path[2], side: "right" });
    expect(trace.nodes[missing.path[2]].right).toBeNull();
    expect(searchBst(trace, 50)).toMatchObject({ found: true, comparisons: 1 });
    expect(searchBst(buildBstTrace([99]), 1)).toMatchObject({ found: false, comparisons: 1, terminalBranch: { parentId: 0, side: "left" } });
  });

  it("reserves viewBox space for a terminal branch at either side of the deepest level", () => {
    for (const [values, key, direction] of [[ascending, 99, 1], [ascending.map((value) => 17 - value), 1, -1]] as const) {
      const trace = buildBstTrace(values);
      const result = searchBst(trace, key);
      const snapshot = bstSnapshot(trace, trace.steps.length - 1);
      const diagram = projectBstLayout(trace, snapshot, result.terminalBranch);
      const branch = diagram.emptyBranch;
      if (!branch) throw new Error("Expected an empty branch");
      expect(branch.from).toEqual(diagram.points[result.path.at(-1)!]);
      expect((branch.to.x - branch.from.x) * direction).toBeGreaterThan(0);
      expect(branch.to.y).toBeGreaterThan(branch.from.y);
      expect(branch.to.x).toBeGreaterThan(30);
      expect(branch.to.x).toBeLessThan(diagram.width - 30);
      expect(branch.labelY).toBeLessThan(diagram.height);
    }
  });

  it("reconstructs only placed nodes, visible links and the active insertion path", () => {
    const trace = buildBstTrace([5, 3, 4, 3]);
    expect(bstSnapshot(trace, 4)).toMatchObject({
      nodes: [{ key: 5, left: 1, right: null }, { key: 3, left: null, right: null }],
      step: { kind: "compare", key: 4, nodeId: 1, direction: "right" }, path: [0, 1],
      insertionComparisons: 2, comparisons: 3,
    });
    expect(bstSnapshot(trace, 5)).toMatchObject({ nodeCount: 3, path: [0, 1, 2], insertionComparisons: 2, height: 2 });
    expect(bstSnapshot(trace, 7)).toMatchObject({ step: { kind: "compare", direction: "equal" }, path: [0, 1], insertionComparisons: 2, comparisons: 5 });
    expect(bstSnapshot(trace, 99)).toMatchObject({ stepIndex: 8, step: { kind: "duplicate" }, path: [0, 1], insertionComparisons: 2, comparisons: 5 });
    expect(traverseBst(bstSnapshot(trace, 4), "inorder")).toEqual([3, 5]);
    expect(bstSnapshot(trace, -1)).toMatchObject({ nodes: [], rootId: null, step: null, path: [], height: -1, comparisons: 0 });
    expect(bstSnapshot(trace, NaN).stepIndex).toBe(-1);
  });

  it("returns bounded empty results or an explicit status for out-of-domain input", () => {
    const empty = buildBstTrace([]);
    expect(empty).toMatchObject({ status: "empty", rootId: null, height: -1, minHeight: -1, averageDepth: 0, comparisons: 0 });
    expect(balancedInsertionOrder([])).toEqual([]);
    expect(layoutBst(empty)).toEqual([]);
    expect(searchBst(empty, 1)).toMatchObject({ status: "not-found", path: [], comparisons: 0 });
    for (const values of [[0], [1.5], [NaN], [Infinity], [...ascending, 16]]) {
      const invalid = buildBstTrace(values);
      expect(invalid).toMatchObject({ status: "invalid-values", rootId: null, nodes: [], steps: [] });
      expect(searchBst(invalid, 1).status).toBe("invalid-values");
    }
    expect(searchBst(buildBstTrace([1]), 100).status).toBe("invalid-key");
  });

  it("preserves full subtree bounds, rebuilds shape from pre-order and counts every comparison over deterministic sequences", () => {
    function permutations(keys: number[]): number[][] {
      if (keys.length === 0) return [[]];
      return keys.flatMap((key) => permutations(keys.filter((other) => other !== key)).map((tail) => [key, ...tail]));
    }
    let seed = 17;
    const seeded = Array.from({ length: 12 }, (_, trial) => ascending.map(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return 1 + seed % (trial % 2 === 0 ? 9 : 99);
    }));
    const shapeByKey = ({ nodes }: ReturnType<typeof buildBstTrace>) => nodes.map(({ key, left, right }) => ({
      key, left: left === null ? null : nodes[left].key, right: right === null ? null : nodes[right].key,
    })).sort((a, b) => a.key - b.key);
    for (const values of [...permutations([1, 2, 3, 4, 5, 6]), ...seeded, [1], ascending, [...ascending].reverse()]) {
      const trace = buildBstTrace(values);
      const { nodes, steps, rootId } = trace;
      const ordered = [...nodes].sort((a, b) => a.key - b.key);
      const inorder = traverseBst(trace, "inorder");
      expect(inorder).toEqual([...new Set(values)].sort((a, b) => a - b));
      const checkSubtree = (id: number | null, min: number, max: number, parent: number | null, depth: number): number => {
        if (id === null) return 0;
        const node = nodes[id];
        expect(node).toMatchObject({ parent, depth });
        expect(node.key).toBeGreaterThan(min);
        expect(node.key).toBeLessThan(max);
        return 1 + checkSubtree(node.left, min, node.key, id, depth + 1) + checkSubtree(node.right, node.key, max, id, depth + 1);
      };
      expect(checkSubtree(rootId, 0, 100, null, 0)).toBe(trace.nodeCount);
      expect(shapeByKey(buildBstTrace(traverseBst(trace, "preorder")))).toEqual(shapeByKey(trace));
      expect(buildBstTrace(inorder).height).toBe(trace.nodeCount - 1);

      const addedDepth = nodes.reduce((sum, node) => sum + node.depth, 0);
      const duplicateComparisons = steps.reduce((sum, step) => sum + (step.kind === "duplicate" ? nodes[step.nodeId].depth + 1 : 0), 0);
      expect(steps.filter(({ kind }) => kind === "compare").length).toBe(addedDepth + duplicateComparisons);
      expect(steps.filter((step) => step.kind === "compare" && step.direction === "equal")).toHaveLength(trace.duplicates);
      expect(trace.comparisons).toBe(addedDepth + duplicateComparisons);
      expect(trace.height).toBeGreaterThanOrEqual(trace.minHeight);
      expect(buildBstTrace(balancedInsertionOrder(values)).height).toBe(trace.minHeight);

      const points = layoutBst(trace);
      expect(ordered.map(({ id, depth }) => points[id].y === depth)).not.toContain(false);
      expect(ordered.map(({ id }) => points[id].x)).toEqual(ordered.map((_, i) => i));
      const final = bstSnapshot(trace, steps.length - 1);
      expect(final.nodes).toEqual(nodes);
      expect(final.comparisons).toBe(trace.comparisons);
      const diagram = projectBstLayout(trace, final);
      ordered.forEach(({ id }, rank) => {
        const p = diagram.points[id];
        expect(p.x - diagram.radius >= 0 && p.x + diagram.radius <= diagram.width).toBe(true);
        expect(p.y - diagram.radius >= 0 && p.y + diagram.radius <= diagram.height).toBe(true);
        if (rank > 0) expect(p.x - diagram.points[ordered[rank - 1].id].x).toBeGreaterThan(2 * diagram.radius);
      });
    }
  });
});

describe("binary search tree SSR", () => {
  it("renders the default on the final tree", () => {
    const html = renderToStaticMarkup(createElement(BinarySearchTreeWidget, { config: defaults, onChange: () => {} }));
    expect(html).toMatch(/^<(section|div)/);
    expect(html).toContain("把 80 放在 70 的右子节点");
    expect(html).toContain("高度（按边数，单节点 = 0）");
    expect(html).toContain("左子树所有键 &lt; 节点 &lt; 右子树所有键");
    expect(html).toContain("<svg");
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("renders the English height convention, traversal note and empty branch label", () => {
    const config = BinarySearchTreeConfigSchema.parse({ operation: "search", searchKey: 65 });
    vi.stubGlobal("__PRIMORIA_TEST_I18N__", { language: "en", dictionary: getDictionary("en"), saving: false, setLanguage: () => {} });
    try {
      const html = renderToStaticMarkup(createElement(BinarySearchTreeWidget, { config, onChange: () => {} }));
      expect(html).toContain("Height (edges; single node = 0)");
      expect(html).toContain("Reinserting in pre-order rebuilds the same tree.");
      expect(html).toContain(">Empty</text>");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { values: [1], searchKey: 1 }, { values: [99], searchKey: 1 },
    { values: ascending, searchKey: 99 }, { values: [...ascending].reverse(), searchKey: 1 },
    { values: Array(15).fill(99), searchKey: 99 }, { values: [50, 30, 70, 60, 60], searchKey: 65 },
    { values: defaults.values, searchKey: 65 },
  ])("renders both operations and each traversal for %j", (boundary) => {
    for (const operation of ["insert", "search"] as const) for (const traversal of ["none", "inorder", "preorder", "postorder"] as const) {
      const config = BinarySearchTreeConfigSchema.parse({ ...boundary, operation, traversal });
      const html = renderToStaticMarkup(createElement(BinarySearchTreeWidget, { config, onChange: () => {} }));
      expect(html).toMatch(/^<(section|div)/);
      expect(html).toContain("<svg");
      expect(html).not.toMatch(/NaN|Infinity|undefined/);
      expect(html.includes("遍历访问顺序")).toBe(traversal !== "none");
      if (operation === "search") expect(html).toContain(boundary.values.includes(boundary.searchKey) ? "找到键" : "未找到键");
    }
  });
});
