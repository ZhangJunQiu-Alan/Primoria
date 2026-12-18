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
   * saved blocks go to `onSaved` (with the root that save started from) even
   * after it unmounts (the reader keeps the course). */
  attach(input: {
    onState: (state: MindMapSaveState) => void;
    onSaved?: (block: MindMapBlock, from: MindMapNode | null) => void;
  }): () => void;
};

/** JSON values equal whatever order their keys come in (as jsonb reorders them). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((entry, index) => sameJson(entry, b[index]));
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => left[key] !== undefined);
  return keys.length === Object.keys(right).filter((key) => right[key] !== undefined).length
    && keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}

export const MIND_MAP_SAVE_DELAY_MS = 300;

// Saves outlive the editor: moving to another step unmounts it, and an edit
// made just before must still be saved (or its failure shown when the step is
// opened again, with the draft kept). One save per map is on its way at a
// time, each sent with the root the server held before it, so a save never
// lands over a later one; the server refuses a save made from a root it no
// longer holds (another tab, an edit by the assistant). A save whose outcome
// is unknown (the connection dropped, the server failed, or its answer could
// not be read) is sent again as it was before anything newer: the server
// takes a root it already holds as saved, so it lands once either way.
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

  type SaveRequest = { root: MindMapNode; base: MindMapNode | null };
  let base: MindMapNode | null = root ?? null;
  let draft: MindMapNode | null = null;
  let uncertain: SaveRequest | null = null;
  let sending: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state: MindMapSaveState = "saved";
  let mounted = 0;
  let onState: ((state: MindMapSaveState) => void) | null = null;
  let onSaved: ((block: MindMapBlock, from: MindMapNode | null) => void) | null = null;

  const setState = (next: MindMapSaveState) => {
    state = next;
    onState?.(next);
  };
  const forgetWhenIdle = () => {
    if (saver.idle() && savers.get(key) === saver) savers.delete(key);
  };

  async function send(request: SaveRequest) {
    let response: Response;
    try {
      response = await fetch(`/api/courses/${courseId}/blocks/${blockId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "mind_map", root: request.root, base: request.base }),
      });
    } catch {
      uncertain = request;
      setState("failed");
      return;
    }
    if (!response.ok) {
      // A refusal wrote nothing; a server error may have come after the write.
      uncertain = response.status >= 500 ? request : null;
      setState(response.status === 413 ? "too_large" : response.status === 409 ? "conflict" : "failed");
      return;
    }
    const body = (await response.json().catch(() => null)) as { block?: Partial<MindMapBlock> } | null;
    const block = body?.block;
    if (!block || block.id !== blockId || block.type !== "mind_map" || !block.root || typeof block.root !== "object") {
      uncertain = request;
      setState("failed");
      return;
    }
    uncertain = null;
    base = block.root;
    if (draft === request.root) draft = null;
    setState("saved");
    onSaved?.(block as MindMapBlock, request.base);
  }

  const saver: MindMapSaver & { idle(): boolean } = {
    get state() {
      return state;
    },
    current: () => draft ?? base ?? root,
    pending: () => draft !== null || uncertain !== null || sending !== null,
    idle: () => mounted === 0 && draft === null && uncertain === null && sending === null && timer === null,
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
      // A save whose outcome is unknown goes again first, exactly as it was.
      const request = uncertain ?? (draft ? { root: draft, base } : null);
      if (!request) {
        forgetWhenIdle();
        return state;
      }
      if (request !== uncertain && mindMapBytes(request.root) > MAX_MIND_MAP_BYTES) {
        setState("too_large");
        return state;
      }
      sending = send(request).finally(() => {
        sending = null;
      });
      await sending;
      // A later edit came in while this one was on its way (or after the
      // save retried first): save it too.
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
