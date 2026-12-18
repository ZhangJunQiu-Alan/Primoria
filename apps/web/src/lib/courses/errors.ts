export class CourseResourceNotFoundError extends Error {
  readonly code = "course_resource_not_found";

  constructor(readonly resource: "course" | "lesson" | "block") {
    super(`${resource[0].toUpperCase()}${resource.slice(1)} not found`);
    this.name = "CourseResourceNotFoundError";
  }
}

export class CourseEditRejectedError extends Error {
  readonly code = "course_edit_rejected";

  constructor(message: string) {
    super(message);
    this.name = "CourseEditRejectedError";
  }
}

/** The edit cannot apply to the course as it is now: the lesson is still
 * being written (its blocks would be replaced when it is published), the
 * block it was placed after is gone, or the block it rewrites changed since
 * it was read (a learner's save landed while the assistant wrote). */
export class CourseEditConflictError extends Error {
  readonly code = "course_edit_conflict";

  constructor(readonly reason: "lesson_generating" | "anchor_removed" | "block_changed") {
    super(reason === "lesson_generating"
      ? "This lesson is still being written. Edit it once it is finished."
      : reason === "anchor_removed"
        ? "The block this was going after was removed. Please retry."
        : "This block changed while the edit was being written. Please retry.");
    this.name = "CourseEditConflictError";
  }
}
