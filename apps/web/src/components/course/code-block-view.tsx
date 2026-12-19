"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import type { EditorView } from "@uiw/react-codemirror";
import type { CodeBlock, Lesson } from "@/lib/courses/types";
import { CourseMarkdown } from "@/components/course/course-markdown";
import { fill, useBlockCopy, type BlockCopy } from "@/components/course/block-copy";
import { runnableLanguage, type RunPhase, type RunResult } from "@/lib/code-runner";
import {
  codeDraftKey,
  editCodeDraft,
  loadLatestCode,
  getCodeDraft,
  pruneCodeDraft,
  saveCodeDraft,
  showCodeDraftBlock,
  showsDraft,
  subscribeCodeDrafts,
  unsaved,
  type CodeDraft,
  type CodeDraftError,
} from "@/components/course/code-drafts";

const CodeMirror = dynamic(() => import("@uiw/react-codemirror"), { ssr: false });

function phaseLabel(phase: RunPhase, copy: BlockCopy["code"]): string {
  return phase === "loading-runtime" ? copy.loadingRuntime : copy.running;
}

function editorText(code: string): string {
  return code.replace(/\r\n?/g, "\n");
}

function saveErrorText(error: CodeDraftError, copy: BlockCopy["code"]): string {
  if (error.kind === "conflict") return copy.conflict;
  if (error.kind === "unknown") return copy.unknown;
  if (error.kind === "refresh") return copy.refreshFailed;
  return error.message ?? fill(copy.saveFailed, { status: error.status });
}

/** The learner's draft of this block, if the editor shows one (see showsDraft). */
function useShownDraft(key: string | null, lessonVersion: number | undefined): CodeDraft | null {
  const draft = useSyncExternalStore(
    subscribeCodeDrafts,
    () => (key ? getCodeDraft(key) : undefined),
    () => undefined,
  );
  return showsDraft(draft, lessonVersion) ? draft : null;
}

export function CodeBlockView({
  block,
  courseId,
  lessonVersion,
  lessonCreatedAt,
  onSaved,
}: {
  block: CodeBlock;
  courseId?: string;
  /** The version of the reader's copy of the block's lesson. */
  lessonVersion?: number;
  /** When that lesson was created: drafts belong to one creation of it. */
  lessonCreatedAt?: number;
  /** Each save's lesson as stored, for the reader's copy of the course. */
  onSaved?: (lesson: Lesson) => void;
}) {
  const key = courseId ? codeDraftKey(courseId, block.id, lessonCreatedAt) : null;
  const draft = useShownDraft(key, lessonVersion);
  // While mounted, the reader shows this block in this creation of its lesson.
  useEffect(() => (key ? showCodeDraftBlock(key) : undefined), [key]);
  // A draft keeps its editor, in the language it was written in, when the
  // block is rewritten into one that cannot run here.
  const lang = runnableLanguage(draft ? draft.base.language : block.language);

  if (!lang) {
    // Non-runnable languages (C, SQL, pseudocode, …) keep the read-only view.
    return (
      <>
        <CourseMarkdown markdown={block.explanation} className="course-block-text" />
        <pre className="code-card course-code">
          <span className="course-code-lang">{block.language}</span>
          <code>{block.code}</code>
        </pre>
      </>
    );
  }

  return (
    <RunnableCodeBlock
      block={block}
      courseId={courseId}
      draftKey={key}
      draft={draft}
      lessonVersion={lessonVersion}
      language={lang}
      onSaved={onSaved}
    />
  );
}

