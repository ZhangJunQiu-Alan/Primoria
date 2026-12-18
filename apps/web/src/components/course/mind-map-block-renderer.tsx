"use client";

import { useEffect, useRef, useState } from "react";
import type { MindElixirCtor, MindElixirInstance } from "mind-elixir";
import type { CourseBlock, MindMapBlock, MindMapNode } from "@/lib/courses/types";
import { loadBrowserScript } from "@/lib/browser-script-loader";
import { useT } from "@/lib/i18n/client";
import { mindMapSaver, sameJson, type MindMapSaveState } from "./mind-map-saves";

const MIND_ELIXIR_CDN_URL = "https://cdn.jsdelivr.net/npm/mind-elixir@5.12.2/dist/MindElixir.iife.js";

// The browser build exposes the package's module (its default export is the
// editor), typed by the installed package of the same version.
function loadMindElixir() {
  return loadBrowserScript<{ default: MindElixirCtor }>(MIND_ELIXIR_CDN_URL, "MindElixir");
}

export function MindMapBlockRenderer({
  block,
  courseId,
  onSaved,
}: {
  block: MindMapBlock;
  courseId?: string;
  /** A saved map, for the reader's copy of the course (also once unmounted):
   * applied only while that copy is still the map the save started from. */
  onSaved?: (block: MindMapBlock, isCurrent: (current: CourseBlock) => boolean) => void;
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
    const detach = saver?.attach({
      onState: setSaveState,
      onSaved: (saved, from) =>
        onSavedRef.current?.(saved, (current) => current.type === "mind_map" && sameJson((current as MindMapBlock).root ?? null, from)),
    });
    let me: MindElixirInstance | null = null;
    let disposed = false;

    void loadMindElixir().then((mod) => {
      if (disposed || !containerRef.current) return;
      const MindElixir = mod.default;
      const instance = new MindElixir({
        el: containerRef.current,
        direction: MindElixir.SIDE,
        editable: true,
        contextMenu: false,
        toolBar: false,
        keypress: true,
      });
      // The map is given to init (the constructor takes only options). An
      // edit not saved yet (the step was left before it saved) is kept.
      const failed = instance.init({ nodeData: (saver?.current() ?? block.root) as never });
      if (failed) throw failed;
      me = instance;
      instance.bus.addListener("operation", () => saver?.change(instance.getData().nodeData as unknown as MindMapNode));
    }).catch((error) => console.error("[course] Mind map failed to open:", error));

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
