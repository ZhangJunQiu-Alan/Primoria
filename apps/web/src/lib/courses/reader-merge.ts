import type { Course, Lesson } from "./types";

// The reader's copy of a course takes server answers that can arrive out of
// order: a whole-course snapshot read before a save landed, or a save's answer
// arriving after a later change. Every write of a lesson's blocks or status
// raises its version (under the course lock) and none lowers it, so of two
// copies of a lesson the one with the higher version is the newer. Copies of
// one version hold the same blocks: a snapshot is then taken (it can carry
// later progress or titles, which leave the version alone), a save's answer
// is not (it can only be as old).

const versionOf = (lesson: Lesson) => lesson.version ?? 1;

/** A server snapshot of the course, keeping any lesson the reader already
 * holds at a higher version (a save it was told of after the snapshot was
 * read). Lessons the snapshot no longer has are gone. */
export function mergeCourseSnapshot(held: Course, incoming: Course): Course {
  if (held.id !== incoming.id) return incoming;
  const heldLessons = new Map(held.lessons.map((lesson) => [lesson.id, lesson]));
  let kept = false;
  const lessons = incoming.lessons.map((lesson) => {
    const mine = heldLessons.get(lesson.id);
    if (mine && versionOf(mine) > versionOf(lesson)) {
      kept = true;
      return mine;
    }
    return lesson;
  });
  return kept ? { ...incoming, lessons } : incoming;
}

/** A lesson as a save stored it, if newer than the reader's copy (and the
 * reader still holds the lesson); the same course object otherwise. */
export function applySavedLesson(held: Course, saved: Lesson): Course {
  const mine = held.lessons.find((lesson) => lesson.id === saved.id);
  if (!mine || versionOf(mine) >= versionOf(saved)) return held;
  return { ...held, lessons: held.lessons.map((lesson) => (lesson.id === saved.id ? saved : lesson)) };
}
