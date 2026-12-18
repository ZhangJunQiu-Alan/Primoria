import { MAX_MIND_MAP_BYTES, mindMapBytes } from "@/lib/courses/block-limits";
import type { MindMapBlock, MindMapNode } from "@/lib/courses/types";

/** The latest change's save: an unsaved map says so until a later change saves. */
export type MindMapSaveState = "saved" | "too_large" | "conflict" | "failed";

export type MindMapSaver = {
  readonly state: MindMapSaveState;
  /** The map as last edited: the draft not saved yet, else the saved root. */
  current(): MindMapNode;
  /** A change not saved yet, or a save on its way. */
  pending(): boolean;
  /** Record an edit now; it is saved after a short pause (or by flush). */
  change(root: MindMapNode): void;
  /** Save the latest edit now, after any save on its way. */
  flush(): Promise<MindMapSaveState>;
  /** An editor shows this map: it is told the state now and while mounted;
   * saved blocks go to `onSaved` even after it unmounts (the reader keeps the
   * course). */
  attach(input: { onState: (state: MindMapSaveState) => void; onSaved?: (block: MindMapBlock) => void }): () => void;
};

export const MIND_MAP_SAVE_DELAY_MS = 300;

// Saves outlive the editor: moving to another step unmounts it, and an edit
// made just before must still be saved (or its failure shown when the step is
// opened again, with the draft kept). One save per map is on its way at a
// time, each sent with the root the server held before it, so a save never
// lands over a later one; the server refuses a save made from a root it no
// longer holds (another tab, an edit by the assistant).
const savers = new Map<string, MindMapSaver & { idle(): boolean }>();
let pageHooksInstalled = false;

function installPageHooks() {
  if (pageHooksInstalled || typeof window === "undefined") return;
  pageHooksInstalled = true;
  window.addEventListener("beforeunload", (event) => {
    if (![...savers.values()].some((saver) => saver.pending())) return;
    event.preventDefault();
    // Older browsers ask only when it is set.
    event.returnValue = true;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") for (const saver of savers.values()) void saver.flush();
  });
}

function snapshot(root: MindMapNode): MindMapNode {
  return JSON.parse(JSON.stringify(root)) as MindMapNode;
}

/** The saver of one course's map, shared by every editor of it until its
 * work is done and no editor shows it. */
export function mindMapSaver({ courseId, blockId, root }: { courseId: string; blockId: string; root: MindMapNode }): MindMapSaver {
  const key = `${courseId}:${blockId}`;
  const existing = savers.get(key);
  if (existing) return existing;
  installPageHooks();

  let base: MindMapNode | null = root ?? null;
  let draft: MindMapNode | null = null;
  let sending: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state: MindMapSaveState = "saved";
  let mounted = 0;
  let onState: ((state: MindMapSaveState) => void) | null = null;
  let onSaved: ((block: MindMapBlock) => void) | null = null;

  const setState = (next: MindMapSaveState) => {
    state = next;
    onState?.(next);
  };
  const forgetWhenIdle = () => {
    if (saver.idle() && savers.get(key) === saver) savers.delete(key);
  };

  async function send(root: MindMapNode) {
    try {
      const response = await fetch(`/api/courses/${courseId}/blocks/${blockId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "mind_map", root, base }),
      });
      if (!response.ok) {
        setState(response.status === 413 ? "too_large" : response.status === 409 ? "conflict" : "failed");
        return;
      }
      const body = (await response.json().catch(() => null)) as { block?: MindMapBlock } | null;
      base = body?.block?.root ?? root;
      if (draft === root) draft = null;
      setState("saved");
      if (body?.block) onSaved?.(body.block);
    } catch {
      setState("failed");
    }
  }

  const saver: MindMapSaver & { idle(): boolean } = {
    get state() {
      return state;
    },
    current: () => draft ?? base ?? root,
    pending: () => draft !== null || sending !== null,
    idle: () => mounted === 0 && draft === null && sending === null && timer === null,
    change(next) {
      draft = snapshot(next);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void saver.flush();
      }, MIND_MAP_SAVE_DELAY_MS);
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      while (sending) await sending;
      const next = draft;
      if (!next) {
        forgetWhenIdle();
        return state;
      }
      if (mindMapBytes(next) > MAX_MIND_MAP_BYTES) {
        setState("too_large");
        return state;
      }
      sending = send(next).finally(() => {
        sending = null;
      });
      await sending;
      // A later edit came in while this one was on its way: save it too.
      if (draft && state === "saved") return saver.flush();
      forgetWhenIdle();
      return state;
    },
    attach(input) {
      mounted += 1;
      onState = input.onState;
      if (input.onSaved) onSaved = input.onSaved;
      input.onState(state);
      return () => {
        mounted -= 1;
        if (mounted === 0) onState = null;
        forgetWhenIdle();
      };
    },
  };
  savers.set(key, saver);
  return saver;
}
