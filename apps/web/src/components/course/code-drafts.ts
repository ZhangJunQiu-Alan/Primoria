import type { CodeBlock, Lesson } from "@/lib/courses/types";

/** The source and language a save is made from (what the server held when
 * the editor last knew it). */
export type CodeBase = { code: string; language: string };
type CodeSave = { code: string; base: CodeBase };

/** A learner's work on one code block. It outlives the editor: moving to
 * another step unmounts it, and so does a rewrite of the block into another
 * type (or a language that cannot run here), which must not lose the draft
 * or the refusal of its save. */
export type CodeDraft = {
  /** The code as the learner left it. */
  readonly code: string;
  /** What the server held when the draft was started or last saved. */
  readonly base: CodeBase;
  /** The lesson version `base` was read at (0 when not known). */
  readonly known: number;
  /** A save whose outcome is unknown: sent again, as it was, before anything
   * newer (the server takes code it already holds as saved). */
  readonly uncertain: CodeSave | null;
  readonly saving: boolean;
  readonly error: string | null;
  /** The last save was refused: the block changed since the draft's base. */
  readonly conflict: boolean;
};

export const CODE_CONFLICT_MESSAGE =
  "这段代码在别处被改过（例如 AI 助手改写了它），这次保存没有生效。你的修改还在：可以先复制，再点“载入最新版本”看新的内容。";
export const CODE_UNKNOWN_MESSAGE = "没有收到保存结果（网络中断），再点一次保存会重试。";

const drafts = new Map<string, CodeDraft>();
const listeners = new Set<() => void>();
let revision = 0;

export const codeDraftKey = (courseId: string, blockId: string) => JSON.stringify([courseId, blockId]);

/** Work the server may not have: edits not saved, or a save not settled. */
export function unsaved(draft: CodeDraft): boolean {
  return draft.code !== draft.base.code || draft.uncertain !== null;
}

/** Whether the editor shows the draft rather than the block as the reader
 * holds it: while the draft has unsaved work or a save on its way, and until
 * the reader's lesson is as new as the draft's last save. A reader's block
 * newer than that (a rewrite while the save was on its way) is shown once
 * nothing is unsaved. */
export function showsDraft(draft: CodeDraft | undefined, lessonVersion: number | undefined): draft is CodeDraft {
  return !!draft && (unsaved(draft) || draft.saving || (lessonVersion ?? 0) < draft.known);
}

export function getCodeDraft(key: string): CodeDraft | undefined {
  return drafts.get(key);
}

export function subscribeCodeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes with every draft change (a snapshot for useSyncExternalStore). */
export function codeDraftsRevision(): number {
  return revision;
}

/** The drafts of one course's blocks, with their block ids. */
export function codeDraftsOf(courseId: string): { blockId: string; key: string; draft: CodeDraft }[] {
  return [...drafts.entries()].flatMap(([key, draft]) => {
    const [owner, blockId] = JSON.parse(key) as [string, string];
    return owner === courseId ? [{ blockId, key, draft }] : [];
  });
}

function set(key: string, draft: CodeDraft | undefined) {
  if (draft) drafts.set(key, draft);
  else drafts.delete(key);
  revision += 1;
  guardLeave();
  for (const listener of [...listeners]) listener();
}

function patch(key: string, change: Partial<CodeDraft> | ((draft: CodeDraft) => Partial<CodeDraft>)) {
  const draft = drafts.get(key);
  if (draft) set(key, { ...draft, ...(typeof change === "function" ? change(draft) : change) });
}

/** The learner typed `code`. `seed` is the block as the editor showed it when
 * it showed no draft: a new draft starts from it. */
export function editCodeDraft(key: string, code: string, seed: { base: CodeBase; known: number } | null) {
  const draft = drafts.get(key);
  if (!seed) {
    if (draft) set(key, { ...draft, code });
    return;
  }
  set(key, { code, base: seed.base, known: seed.known, uncertain: null, saving: false, error: null, conflict: false });
}

/** Drop the draft (the learner chose the latest version). Not while a save
 * of it is on its way. */
export function discardCodeDraft(key: string) {
  if (!drafts.get(key)?.saving) set(key, undefined);
}

