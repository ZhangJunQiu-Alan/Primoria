"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import type { CodeBlock, Lesson } from "@/lib/courses/types";
import { CourseMarkdown } from "@/components/course/course-markdown";
import { runnableLanguage, type RunPhase, type RunResult } from "@/lib/code-runner";
import {
  codeDraftKey,
  discardCodeDraft,
  editCodeDraft,
  getCodeDraft,
  pruneCodeDraft,
  saveCodeDraft,
  showsDraft,
  subscribeCodeDrafts,
  unsaved,
  type CodeDraft,
} from "@/components/course/code-drafts";

const CodeMirror = dynamic(() => import("@uiw/react-codemirror"), { ssr: false });

function phaseLabel(phase: RunPhase): string {
  return phase === "loading-runtime" ? "正在加载运行环境…" : "运行中…";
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
  onSaved,
}: {
  block: CodeBlock;
  courseId?: string;
  /** The version of the reader's copy of the block's lesson. */
  lessonVersion?: number;
  /** Each save's lesson as stored, for the reader's copy of the course. */
  onSaved?: (lesson: Lesson) => void;
}) {
  const key = courseId ? codeDraftKey(courseId, block.id) : null;
  const draft = useShownDraft(key, lessonVersion);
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
  const running = phase !== null;
  const canSave = !!courseId && !!draftKey && dirty && !saving;
  const canRestore = code !== originalCode;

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
    if (!draftKey) {
      setLocalCode(next);
      return;
    }
    editCodeDraft(draftKey, next, draft ? null : { base: { code: block.code, language: block.language }, known: lessonVersion ?? 0 });
  }, [block.code, block.language, draft, draftKey, lessonVersion]);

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
            value={code}
            extensions={extensions}
            editable={!running}
            onChange={handleChange}
            basicSetup={{ lineNumbers: true, highlightActiveLine: false, foldGutter: false }}
            height="auto"
          />
        </div>

        <div className="course-code-toolbar">
          <span className="course-code-lang">{shownLanguage}</span>
          <div className="course-code-actions">
            <button type="button" className="course-code-btn run" onClick={handleRun} disabled={running}>
              {running ? phaseLabel(phase!) : "▶ 运行"}
            </button>
            <button type="button" className="course-code-btn save" onClick={handleSave} disabled={!canSave}>
              {saving ? "保存中…" : dirty ? "保存 *" : "已保存"}
            </button>
            <button
              type="button"
              className="course-code-btn restore"
              onClick={handleRestore}
              disabled={!canRestore}
              title="恢复 AI 生成的初始代码"
            >
              恢复初始代码
            </button>
          </div>
        </div>

        {draft?.error ? (
          <div className="course-code-save-error">
            {draft.error}
            {draft.conflict && draftKey ? (
              <button type="button" className="course-code-btn discard" onClick={() => discardCodeDraft(draftKey)} disabled={saving}>
                载入最新版本
              </button>
            ) : null}
          </div>
        ) : null}

        {(output || running) && (
          <OutputPanel output={output} running={running} phase={phase} />
        )}
      </div>
    </>
  );
}

function OutputPanel({
  output,
  running,
  phase,
}: {
  output: RunResult | null;
  running: boolean;
  phase: RunPhase | null;
}) {
  return (
    <div className={`course-code-output${output ? ` is-${output.status}` : " is-running"}`}>
      <div className="course-code-output-head">
        <span>输出</span>
        {running ? <span className="course-code-output-status">{phaseLabel(phase ?? "running")}</span> : null}
        {output && output.status === "timeout" ? (
          <span className="course-code-output-status error">已超时</span>
        ) : null}
        {output && output.status === "error" ? (
          <span className="course-code-output-status error">出错</span>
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
                alt="运行生成的图像"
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
          <pre className="course-code-output-stdout course-code-output-empty">（无输出）</pre>
        ) : null}
      </div>
    </div>
  );
}