function RunnableCodeBlock({
  block,
  courseId,
  draftKey,
  draft,
  lessonVersion,
  language,
  onSaved,
}: {
  block: CodeBlock;
  courseId?: string;
  draftKey: string | null;
  draft: CodeDraft | null;
  lessonVersion?: number;
  language: "python" | "javascript";
  onSaved?: (lesson: Lesson) => void;
}) {
  const copy = useBlockCopy().code;
  // The AI-generated original, used by "restore original". block.code may already
  // be a user edit (originalCode is backfilled on first save).
  const originalCode = useMemo(() => block.originalCode ?? block.code, [block.originalCode, block.code]);

  // With a course, edits are a draft kept outside the editor (code-drafts.ts);
  // shown while it has unsaved work, otherwise the block as the reader has it
  // (so a rewrite is taken in only when nothing would be lost). Without one
  // (a shared course), edits only run.
  const [localCode, setLocalCode] = useState<string | null>(null);
  const code = draftKey ? (draft ? draft.code : block.code) : (localCode ?? block.code);
  const shownLanguage = draft ? draft.base.language : block.language;
  const [phase, setPhase] = useState<RunPhase | null>(null);
  const [output, setOutput] = useState<RunResult | null>(null);

  const dirty = !!draft && unsaved(draft);
  const saving = !!draft?.saving;
  const conflict = !!draft?.conflict;
  // Taking the latest version: the draft is about to be replaced, so nothing
  // is typed, saved or restored into it meanwhile.
  const loading = !!draft?.loading;
  const running = phase !== null;
  const canSave = !!courseId && !!draftKey && dirty && !saving && !loading;
  const canRestore = editorText(code) !== editorText(originalCode) && !loading;
  // CodeMirror keeps "\n" line breaks: the editor is given and compared with
  // that form of the code (the draft and its base keep the source as stored).
  const editorCode = useMemo(() => editorText(code), [code]);

  // The editor shows `code` in the same commit that changes it for any reason
  // but the learner's typing (a rewrite taken in, a draft discarded). Left to
  // CodeMirror's wrapper, a value that arrives while the learner is typing is
  // applied ~200 ms later: keys typed meanwhile go into the old text but
  // would start a draft from the new block, and the late update would then
  // show text the draft does not hold.
  const view = useRef<EditorView | null>(null);
  const syncing = useRef(false);
  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const shown = editor.state.doc.toString();
    if (shown === editorCode) return;
    syncing.current = true;
    try {
      editor.dispatch({ changes: { from: 0, to: shown.length, insert: editorCode } });
    } finally {
      syncing.current = false;
    }
  }, [editorCode]);

  // What the editor showed at the last commit, for keys typed before the
  // next one (a stale closure would start a draft from an older block).
  const shownState = useRef({ draft, block, lessonVersion });
  useLayoutEffect(() => {
    shownState.current = { draft, block, lessonVersion };
  });

  // A draft the reader has caught up with is forgotten.
  useEffect(() => {
    if (!draftKey) return;
    pruneCodeDraft(draftKey, lessonVersion);
    return () => pruneCodeDraft(draftKey, lessonVersion);
  }, [draftKey, lessonVersion, draft]);

  const extensions = useMemo(
    () => [language === "python" ? python() : javascript()],
    [language],
  );

  const handleChange = useCallback((next: string) => {
    if (syncing.current) return;
    if (!draftKey) {
      setLocalCode(next);
      return;
    }
    const shown = shownState.current;
    // Typed into the draft the editor showed, or into the block (a new draft
    // from it, replacing any the editor no longer showed).
    if (shown.draft && getCodeDraft(draftKey)) editCodeDraft(draftKey, next, null);
    else editCodeDraft(draftKey, next, { base: { code: shown.block.code, language: shown.block.language }, known: shown.lessonVersion ?? 0 });
  }, [draftKey]);

  const handleRun = useCallback(async () => {
    setOutput(null);
    setPhase("running");
    try {
      const { runCode } = await import("@/lib/code-runner");
      const result = await runCode(language, code, { onStatus: setPhase });
      setOutput(result);
    } catch (e) {
      setOutput({ status: "error", chunks: [], errorMessage: String(e) });
    } finally {
      setPhase(null);
    }
  }, [code, language]);

  const handleSave = useCallback(() => {
    if (!courseId || !draftKey) return;
    void saveCodeDraft(draftKey, { courseId, blockId: block.id, onSaved });
  }, [block.id, courseId, draftKey, onSaved]);

  const handleRestore = useCallback(() => {
    handleChange(originalCode);
  }, [handleChange, originalCode]);

  return (
    <>
      <CourseMarkdown markdown={block.explanation} className="course-block-text" />
      <div className="course-code-runner" data-language={language}>
        <div className="course-code-editor">
          <CodeMirror
            value={editorCode}
            extensions={extensions}
            editable={!running && !loading}
            onChange={handleChange}
            onCreateEditor={(created: EditorView) => { view.current = created; }}
            basicSetup={{ lineNumbers: true, highlightActiveLine: false, foldGutter: false }}
            height="auto"
          />
        </div>

        <div className="course-code-toolbar">
          <span className="course-code-lang">{shownLanguage}</span>
          <div className="course-code-actions">
            <button type="button" className="course-code-btn run" onClick={handleRun} disabled={running}>
              {running ? phaseLabel(phase!, copy) : copy.run}
            </button>
            <button type="button" className="course-code-btn save" onClick={handleSave} disabled={!canSave}>
              {saving ? copy.saving : dirty || conflict ? copy.save : copy.saved}
            </button>
            <button
              type="button"
              className="course-code-btn restore"
              onClick={handleRestore}
              disabled={!canRestore}
              title={copy.restoreTitle}
            >
              {copy.restore}
            </button>
          </div>
        </div>

        {draft?.error ? (
          <div className="course-code-save-error">
            {saveErrorText(draft.error, copy)}
            {draft.conflict && draftKey ? (
              <button
                type="button"
                className="course-code-btn discard"
                onClick={() => { if (courseId) void loadLatestCode(draftKey, { courseId, blockId: block.id, onSaved }); }}
                disabled={saving || draft.loading}
              >
                {loading ? copy.loadingLatest : copy.loadLatest}
              </button>
            ) : null}
          </div>
        ) : null}

        {(output || running) && (
          <OutputPanel output={output} running={running} phase={phase} copy={copy} />
        )}
      </div>
    </>
  );
}