/** Forget a draft the editor no longer shows (see showsDraft). */
export function pruneCodeDraft(key: string, lessonVersion: number | undefined) {
  const draft = drafts.get(key);
  if (draft && !showsDraft(draft, lessonVersion)) set(key, undefined);
}

type Sent = { base: CodeBase; known: number } | "refused" | "unknown";

/** Save the draft: first a save whose outcome is unknown (as it was), then the
 * code as it is, from what the server held before it. Each save's lesson, as
 * stored, goes to `onSaved` (the reader keeps whichever copy is newer). */
export async function saveCodeDraft(
  key: string,
  target: { courseId: string; blockId: string; onSaved?: (lesson: Lesson) => void },
): Promise<void> {
  const start = drafts.get(key);
  if (!start || start.saving || !unsaved(start)) return;
  patch(key, { saving: true, error: null, conflict: false });

  // Saved: what the server now holds. Refused: nothing was written (the error
  // says why). Unknown: it may have landed.
  const send = async (save: CodeSave): Promise<Sent> => {
    let res: Response;
    try {
      res = await fetch(`/api/courses/${target.courseId}/blocks/${target.blockId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "code", code: save.code, base: save.base }),
      });
    } catch {
      patch(key, { error: CODE_UNKNOWN_MESSAGE });
      return "unknown";
    }
    const data = (await res.json().catch(() => null)) as
      | { error?: string; block?: Partial<CodeBlock>; lesson?: Partial<Lesson> }
      | null;
    if (res.ok) {
      const saved = data?.block;
      const lesson = data?.lesson;
      if (
        !saved || saved.id !== target.blockId || saved.type !== "code" || typeof saved.code !== "string" || typeof saved.language !== "string"
        || !lesson || typeof lesson.id !== "string" || typeof lesson.version !== "number" || !Array.isArray(lesson.blocks)
      ) {
        patch(key, { error: CODE_UNKNOWN_MESSAGE });
        return "unknown";
      }
      target.onSaved?.(lesson as Lesson);
      return { base: { code: saved.code, language: saved.language }, known: lesson.version };
    }
    if (res.status === 409) patch(key, { error: CODE_CONFLICT_MESSAGE, conflict: true });
    else patch(key, { error: data?.error ?? `保存失败（${res.status}）` });
    return res.status >= 500 ? "unknown" : "refused";
  };

  try {
    let from = { base: start.base, known: start.known };
    const uncertain = start.uncertain;
    if (uncertain) {
      const settled = await send(uncertain);
      if (settled === "unknown") return;
      patch(key, { uncertain: null });
      if (settled === "refused") return;
      // A save keeps the block's language: one that settles in another
      // language is no base for the draft.
      if (settled.base.language !== uncertain.base.language) {
        patch(key, { error: CODE_CONFLICT_MESSAGE, conflict: true });
        return;
      }
      from = settled;
      patch(key, (draft) => ({
        base: settled.base,
        known: Math.max(draft.known, settled.known),
        // The code as stored (characters Postgres cannot hold are dropped).
        code: draft.code === uncertain.code ? settled.base.code : draft.code,
      }));
    }
    const current = drafts.get(key);
    if (!current || current.code === from.base.code) return;
    const request = { code: current.code, base: from.base };
    const result = await send(request);
    if (result === "unknown") patch(key, { uncertain: request });
    if (typeof result !== "object") return;
    patch(key, (draft) => ({
      base: result.base,
      known: Math.max(draft.known, result.known),
      code: draft.code === request.code ? result.base.code : draft.code,
    }));
  } finally {
    patch(key, { saving: false });
  }
}

// Leaving the page with work the server may not have asks first.
let guarding = false;
function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Older browsers ask only when it is set.
  event.returnValue = true;
}
function guardLeave() {
  if (typeof window === "undefined") return;
  const needed = [...drafts.values()].some((draft) => unsaved(draft) || draft.saving);
  if (needed === guarding) return;
  guarding = needed;
  if (needed) window.addEventListener("beforeunload", onBeforeUnload);
  else window.removeEventListener("beforeunload", onBeforeUnload);
}
