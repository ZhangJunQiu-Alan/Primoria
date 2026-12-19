import { describe, expect, it } from "vitest";
import { applySavedLesson, mergeCourseSnapshot } from "@/lib/courses/reader-merge";
import type { Course, Lesson } from "@/lib/courses/types";

// The reader keeps, of two copies of a lesson, the one with the higher
// version, whichever order the server's answers arrive in.

const lesson = (id: string, version: number, text: string) =>
  ({ id, version, status: "generated", blocks: [{ id: `${id}-b`, type: "text", content: text }] }) as unknown as Lesson;
const course = (...lessons: Lesson[]) => ({ id: "c1", title: "Course", lessons }) as unknown as Course;
const textOf = (c: Course, id: string) => (c.lessons.find((entry) => entry.id === id)?.blocks?.[0] as { content: string } | undefined)?.content;

describe("a whole course given to the reader", () => {
  it("keeps a lesson the reader holds at a higher version", () => {
    const held = course(lesson("l1", 3, "saved by the learner"), lesson("l2", 1, "old"));
    const incoming = course(lesson("l1", 2, "read before the save"), lesson("l2", 2, "new"));
    const merged = mergeCourseSnapshot(held, incoming);
    expect(textOf(merged, "l1")).toBe("saved by the learner");
    expect(textOf(merged, "l2")).toBe("new");
  });

  it("takes the incoming copy at the same version (later progress or titles)", () => {
    const held = course(lesson("l1", 2, "same"));
    const incoming = course({ ...lesson("l1", 2, "same"), progress: "completed" } as Lesson);
    expect(mergeCourseSnapshot(held, incoming)).toBe(incoming);
  });

  it("drops lessons the server no longer has and adds new ones", () => {
    const held = course(lesson("l1", 5, "a"), lesson("gone", 9, "removed"));
    const incoming = course(lesson("l1", 5, "a"), lesson("l3", 1, "added"));
    const merged = mergeCourseSnapshot(held, incoming);
    expect(merged.lessons.map((entry) => entry.id)).toEqual(["l1", "l3"]);
  });

  it("takes another course whole", () => {
    const incoming = { ...course(lesson("l1", 1, "x")), id: "c2" } as Course;
    expect(mergeCourseSnapshot(course(lesson("l1", 9, "y")), incoming)).toBe(incoming);
  });
});

describe("a saved lesson given to the reader", () => {
  it("applies only over an older copy", () => {
    const held = course(lesson("l1", 2, "before"), lesson("l2", 1, "other"));
    const applied = applySavedLesson(held, lesson("l1", 3, "saved"));
    expect(textOf(applied, "l1")).toBe("saved");
    expect(applied.lessons[1]).toBe(held.lessons[1]);
    expect(applySavedLesson(applied, lesson("l1", 3, "saved again"))).toBe(applied);
    expect(applySavedLesson(applied, lesson("l1", 2, "late"))).toBe(applied);
    expect(applySavedLesson(applied, lesson("unknown", 7, "x"))).toBe(applied);
  });

  it("is not undone by a whole course read before the save, nor undoes a later rewrite", () => {
    // A save answered (version 2), then the assistant panel's course read
    // before it (version 1) arrives.
    let held = applySavedLesson(course(lesson("l1", 1, "original")), lesson("l1", 2, "learner"));
    held = mergeCourseSnapshot(held, course(lesson("l1", 1, "original")));
    expect(textOf(held, "l1")).toBe("learner");
    // The assistant rewrote the block after it (version 3); the answer of an
    // earlier save (version 2) arrives last.
    held = mergeCourseSnapshot(held, course(lesson("l1", 3, "rewritten")));
    held = applySavedLesson(held, lesson("l1", 2, "learner"));
    expect(textOf(held, "l1")).toBe("rewritten");
  });
});
