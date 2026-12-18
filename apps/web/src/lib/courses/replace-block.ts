import type { Course, CourseBlock } from "./types";

/** Whether a block in the reader's copy of the course is still the one a
 * saved block answers for. */
export type BlockStillCurrent = (current: CourseBlock) => boolean;

/** The course with `next` in place of the block with its id, when that block
 * is still current (a save answering late must not bring back a block the
 * reader has since replaced, e.g. one the assistant turned into another
 * type); the same course object when nothing changed. */
export function replaceCourseBlock(course: Course, next: CourseBlock, isCurrent?: BlockStillCurrent): Course {
  let changed = false;
  const lessons = course.lessons.map((lesson) => {
    if (!lesson.blocks?.some((block) => block.id === next.id && (!isCurrent || isCurrent(block)))) return lesson;
    changed = true;
    return { ...lesson, blocks: lesson.blocks.map((block) => (block.id === next.id ? next : block)) };
  });
  return changed ? { ...course, lessons } : course;
}
