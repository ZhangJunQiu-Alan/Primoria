import type { Course, Lesson } from "./types";

// The reader's copy of a course takes server answers that can arrive out of
// order: a whole-course snapshot read before a save landed, or a save's answer
// arriving after a later change. Every write of a lesson's blocks or status
// raises its version (under the course lock) and none lowers it, so of two
// copies of a lesson the one with the higher version is the newer. Copies of
// one version hold the same blocks: a snapshot is then taken (it can carry
// later progress or titles, which leave the version alone), a save's answer
// is not (it can only be as old). Likewise every addition or removal of a
// lesson raises the course's version (read with its lessons at one moment),
// so of two snapshots the one with the higher course version has the newer
// lesson list. A lesson id can come back after its lesson was removed (folder
// sync derives it from the lesson's concepts) with its version starting over:
// copies of different creations (createdAt) are not compared by version, the
// later creation is the lesson that exists now.

const versionOf = (lesson: Lesson) => lesson.version ?? 1;
const courseVersionOf = (course: Course) => course.version ?? 1;

/** Whether `theirs` is a newer copy of the lesson than `mine`. */
function isNewer(theirs: Lesson, mine: Lesson): boolean {
  if (typeof theirs.createdAt === "number" && typeof mine.createdAt === "number" && theirs.createdAt !== mine.createdAt) {
    return theirs.createdAt > mine.createdAt;
  }
  return versionOf(theirs) > versionOf(mine);
}

/** Each lesson of `lessons` replaced by the other copy's when that is newer. */
function newerLessons(lessons: Lesson[], other: Lesson[]): { lessons: Lesson[]; replaced: boolean } {
  const others = new Map(other.map((lesson) => [lesson.id, lesson]));
  let replaced = false;
  const merged = lessons.map((lesson) => {
    const theirs = others.get(lesson.id);
    if (theirs && isNewer(theirs, lesson)) {
      replaced = true;
      return theirs;
    }
    return lesson;
  });
  return { lessons: merged, replaced };
}

/** A server snapshot of the course, keeping any lesson the reader already
 * holds at a higher version (a save it was told of after the snapshot was
 * read). A snapshot older than the reader's course (a lower course version)
 * changes no lesson list: a lesson added since stays, one removed since stays
 * gone; only newer copies of lessons are taken from it. */
export function mergeCourseSnapshot(held: Course, incoming: Course): Course {
  if (held.id !== incoming.id) return incoming;
  if (courseVersionOf(held) > courseVersionOf(incoming)) {
    const merged = newerLessons(held.lessons, incoming.lessons);
    return merged.replaced ? { ...held, lessons: merged.lessons } : held;
  }
  const merged = newerLessons(incoming.lessons, held.lessons);
  return merged.replaced ? { ...incoming, lessons: merged.lessons } : incoming;
}

/** A lesson as a save stored it, if newer than the reader's copy (and the
 * reader still holds the lesson); the same course object otherwise. */
export function applySavedLesson(held: Course, saved: Lesson): Course {
  const mine = held.lessons.find((lesson) => lesson.id === saved.id);
  if (!mine || !isNewer(saved, mine)) return held;
  return { ...held, lessons: held.lessons.map((lesson) => (lesson.id === saved.id ? saved : lesson)) };
}
