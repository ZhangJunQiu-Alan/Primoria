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
  readonly error: CodeDraftError | null;
  /** A save was refused (the block changed since the draft's base) or a lost
   * save could not be settled: the draft is kept, whatever its code, until the
   * learner takes the latest version or a later save lands. */
  readonly conflict: boolean;
  /** The last refusal brought the lesson as the server holds it, and the reader
   * has it: taking the latest version is dropping the draft. */
  readonly latest: boolean;
  /** The latest version is being fetched. */
  readonly loading: boolean;
};

/** Why the last save did not go through; the editor words it in the course's
 * language. A refusal the server explains carries its message. */
export type CodeDraftError =
  | { kind: "conflict" }
  | { kind: "unknown" }
  | { kind: "failed"; status: number; message: string | null }
  | { kind: "refresh" };

const drafts = new Map<string, CodeDraft>();
const listeners = new Set<() => void>();
// The course each open reader holds, read as it takes in snapshots and saves
// (ahead of React rendering them; see course-detail-client).
const readers = new Map<string, () => { lessons: Lesson[] }>();

/** The reader of a course hands over its course; call the result when it closes. */
export function readCodeDraftsFrom(courseId: string, read: () => { lessons: Lesson[] }): () => void {
  readers.set(courseId, read);
  return () => {
    if (readers.get(courseId) === read) readers.delete(courseId);
  };
}

/** Whether the course's open reader holds the block as code in that creation
 * of its lesson, at least as new as `read` (a reader opened again since the
 * read began may not have been given it). */
function readerHolds(courseId: string, blockId: string, created: number | null, read: Lesson): boolean {
  const lessons = readers.get(courseId)?.().lessons ?? [];
  const holder = lessons.find((lesson) => lesson.blocks?.some((block) => block.id === blockId));
  return holder?.blocks?.find((block) => block.id === blockId)?.type === "code"
    && (created === null || holder.createdAt === created)
    && holder.id === read.id && holder.version >= read.version;
}
let revision = 0;

/** A draft belongs to a block of one creation of its lesson: a lesson removed
 * and created again (folder sync) can reuse its id and its blocks' ids, and a
 * draft of the removed one must not stand in for the new block. */
export const codeDraftKey = (courseId: string, blockId: string, lessonCreatedAt?: number | null) =>
  JSON.stringify([courseId, blockId, lessonCreatedAt ?? null]);

/** Work the server may not have: edits not saved, or a save not settled. */
export function unsaved(draft: CodeDraft): boolean {
  return draft.code !== draft.base.code || draft.uncertain !== null;
}

/** Work the learner has not settled: unsaved, on its way, or refused. Such a
 * draft is kept, shown (or offered for recovery) and guarded on leaving. */
export function unresolved(draft: CodeDraft): boolean {
  return unsaved(draft) || draft.saving || draft.conflict;
}

/** Whether the editor shows the draft rather than the block as the reader
 * holds it: while the draft is unresolved, and until the reader's lesson is
 * as new as the draft's last save. A reader's block newer than that (a
 * rewrite while the save was on its way) is shown once nothing is unsaved. */