function OutputPanel({
  output,
  running,
  phase,
  copy,
}: {
  output: RunResult | null;
  running: boolean;
  phase: RunPhase | null;
  copy: BlockCopy["code"];
}) {
  return (
    <div className={`course-code-output${output ? ` is-${output.status}` : " is-running"}`}>
      <div className="course-code-output-head">
        <span>{copy.output}</span>
        {running ? <span className="course-code-output-status">{phaseLabel(phase ?? "running", copy)}</span> : null}
        {output && output.status === "timeout" ? (
          <span className="course-code-output-status error">{copy.timedOut}</span>
        ) : null}
        {output && output.status === "error" ? (
          <span className="course-code-output-status error">{copy.failed}</span>
        ) : null}
      </div>
      <div className="course-code-output-body">
        {output?.errorMessage && output.chunks.length === 0 ? (
          <pre className="course-code-output-stderr">{output.errorMessage}</pre>
        ) : null}
        {output?.chunks.map((chunk, i) => {
          if (chunk.kind === "image") {
            return (
              // eslint-disable-next-line @next/next/no-img-element -- base64 data URL, not optimizable by next/image
              <img
                key={i}
                className="course-code-output-image"
                src={`data:${chunk.mime};base64,${chunk.dataBase64}`}
                alt={copy.imageAlt}
              />
            );
          }
          return (
            <pre key={i} className={chunk.kind === "stderr" ? "course-code-output-stderr" : "course-code-output-stdout"}>
              {chunk.text}
            </pre>
          );
        })}
        {output && output.chunks.length === 0 && !output.errorMessage ? (
          <pre className="course-code-output-stdout course-code-output-empty">{copy.noOutput}</pre>
        ) : null}
      </div>
    </div>
  );
}
