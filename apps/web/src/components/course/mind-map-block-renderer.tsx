"use client";

import { useEffect, useRef, useState } from "react";
import type { MindMapBlock, MindMapNode } from "@/lib/courses/types";
import { loadBrowserScript } from "@/lib/browser-script-loader";
import { useT } from "@/lib/i18n/client";
import { mindMapSaver, type MindMapSaveState } from "./mind-map-saves";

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
  onSaved,
}: {
  block: MindMapBlock;
  courseId?: string;
  /** A saved map, for the reader's copy of the course (also once unmounted). */
  onSaved?: (block: MindMapBlock) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onSavedRef = useRef(onSaved);
  const [saveState, setSaveState] = useState<MindMapSaveState>("saved");
  const t = useT().course;

  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  useEffect(() => {
    if (!containerRef.current) return;
    // Without a course (a preview) edits stay on the page.
    const saver = courseId ? mindMapSaver({ courseId, blockId: block.id, root: block.root }) : null;
    const detach = saver?.attach({ onState: setSaveState, onSaved: (saved) => onSavedRef.current?.(saved) });
    let me: MindElixirInstance | null = null;
    let disposed = false;

    void loadMindElixir().then((mod) => {
      if (disposed || !containerRef.current) return;
      const MindElixir = mod.default;
      const instance = new MindElixir({
        el: containerRef.current,
        direction: MindElixir.SIDE,
        // An edit not saved yet (the step was left before it saved) is kept.
        data: { nodeData: saver?.current() ?? block.root },
        draggable: true,
        editable: true,
        contextMenu: false,
        toolBar: false,
        keypress: true,
      });
      instance.init();
      me = instance;
      instance.bus.addListener("operation", () => saver?.change(instance.getData().nodeData));
    }).catch((error) => console.error("[course] Mind map library failed to load:", error));

    return () => {
      disposed = true;
      detach?.();
      // Leaving the step saves the last edit now instead of dropping it.
      void saver?.flush();
      me?.destroy?.();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const message = saveState === "too_large"
    ? t.mindMapTooLarge
    : saveState === "conflict"
      ? t.mindMapConflict
      : saveState === "failed"
        ? t.mindMapSaveFailed
        : null;
  return (
    <>
      <div
        ref={containerRef}
        className="course-mind-map-container"
        style={{ width: "100%", height: 420 }}
      />
      <p className="course-mind-map-save" role="status" aria-live="polite">
        {message}
      </p>
    </>
  );
}