export function showsDraft(draft: CodeDraft | undefined, lessonVersion: number | undefined): draft is CodeDraft {
  return !!draft && (unresolved(draft) || (lessonVersion ?? 0) < draft.known);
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

/** The drafts of one course's blocks. */
export function codeDraftsOf(courseId: string): { key: string; draft: CodeDraft }[] {
  return [...drafts.entries()].flatMap(([key, draft]) => {
    const [owner] = JSON.parse(key) as [string];
    return owner === courseId ? [{ key, draft }] : [];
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
  set(key, { code, base: seed.base, known: seed.known, uncertain: null, saving: false, error: null, conflict: false, latest: false, loading: false });
}

/** Drop the draft (the learner chose the latest version). Not while a save
 * of it is on its way. */
export function discardCodeDraft(key: string) {
  const draft = drafts.get(key);
  if (draft && !draft.saving && !draft.loading) set(key, undefined);
}

/** The learner takes the latest version of a refused draft's block. When the
 * refusal did not bring it (an answer cut short, a refusal of another kind),
 * the course is read first and every lesson goes to the reader; the draft is
 * dropped only once the reader has the block as the server holds it. A block
 * no longer code there, or in another creation of its lesson, leaves the draft
 * for recovery, and so does a read overtaken by one the reader took in that
 * removed or recreated the lesson (rendered or not); a failed read keeps it. */
export async function loadLatestCode(
  key: string,
  target: { courseId: string; blockId: string; onSaved?: (lesson: Lesson) => void },
): Promise<void> {
  const draft = drafts.get(key);
  if (!draft || draft.saving || draft.loading) return;
  if (draft.latest) {
    set(key, undefined);
    return;
  }
  // The refusal stays shown, with its button saying the version is loading.
  patch(key, { loading: true });
  let lessons: Lesson[] | null = null;
  try {
    const res = await fetch(`/api/courses/${target.courseId}`, { cache: "no-store" });
    const data = res.ok ? ((await res.json().catch(() => null)) as { course?: { lessons?: unknown } } | null) : null;
    const listed = data?.course?.lessons;
    if (Array.isArray(listed)) {
      lessons = listed.filter((lesson): lesson is Lesson =>
        !!lesson && typeof lesson.id === "string" && typeof lesson.version === "number" && (lesson.blocks === null || Array.isArray(lesson.blocks)));
    }
  } catch {
    lessons = null;
  }
  if (!lessons) {
    patch(key, { loading: false, error: { kind: "refresh" } });
    return;
  }
  for (const lesson of lessons) target.onSaved?.(lesson);
  // Dropped only for the same block of the same creation of its lesson, in
  // the read and in the reader's course once it has taken the read in.
  const [, , created] = JSON.parse(key) as [string, string, number | null];
  const holder = lessons.find((lesson) => lesson.blocks?.some((block) => block.id === target.blockId));
  const held = holder?.blocks?.find((block) => block.id === target.blockId);
  const current = !!holder && held?.type === "code" && (created === null || holder.createdAt === created)
    && readerHolds(target.courseId, target.blockId, created, holder);
  // Edited while the course was read (the editor is read-only then, but a
  // change may still come through): those edits are kept. The next "load the
  // latest" drops them at once only if the reader now has the block as the
  // server holds it; otherwise it reads the course again.
  const now = drafts.get(key);
  if (now && (now.code !== draft.code || now.uncertain !== draft.uncertain)) {
    patch(key, { loading: false, latest: current, error: { kind: "conflict" } });
    return;
  }
  if (current) set(key, undefined);
  else patch(key, { loading: false });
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
  if (!start || start.saving || start.loading || !unsaved(start)) return;
  // The lesson creation the draft belongs to (see codeDraftKey).
  const [, , created] = JSON.parse(key) as [string, string, number | null];
  // A refusal stays until a save lands (it may be refused again); the lesson
  // it brought may be older than what this save leaves on the server.
  patch(key, { saving: true, error: null, latest: false });

  // Saved: what the server now holds. Refused: nothing was written (the error
  // says why). Unknown: it may have landed.
  const send = async (save: CodeSave): Promise<Sent> => {
    let res: Response;
    try {
      res = await fetch(`/api/courses/${target.courseId}/blocks/${target.blockId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "code", code: save.code, base: save.base, ...(created === null ? {} : { lessonCreatedAt: created }) }),
      });
    } catch {
      patch(key, { error: { kind: "unknown" } });
      return "unknown";
    }
    const data = (await res.json().catch(() => null)) as
      | { error?: string; block?: Partial<CodeBlock>; lesson?: Partial<Lesson> }
      | null;
    const lesson = data?.lesson;
    const lessonOk = !!lesson && typeof lesson.id === "string" && typeof lesson.version === "number" && Array.isArray(lesson.blocks);
    if (res.ok) {
      const saved = data?.block;
      if (!saved || saved.id !== target.blockId || saved.type !== "code" || typeof saved.code !== "string" || typeof saved.language !== "string" || !lessonOk) {
        patch(key, { error: { kind: "unknown" } });
        return "unknown";
      }
      target.onSaved?.(lesson as Lesson);
      patch(key, { conflict: false });
      return { base: { code: saved.code, language: saved.language }, known: (lesson as Lesson).version };
    }
    // A refusal carries the lesson as it is now, so "载入最新版本" shows what
    // the server holds rather than the reader's older copy.
    if (lessonOk) target.onSaved?.(lesson as Lesson);
    if (res.status === 409) patch(key, { error: { kind: "conflict" }, conflict: true, latest: lessonOk });
    else patch(key, { error: { kind: "failed", status: res.status, message: typeof data?.error === "string" && data.error ? data.error : null }, latest: lessonOk });
    return res.status >= 500 ? "unknown" : "refused";
  };

  try {
    let from = { base: start.base, known: start.known };
    const uncertain = start.uncertain;
    if (uncertain) {
      const settled = await send(uncertain);
      if (settled === "unknown") return;
      if (settled === "refused") {
        // Whether the lost save landed is not known: the draft, even one put
        // back to its base, stays until the learner takes the latest version.
        patch(key, (draft) => ({ uncertain: null, conflict: true, error: draft.error ?? { kind: "conflict" } }));
        return;
      }
      patch(key, { uncertain: null });
      // A save keeps the block's language: one that settles in another
      // language is no base for the draft.
      if (settled.base.language !== uncertain.base.language) {
        patch(key, { error: { kind: "conflict" }, conflict: true });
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
  const needed = [...drafts.values()].some(unresolved);
  if (needed === guarding) return;
  guarding = needed;
  if (needed) window.addEventListener("beforeunload", onBeforeUnload);
  else window.removeEventListener("beforeunload", onBeforeUnload);
}
