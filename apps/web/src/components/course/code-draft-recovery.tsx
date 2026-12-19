"use client";

import { useState, useSyncExternalStore } from "react";
import type { Course } from "@/lib/courses/types";
import { blockCopyFor } from "@/components/course/block-copy";
import { codeDraftKey, codeDraftsOf, codeDraftsRevision, discardCodeDraft, subscribeCodeDrafts, unresolved } from "@/components/course/code-drafts";

/** Code a learner edited in a block the course no longer has as code (the
 * assistant rewrote it into another type, removed it, or its lesson is being
 * written again), or in a course that was removed: no editor shows it, so it
 * is offered here to copy before it is dropped. */
export function CodeDraftRecovery({ course, removed = false }: { course: Course; removed?: boolean }) {
  useSyncExternalStore(subscribeCodeDrafts, codeDraftsRevision, codeDraftsRevision);
  const [copied, setCopied] = useState<string | null>(null);
  // The drafts an editor can show: code blocks of the lessons as they are now,
  // each of its own lesson's creation.
  const shown = new Set(
    removed
      ? []
      : course.lessons.flatMap((lesson) =>
          (lesson.blocks ?? []).filter((block) => block.type === "code").map((block) => codeDraftKey(course.id, block.id, lesson.createdAt))),
  );
  const orphans = codeDraftsOf(course.id).filter(({ key, draft }) => !shown.has(key) && unresolved(draft));
  if (orphans.length === 0) return null;
  const copy = blockCopyFor(course.language).recovery;
  return (
    <div className="code-draft-recovery" role="alert">
      {orphans.map(({ key, draft }) => (
        <div key={key} className="code-draft-recovery-item">
          <p>{removed ? copy.removed : copy.changed}</p>
          <pre className="code-card">{draft.code}</pre>
          <div className="course-code-actions">
            <button
              type="button"
              className="course-code-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(draft.code).then(() => setCopied(key), () => setCopied(null));
              }}
            >
              {copied === key ? copy.copied : copy.copy}
            </button>
            <button type="button" className="course-code-btn" onClick={() => discardCodeDraft(key)} disabled={draft.saving}>
              {copy.discard}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
