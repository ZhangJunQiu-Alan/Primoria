#!/usr/bin/env tsx

import { readFileSync } from "node:fs";
import { join } from "node:path";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function read(path: string) {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function main() {
  const view = read("src/components/course/code-block-view.tsx");
  const drafts = read("src/components/course/code-drafts.ts");
  const blockRenderer = read("src/components/course/block-renderer.tsx");
  const detail = read("src/components/course/course-detail-client.tsx");
  const route = read("src/app/api/courses/[id]/blocks/[blockId]/route.ts");
  const store = read("src/lib/courses/store.ts");
  const worker = read("src/lib/code-runner/worker.ts");
  const index = read("src/lib/code-runner/index.ts");
  const types = read("src/lib/courses/types.ts");

  // CodeBlock type carries originalCode for restore.
  assert(types.includes("originalCode?: string"), "CodeBlock type has originalCode field");

  // Run button only appears for runnable languages.
  assert(view.includes("const lang = runnableLanguage("), "view gates on runnable language");
  assert(view.includes("keep the read-only view"), "non-runnable languages stay read-only");

  // Editor + the three actions exist.
  assert(view.includes("@uiw/react-codemirror"), "view uses CodeMirror editor");
  const copy = read("src/components/course/block-copy.ts");
  assert(view.includes("copy.run") && copy.includes('run: "▶ Run"') && copy.includes('run: "▶ 运行"'), "view has Run button in the course's language");
  assert(view.includes("copy.restore") && copy.includes("恢复初始代码"), "view has restore-original button");
  assert(view.includes("handleSave"), "view has save handler");
  assert(view.includes("copy.loadingRuntime") && copy.includes("正在加载运行环境"), "view surfaces the Pyodide loading status");

  // Edits are a draft kept outside the editor, saved via PATCH from its base.
  assert(drafts.includes("method: \"PATCH\""), "save uses PATCH");
  assert(drafts.includes("draft.code !== draft.base.code || draft.uncertain !== null"), "a draft with edits or an unsettled save is unsaved");
  // A rewrite is shown only when nothing would be lost (no unsaved work, no
  // save on its way) and the reader's lesson is as new as the last save.
  assert(drafts.includes("unsaved(draft) || draft.saving || draft.conflict"), "a refused draft stays unresolved, whatever its code");
  assert(drafts.includes("unresolved(draft) || (lessonVersion ?? 0) < draft.known"), "the editor shows the draft until it is safe to show the block");
  assert(drafts.includes("beforeunload"), "unsaved drafts ask before the page is left");
  assert(view.includes("runnableLanguage(draft ? draft.base.language : block.language)"), "a draft keeps its editor through a rewrite into another language");
  assert(detail.includes("<CodeDraftRecovery course={course} />"), "the reader offers drafts whose block is gone");
  assert(detail.includes("<CodeDraftRecovery course={course} removed />"), "a removed course still offers its drafts");
  assert(view.includes("useLayoutEffect") && view.includes("onCreateEditor"), "the editor takes in a new value in the commit that shows it");

  // Saved code is lifted into the parent course state (Copilot context + remount).
  assert(drafts.includes("target.onSaved?.(lesson as Lesson)"), "the stored lesson goes to the reader on save");
  assert(drafts.includes("body: JSON.stringify({ type: \"code\", code: save.code, base: save.base, ...(created === null ? {} : { lessonCreatedAt: created }) })"), "save names the source and the lesson creation it was made from");
  assert(blockRenderer.includes("onSaved={onLessonSaved}"), "block-renderer threads the save callback");
  assert(blockRenderer.includes("lessonVersion={lessonVersion}"), "block-renderer threads the lesson version");
  assert(detail.includes("applySavedLesson(prev, lesson)") && detail.includes("onLessonSaved={applySaved}"), "course detail keeps the newer copy of a saved lesson");

  // Output panel renders stdout/stderr/images.
  assert(view.includes("course-code-output-image"), "view renders matplotlib images");
  assert(view.includes("course-code-output-stderr"), "view renders stderr");

  // Runner kernel: 5s timeout + worker terminate.
  assert(index.includes("EXEC_TIMEOUT_MS = 5000"), "runner enforces a 5s execution timeout");
  assert(index.includes("killWorker()"), "runner terminates the worker on timeout");
  // Execution clock starts only when the worker reports "running" — Pyodide
  // cold-load must not count toward the 5s exec timeout.
  assert(index.includes('data.phase === "running") armExecTimer()'), "exec timer starts at running, not at dispatch");
  assert(index.includes("LOAD_TIMEOUT_MS"), "runtime load has its own generous watchdog");
  // Concurrent runs must be serialized (shared worker + timeout correctness).
  assert(index.includes("queue.then(exec, exec)"), "runner serializes concurrent runs on a queue");

  // Worker: blocks input(), forces AGG backend, captures console.
  assert(worker.includes("暂不支持输入"), "python harness blocks input()");
  assert(worker.includes("MPLBACKEND") && worker.includes("AGG"), "matplotlib forced to AGG backend");
  assert(worker.includes("loadPackagesFromImports"), "python auto-loads imported packages");
  // Unimplemented console.* methods must be no-ops, not crashes.
  assert(worker.includes("new Proxy(sink"), "JS console proxies unknown methods to a no-op");

  // PATCH route: code branch + auth + originalCode backfill.
  assert(route.includes('z.literal("code")'), "route accepts code patches");
  assert(route.includes("requireAuthUser"), "route resolves auth and owner in one session lookup");
  assert(route.includes("const ownerId = user?.id ?? null"), "route passes the resolved owner into the store helper");
  assert(route.includes("if (denied) return denied"), "route returns 401 on expired session, not 404");
  assert(route.includes("block_changed:") && route.includes("code: result.reason, lesson: result.lesson }, { status: 409 }"), "route maps a block of another type to 409");
  // Single-read save: backfill lives in the store helper, route calls it once.
  assert(route.includes("saveCodeBlockSource"), "route uses the single-read save helper");
  assert(!route.includes("getCourse"), "route no longer double-reads the course");
  assert(store.includes("export function saveCodeBlockSource"), "store exposes single-read code-block save");
  assert(store.includes("current.originalCode ?? current.code"), "store backfills originalCode on first save");

  console.log("code-block-view-static.unit: OK");
}

main();
