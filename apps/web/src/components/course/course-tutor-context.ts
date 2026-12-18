import type { Course, CourseBlock } from "@/lib/courses/types";

// What the course Tutor is told about the open course (CopilotKit context),
// kept bounded: see MAX_CONTEXT_FIELD_CHARS.

export type CourseAISelectedTextContext = {
  blockId: string;
  blockTitle: string;
  blockType: CourseBlock["type"];
  text: string;
};

function blockToContext(block: CourseBlock) {
  const title = block.title ?? block.type;
  if (block.type === "text") {
    return { id: block.id, type: block.type, title, markdown: clipContextText(block.markdown) };
  }
  if (block.type === "analogy") {
    return {
      id: block.id,
      type: block.type,
      title,
      source: block.source,
      target: block.target,
      mapping: block.mapping,
    };
  }
  if (block.type === "transfer") {
    return {
      id: block.id,
      type: block.type,
      title,
      fromDomain: block.fromDomain,
      toDomain: block.toDomain,
      explanation: block.explanation,
      example: block.example,
    };
  }
  if (block.type === "visual") {
    return {
      id: block.id,
      type: block.type,
      title,
      description: block.description,
      htmlSummary: (block.html ?? "").slice(0, 900),
    };
  }
  if (block.type === "image") {
    return {
      id: block.id,
      type: block.type,
      title,
      imageKind: block.imageKind,
      alt: block.alt,
      caption: block.caption,
    };
  }
  if (block.type !== "code") return { id: block.id, type: block.type, title };
  return {
    id: block.id,
    type: block.type,
    title,
    language: block.language,
    explanation: clipContextText(block.explanation),
    code: clipContextText(block.code),
  };
}

/** The longest text of one field the Tutor's context carries (a selected
 * block's code or prose, a selection): the context is encoded twice on its
 * way to the Tutor, inside a request capped at 4.5 MB. */
export const MAX_CONTEXT_FIELD_CHARS = 20_000;

export function clipContextText(text: string | undefined | null): string | undefined {
  if (text == null) return undefined;
  if (text.length <= MAX_CONTEXT_FIELD_CHARS) return text;
  // Never split a surrogate pair (a lone half is not storable as jsonb).
  const end = /[\uD800-\uDBFF]/.test(text[MAX_CONTEXT_FIELD_CHARS - 1]) ? MAX_CONTEXT_FIELD_CHARS - 1 : MAX_CONTEXT_FIELD_CHARS;
  return `${text.slice(0, end)}\n…[${(text.length - end).toLocaleString("en")} more characters not shown]`;
}

export function buildCourseContext(
  course: Course,
  visibleBlocks: CourseBlock[],
  selectedBlock: CourseBlock | null,
  selectedText: CourseAISelectedTextContext | null,
) {
  return {
    course: {
      id: course.id,
      title: course.title,
      topic: course.topic,
      summary: course.summary,
      estimatedMinutes: course.estimatedMinutes,
      blocks: visibleBlocks.map((block, index) => ({
        index: index + 1,
        id: block.id,
        type: block.type,
        title: block.title ?? block.type,
      })),
    },
    selectedBlock: selectedBlock ? blockToContext(selectedBlock) : null,
    selectedText: selectedText ? { ...selectedText, text: clipContextText(selectedText.text) ?? "" } : null,
  };
}
