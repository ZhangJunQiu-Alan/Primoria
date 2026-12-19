"use client";

import { useState, useSyncExternalStore } from "react";
import type { Course } from "@/lib/courses/types";
import { codeDraftsOf, codeDraftsRevision, discardCodeDraft, subscribeCodeDrafts, unsaved } from "@/components/course/code-drafts";

/** Code a learner edited in a block the course no longer has as code (the
 * assistant rewrote it into another type, removed it, or its lesson is being
 * written again): no editor shows it, so it is offered here to copy before
 * it is dropped. */
export function CodeDraftRecovery({ course }: { course: Course }) {
  useSyncExternalStore(subscribeCodeDrafts, codeDraftsRevision, codeDraftsRevision);
  const [copied, setCopied] = useState<string | null>(null);
  const codeBlocks = new Set(
    course.lessons.flatMap((lesson) => lesson.blocks ?? []).filter((block) => block.type === "code").map((block) => block.id),
  );
  const orphans = codeDraftsOf(course.id).filter(({ blockId, draft }) => !codeBlocks.has(blockId) && (unsaved(draft) || draft.saving));
  if (orphans.length === 0) return null;
  return (
    <div className="code-draft-recovery" role="alert">
      {orphans.map(({ key, draft }) => (
        <div key={key} className="code-draft-recovery-item">
          <p>你修改过的一个代码块已被改成别的内容或删除（例如 AI 助手改写了课程），修改没有保存。可以先复制，再丢弃。</p>
          <pre className="code-card">{draft.code}</pre>
          <div className="course-code-actions">
            <button
              type="button"
              className="course-code-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(draft.code).then(() => setCopied(key), () => setCopied(null));
              }}
            >
              {copied === key ? "已复制" : "复制代码"}
            </button>
            <button type="button" className="course-code-btn" onClick={() => discardCodeDraft(key)} disabled={draft.saving}>
              丢弃
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
