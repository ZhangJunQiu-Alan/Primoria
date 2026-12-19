"use client";

import { useEffect, useRef, useState } from "react";
import type { MindElixirCtor, MindElixirInstance } from "mind-elixir";
import type { Lesson, MindMapBlock, MindMapNode } from "@/lib/courses/types";
import { loadBrowserScript } from "@/lib/browser-script-loader";
import { useT } from "@/lib/i18n/client";
import { mindMapSaver, type MindMapSaveState } from "./mind-map-saves";

const MIND_ELIXIR_CDN_URL = "https://cdn.jsdelivr.net/npm/mind-elixir@5.12.2/dist/MindElixir.iife.js";

// The browser build exposes the package's module (its default export is the
// editor), typed by the installed package of the same version.
function loadMindElixir() {
  return loadBrowserScript<{ default: MindElixirCtor }>(MIND_ELIXIR_CDN_URL, "MindElixir");
}

function findNode(node: MindMapNode, id: string): MindMapNode | null {
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function MindMapBlockRenderer({
  block,
  courseId,
  onSaved,
}: {
  block: MindMapBlock;
  courseId?: string;
  /** Each save's lesson as stored, for the reader's copy of the course (also
   * once unmounted). */
  onSaved?: (lesson: Lesson) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onSavedRef = useRef(onSaved);
  const [saveState, setSaveState] = useState<MindMapSaveState>("saved");
  const t = useT().course;

  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let me: MindElixirInstance | null = null;
    let disposed = false;
    // The topic open for typing: the editor keeps it in its own editable box
    // and takes it in (as an edit) when the box loses focus; Escape restores
    // it and an empty topic is not taken.
    let editing: { id: string; origin: string } | null = null;
    const map = () => (me ? (JSON.parse(JSON.stringify(me.getData().nodeData)) as MindMapNode) : null);
    const box = () => (editing ? container.querySelector<HTMLElement>("#input-box") : null);
    const typing = {
      read(): MindMapNode | null {
        const open = box();
        const text = (open?.innerText ?? open?.textContent ?? "").trim();
        if (!editing || !text || text === editing.origin) return null;
        const root = map();
        const node = root && findNode(root, editing.id);
        if (!root || !node) return null;
        node.topic = text;
        return root;
      },
      commit() {
        const open = box();
        if (!open) return;
        open.blur();
        // Not focused (the window lost focus first): the editor's own
        // handler still takes it in.
        if (open.isConnected) open.dispatchEvent(new FocusEvent("blur"));
      },
    };
    // Without a course (a preview) edits stay on the page.
    const saver = courseId ? mindMapSaver({ courseId, blockId: block.id, root: block.root }) : null;
    const detach = saver?.attach({ onState: setSaveState, onSaved: (lesson) => onSavedRef.current?.(lesson), typing });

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
      instance.bus.addListener("operation", (operation) => {
        // Opening a topic for typing changes nothing yet (it is taken in on
        // leaving the step or hiding the page while still open). A new node
        // can be opened before its insertion is reported, so only taking the
        // topic in ends it (a box closed with Escape is simply gone).
        if (operation.name === "beginEdit") {
          const node = operation.obj as { id?: string; topic?: string } | undefined;
          editing = node?.id ? { id: node.id, origin: node.topic ?? "" } : null;
          return;
        }
        if (operation.name === "finishEdit") editing = null;
        const root = map();
        if (root) saver?.change(root);
      });
      // Undo and redo restore a snapshot without reporting an operation.
      for (const name of ["undo", "redo"] as const) {
        const restore = instance[name];
        instance[name] = () => {
          restore.call(instance);
          const root = map();
          if (root) saver?.change(root);
        };
      }
    }).catch((error) => console.error("[course] Mind map failed to open:", error));

    return () => {
      disposed = true;
      // Leaving the step saves the last edit now (a topic still being typed
      // included) instead of dropping it.
      const typed = typing.read();
      if (typed) saver?.change(typed);
      detach?.();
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
