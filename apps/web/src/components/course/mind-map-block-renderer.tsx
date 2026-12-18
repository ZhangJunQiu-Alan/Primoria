"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import type { MindMapBlock, MindMapNode } from "@/lib/courses/types";
import { MAX_MIND_MAP_BYTES, mindMapBytes } from "@/lib/courses/block-limits";
import { loadBrowserScript } from "@/lib/browser-script-loader";
import { useT } from "@/lib/i18n/client";

/** The latest change's save: an unsaved map says so until a later change saves. */
type SaveState = "saved" | "too_large" | "failed";

type MindElixirInstance = {
  init: () => void;
  getData: () => { nodeData: MindMapNode };
  bus: { addListener: (event: string, cb: (op: unknown) => void) => void };
  destroy?: () => void;
};

type MindElixirConstructor = {
  new (opts: {
    el: HTMLElement;
    direction: number;
    data: { nodeData: MindMapNode };
    draggable: boolean;
    editable: boolean;
    contextMenu: boolean;
    toolBar: boolean;
    keypress: boolean;
  }): MindElixirInstance;
  LEFT: number;
  RIGHT: number;
  SIDE: number;
};

const MIND_ELIXIR_CDN_URL = "https://cdn.jsdelivr.net/npm/mind-elixir@5.12.2/dist/MindElixir.iife.js";

function loadMindElixir() {
  return loadBrowserScript<{ default: MindElixirConstructor }>(MIND_ELIXIR_CDN_URL, "MindElixir");
}

export function MindMapBlockRenderer({
  block,
  courseId,
}: {
  block: MindMapBlock;
  courseId?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const meRef = useRef<MindElixirInstance | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blockIdRef = useRef(block.id);
  const courseIdRef = useRef(courseId);
  // Only the latest change's answer counts: an earlier save answering late
  // neither clears nor sets the state.
  const saveSeqRef = useRef(0);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const t = useT().course;

  useEffect(() => {
    blockIdRef.current = block.id;
    courseIdRef.current = courseId;
  }, [block.id, courseId]);

  const save = useCallback((root: MindMapNode) => {
    const cId = courseIdRef.current;
    const bId = blockIdRef.current;
    if (!cId) return;
    const seq = ++saveSeqRef.current;
    if (mindMapBytes(root) > MAX_MIND_MAP_BYTES) {
      setSaveState("too_large");
      return;
    }
    fetch(`/api/courses/${cId}/blocks/${bId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "mind_map", root }),
    }).then(
      (response) => {
        if (seq !== saveSeqRef.current) return;
        setSaveState(response.ok ? "saved" : response.status === 413 ? "too_large" : "failed");
      },
      () => {
        if (seq === saveSeqRef.current) setSaveState("failed");
      },
    );
  }, []);

  const scheduleSave = useCallback(() => {
    if (!meRef.current) return;
    const root = meRef.current.getData().nodeData;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => save(root), 300);
  }, [save]);

  useEffect(() => {
    if (!containerRef.current) return;
    let me: MindElixirInstance | null = null;

    void loadMindElixir().then((mod) => {
      if (!containerRef.current) return;
      const MindElixir = mod.default;
      me = new MindElixir({
        el: containerRef.current,
        direction: MindElixir.SIDE,
        data: { nodeData: block.root },
        draggable: true,
        editable: true,
        contextMenu: false,
        toolBar: false,
        keypress: true,
      });
      me.init();
      meRef.current = me;
      me.bus.addListener("operation", scheduleSave);
    }).catch((error) => console.error("[course] Mind map library failed to load:", error));

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      me?.destroy?.();
      meRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div
        ref={containerRef}
        className="course-mind-map-container"
        style={{ width: "100%", height: 420 }}
      />
      <p className="course-mind-map-save" role="status" aria-live="polite">
        {saveState === "too_large" ? t.mindMapTooLarge : saveState === "failed" ? t.mindMapSaveFailed : null}
      </p>
    </>
  );
}
