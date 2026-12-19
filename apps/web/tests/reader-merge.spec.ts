import { describe, expect, it } from "vitest";
import { applySavedLesson, mergeCourseSnapshot } from "@/lib/courses/reader-merge";
import type { Course, Lesson } from "@/lib/courses/types";

// The reader keeps, of two copies of a lesson, the one with the higher
// version, whichever order the server's answers arrive in.

const lesson = (id: string, version: number, text: string) =>
  ({ id, version, status: "generated", blocks: [{ id: `${id}-b`, type: "text", content: text }] }) as unknown as Lesson;
const course = (...lessons: Lesson[]) => ({ id: "c1", title: "Course", lessons }) as unknown as Course;
const at = (version: number, ...lessons: Lesson[]) => ({ ...course(...lessons), version }) as Course;
const ids = (c: Course) => c.lessons.map((entry) => entry.id);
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

describe("the lesson list of a course given to the reader", () => {
  // Adding or removing a lesson raises the course version.
  it("keeps a lesson added after an older snapshot was read", () => {
    // The assistant's answer (course version 5) is late; a remediation lesson
    // was added since (version 6) and the reader has it.
    const held = at(6, lesson("a", 2, "a"), lesson("rem", 1, "remediation"), lesson("b", 1, "b"));
    const merged = mergeCourseSnapshot(held, at(5, lesson("a", 2, "a"), lesson("b", 1, "b")));
    expect(ids(merged)).toEqual(["a", "rem", "b"]);
    expect(merged).toBe(held);
    // A save of the remediation lesson still reaches the reader.
    const saved = applySavedLesson(merged, lesson("rem", 2, "remediation, saved"));
    expect(textOf(saved, "rem")).toBe("remediation, saved");
  });

  it("does not bring back a lesson removed after an older snapshot was read", () => {
    const held = at(8, lesson("a", 1, "a"));
    expect(ids(mergeCourseSnapshot(held, at(7, lesson("a", 1, "a"), lesson("gone", 3, "removed"))))).toEqual(["a"]);
  });

  it("takes newer copies of lessons from an older snapshot", () => {
    // A lesson finished generating between the two reads leaves the course
    // version alone; the older snapshot can still carry it.
    const held = at(6, lesson("a", 1, "preview"), lesson("rem", 1, "remediation"));
    const merged = mergeCourseSnapshot(held, at(5, lesson("a", 4, "written")));
    expect(ids(merged)).toEqual(["a", "rem"]);
    expect(textOf(merged, "a")).toBe("written");
    expect(merged.version).toBe(6);
  });

  it("takes the lesson list of a newer snapshot, keeping newer lesson copies", () => {
    const held = at(5, lesson("a", 3, "saved"), lesson("gone", 1, "x"));
    const merged = mergeCourseSnapshot(held, at(6, lesson("a", 2, "older"), lesson("new", 1, "added")));
    expect(ids(merged)).toEqual(["a", "new"]);
    expect(textOf(merged, "a")).toBe("saved");
    expect(merged.version).toBe(6);
  });
});

describe("a lesson id that comes back after its lesson was removed", () => {
  // Folder sync derives a lesson's id from its concepts: a lecture taken out
  // and put back recreates the lesson under the same id, its version starting
  // over. The later creation is the lesson that exists now.
  const created = (at: number, entry: Lesson) => ({ ...entry, createdAt: at }) as Lesson;
  const removedPreview = created(1000, { ...lesson("s", 4, "old preview"), status: "generating" } as Lesson);
  const recreated = created(2000, { ...lesson("s", 1, "planned again"), status: "planned", blocks: null } as unknown as Lesson);

  it("takes the recreated lesson from a newer snapshot over the removed one's higher version", () => {
    const merged = mergeCourseSnapshot(at(3, removedPreview), at(5, recreated));
    expect(merged.lessons[0]).toBe(recreated);
  });

  it("keeps the recreated lesson when an older snapshot still has the removed one", () => {
    const held = at(5, recreated);
    expect(mergeCourseSnapshot(held, at(3, removedPreview))).toBe(held);
  });

  it("takes a save of the recreated lesson, and not a late save of the removed one", () => {
    const savedRecreated = created(2000, lesson("s", 2, "recreated, written"));
    expect(textOf(applySavedLesson(at(5, removedPreview), savedRecreated), "s")).toBe("recreated, written");
    const held = at(5, recreated);
    expect(applySavedLesson(held, created(1000, lesson("s", 5, "late save of the removed lesson")))).toBe(held);
  });
});
