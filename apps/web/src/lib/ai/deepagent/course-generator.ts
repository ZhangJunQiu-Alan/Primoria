import { createHash } from "node:crypto";
import { runAfterResponse } from "@/lib/runtime/background";
import { z } from "zod";
import { enrichCourseOutlineDescriptions } from "@/lib/ai/course-generation/outline-enrichment";
import { getCourseByScopeKey, saveCourse } from "@/lib/courses/store";
import { scheduleCourseCover } from "@/lib/courses/course-cover-store";
import type { DbOrTx } from "@/lib/db/client";
import { isUniqueViolation } from "@/lib/db/errors";
import { getTopicGraph, type TopicGraph } from "@/lib/knowledge-graph/topic-graph";
import { isZhLanguage } from "@/lib/knowledge-graph/display-name";
import { buildConceptFrontierOutline, type ConceptBundle } from "@/lib/knowledge-graph/concept-frontier";
import { listConceptMasteryByOwner } from "@/lib/mastery/owner-store";
import type { BlockType, Course, CourseBlock, Lesson } from "@/lib/courses/types";
import { courseBlocks, summarizeCourse } from "@/lib/courses/types";
import type { CourseSummary } from "@/lib/courses/types";
import type { TutorProviderSettings } from "../types";
import { createTutorModel } from "./model";
import { isBudgetStop, throwIfBudgetExhausted, withBudgetSignal } from "@/lib/runtime/budget";
import { buildKgContextPrompt, type CourseContext, type CourseContextTopic } from "./course-kg-context";
import { PhysicsSceneZodSchema } from "@/lib/ai/visual-schemas";
import type { ImageBrief } from "@/lib/ai/media/image-brief";
import { finalizeImageBlocks, findReusableImage, makePendingImageBlock } from "@/lib/ai/media/image-builder";
import { describeImageTextIssues, imageTextIssues } from "@/lib/ai/media/image-text-quality";
import { InteractiveComponentPayloadSchema } from "@primoria/contracts/artifacts/schemas";
import { parseInteractivePayload } from "@/lib/interactive/payload";
import { getImplementedComponent } from "@/lib/interactive/components/registry";
import { isMaterialGraphId } from "@/lib/materials/types";

const TextBlockSchema = z.object({
  type: z.literal("text"),
  title: z.string(),
  markdown: z.string(),
});

const AnalogyBlockSchema = z.object({
  type: z.literal("analogy"),
  title: z.string(),
  source: z.string(),
  target: z.string(),
  mapping: z.string(),
});

const TransferBlockSchema = z.object({
  type: z.literal("transfer"),
  title: z.string(),
  fromDomain: z.string(),
  toDomain: z.string(),
  explanation: z.string(),
  example: z.string(),
});

const VisualBlockSchema = z.object({
  type: z.literal("visual"),
  title: z.string(),
  description: z.string(),
  engine: z.enum(["html", "echarts", "mermaid", "physics", "interactive"]).optional(),
  interactive: InteractiveComponentPayloadSchema.optional(),
  html: z.string().optional(),
  echartsOption: z.record(z.string(), z.unknown()).optional(),
  echartsHeight: z.number().optional(),
  mermaidDefinition: z.string().optional(),
  physicsScene: PhysicsSceneZodSchema.optional(),
});

const CodeBlockSchema = z.object({
  type: z.literal("code"),
  title: z.string(),
  language: z.string(),
  code: z.string(),
  explanation: z.string(),
});

const SingleQuestionSchema = z.object({
  kind: z.literal("single"),
  id: z.string(),
  question: z.string(),
  choices: z.array(z.object({ id: z.string(), text: z.string() })).min(2).max(6),
  correctId: z.string(),
  explanation: z.string().optional(),
});

const MultiQuestionSchema = z.object({
  kind: z.literal("multi"),
  id: z.string(),
  question: z.string(),
  choices: z.array(z.object({ id: z.string(), text: z.string() })).min(2).max(6),
  correctIds: z.array(z.string()).min(1),
  explanation: z.string().optional(),
});

const TrueFalseQuestionSchema = z.object({
  kind: z.literal("truefalse"),
  id: z.string(),
  question: z.string(),
  correct: z.boolean(),
  explanation: z.string().optional(),
});

const QuizBlockSchema = z.object({
  type: z.literal("quiz"),
  title: z.string(),
  questions: z
    .array(z.discriminatedUnion("kind", [SingleQuestionSchema, MultiQuestionSchema, TrueFalseQuestionSchema]))
    .min(1)
    .max(6),
});

const CourseSchema = z.object({
  title: z.string(),
  summary: z.string(),
  estimatedMinutes: z.number().int().min(3).max(60),
  blocks: z
    .array(
      z.discriminatedUnion("type", [
        TextBlockSchema,
        AnalogyBlockSchema,
        TransferBlockSchema,
        VisualBlockSchema,
        CodeBlockSchema,
        QuizBlockSchema,
      ]),
    )
    .min(8)
    .max(20),
});

const COURSE_SYSTEM_PROMPT = `You are Primoria's Lesson Generator sub-agent. You design one complete lesson for the current knowledge-graph topic. A normal topic contains 2-3 ordered concepts.

Block types (use the right type for each idea, do NOT just use text):
- text: prose in markdown. Use for concept explanations (2-4 paragraphs), OR a "Further reading" section with 2-3 markdown links to real resources, OR a "Discussion" section with 2-3 open-ended reflection questions.
- analogy: map an unfamiliar concept to a familiar one. Fields: source (familiar thing), target (concept being taught), mapping (what corresponds to what).
- transfer: show how a principle from one domain applies in another. Fields: fromDomain, toDomain, explanation, example.
- visual: a self-contained interactive HTML/CSS/JS fragment that visualizes a key intuition.
- code: a small code snippet with a plain-language explanation. Code is opt-in: use it only for programming, algorithms, software/web engineering, numerical computing, ML implementation, or an explicit user request to write/run/implement code. Do NOT use code as a default example format for biology, chemistry, physics, math, or general conceptual lessons.
- quiz: a short concept-closing check. Each concept needs its own quiz block placed after that concept's teaching loop. Each question has a "kind": "single" (one correct answer), "multi" (multiple correct answers), or "truefalse" (true/false). All questions must have an "id" (short unique string like "q1"), a "question" string, and an optional "explanation" shown after submission. For "single" and "multi", include a "choices" array of {id, text} objects. For "single" set "correctId" to the correct choice id. For "multi" set "correctIds" to an array of correct choice ids. For "truefalse" set "correct" to true or false.

COURSE STRUCTURE RULES:
- Produce 13-15 blocks for a 2-concept lesson and 16-20 blocks for a 3-concept lesson. Never add repetitive filler merely to reach a number.
- Activation and positioning: exactly 2 text blocks — a concrete hook, then learning goals and prerequisite recall.
- Concept core teaching: each concept needs one text explanation plus one example/application. Default examples are text; use visual when interaction teaches the mechanism; use code only when code is the thing being learned.
- Media rhythm: visual blocks should be 30%-45% of the lesson in this legacy path. Each visual must have a concrete teaching purpose, not decoration.
- Focused deepening: 2-3 blocks total using analogy, visual, or a text block about a common misconception. Concentrate these on the hardest 1-2 concepts.
- Integrated transfer: exactly 1 transfer block after the concept teaching arc.
- Concept assessment: exactly one quiz block per concept, placed at that concept's close. Do not put one combined quiz at the lesson end.
- Closure: exactly 1 final text block connecting the concepts, summarizing the lesson, and previewing the next lesson.
- Keep visual HTML compact (<300 lines).
- Include analogy only when it materially helps an abstract or difficult concept.
- Every block needs a short, specific title (no generic "Introduction").
- Write in the same language as the user's topic prompt.

VISUAL BLOCK RULES:
Use visual blocks only when interaction teaches the concept. Multiple visual blocks are allowed when each has a distinct teaching purpose and the lesson still stays within the 30%-45% media rhythm.
Choose the engine that best fits the concept:
- engine "echarts": charts, data plots, function curves, histograms. Set echartsOption to a complete ECharts option object. One chart answers one learning question: 3-6 data items, direct labels over legends. Colors come from the registered Primoria theme applied by the renderer (bars automatically get pale fill + darker stroke) — do NOT set color, itemStyle colors, or backgroundColor in the option. Always set a chart title inside the option.
- engine "mermaid": flowcharts, sequence diagrams, ER diagrams, state machines, process flows. Set mermaidDefinition to a valid Mermaid DSL string.
- engine "physics": physics simulations (pendulum, collision, projectile, spring, inclined plane). Set physicsScene with a bodies array and optional constraints.
- engine "html" (fallback): custom interactive experiences. Single self-contained HTML fragment, must include at least one interactive control.
Only include fields for the chosen engine. Do not include "html" when using echarts/mermaid/physics.
OUTPUT:
- Return valid JSON matching the schema. No prose outside JSON.`;

export { buildKgContextPrompt };
export type { CourseContext, CourseContextTopic };

export type GenerateCourseInput = {
  topic: string;
  contextHint?: string;
  kgContext?: CourseContext;
  courseId?: string;
  ownerId?: string;
  source?: "cold_start" | "profile";
  language?: string | null;
  // LLM-generated topic graph for out-of-library goals; anchors the course to
  // its gen_* graphId and shapes the outline exactly like a library graph.
  // Owner-private mat_* graphs built from uploaded materials use the same slot.
  generatedGraph?: TopicGraph;
  // Overrides the template course summary (material courses name their sources).
  summary?: string;
};

function randomId(prefix: string) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export type InitializeCourseOutlineInput = {
  ownerId: string;
  preparationKey?: string;
  topic: string;
  kgContext?: CourseContext;
  source?: "cold_start" | "profile";
  language?: string | null;
  // LLM-generated topic graph for out-of-library goals, or an owner-private
  // mat_* graph built from uploaded materials.
  generatedGraph?: TopicGraph;
  summary?: string;
  /** Create inside this transaction, insert-only: the caller has decided
   * under its own lock that no course for the scope exists, so none is looked
   * up or reused here, and a scope conflict (one committed meanwhile, e.g. by
   * an unarchive) is thrown. The caller commits, then schedules the new
   * course's follow-ups (scheduleNewCourseFollowUps). */
  db?: DbOrTx;
  /** With db: the course of this scope already in that transaction is reused,
   * held against deletion (the caller holds what makes the lookup final
   * against a new course of the scope, such as the files it is built from). */
  reuseInTransaction?: boolean;
  /** The learner's mastered concepts, read before the transaction. */
  masteredConceptIds?: ReadonlySet<string>;
};

export type InitializeCourseOutlineResult = {
  course: Course;
  firstLesson: Lesson;
  summary: CourseSummary;
  isNewCourse: boolean;
};

export function buildCourseScopeKey(input: {
  graphId: string | null;
  startTopicId?: string | null;
  targetConceptIds?: string[];
  scope?: "canonical" | "goal";
  learningGoal?: string | null;
  preparationKey?: string;
}): string | null {
  if (!input.graphId) return null;
  if (input.preparationKey) return `${buildCourseScopeKey({ ...input, preparationKey: undefined })}:prep:${input.preparationKey}`;
  const targets = [...new Set(input.targetConceptIds ?? [])].sort();
  if (input.scope === "goal") {
    const normalizedGoal = (input.learningGoal ?? "").normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
    const digest = createHash("sha256")
      .update(JSON.stringify({ graphId: input.graphId, normalizedGoal, targets }))
      .digest("hex")
      .slice(0, 20);
    return `graph:${input.graphId}:goal:${digest}`;
  }
  if (targets.length > 0) return `graph:${input.graphId}:concepts:${targets.join(",")}`;
  if (input.startTopicId) {
    const graph = tryGetTopicGraph(input.graphId);
    const root = graph ? [...graph.topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0] : null;
    if (root && input.startTopicId !== root.topicId) return `graph:${input.graphId}:topic:${input.startTopicId}`;
  }
  return `graph:${input.graphId}:full`;
}

// Course-creation entry for the recoverable job path (engineering doc §12.1):
// build/reuse the Course outline of planned lessons WITHOUT calling the model,
// persist it, and return the first lesson to enqueue. No content is generated
// here and no course.generated event is emitted — the worker emits that once,
// after the first lesson is published (doc §14).
export async function initializeCourseOutline(
  input: InitializeCourseOutlineInput,
): Promise<InitializeCourseOutlineResult> {
  const { ownerId } = input;
  if (!ownerId) throw new Error("You must sign in to create a course.");
  const graphId = input.kgContext?.graphId ?? input.generatedGraph?.graphId ?? null;
  const targetTopicId = input.kgContext?.startTopic?.topicId ?? null;
  const scopeKey = buildCourseScopeKey({
    graphId,
    startTopicId: targetTopicId,
    targetConceptIds: input.kgContext?.targetConceptIds,
    scope: input.kgContext?.scope,
    learningGoal: input.kgContext?.learningGoal,
    preparationKey: input.preparationKey,
  });

  // Reuse the learner's existing Course for this exact learning scope,
  // otherwise build a fresh outline of planned (lazy) lessons.
  let course = scopeKey && (!input.db || input.reuseInTransaction)
    ? await getCourseByScopeKey(ownerId, scopeKey, input.db, Boolean(input.db))
    : undefined;
  const isNewCourse = !course;
  if (!course) {
    const masteredConceptIds = input.masteredConceptIds
      ? new Set(input.masteredConceptIds)
      : graphId ? await loadMasteredConceptIds(ownerId, graphId) : new Set<string>();
    course = buildOutlineCourse(
      { topic: input.topic, kgContext: input.kgContext, language: input.language, generatedGraph: input.generatedGraph, summary: input.summary },
      graphId,
      scopeKey,
      masteredConceptIds,
    );
  }

  const firstLesson = firstLessonForTopic(course, targetTopicId);
  if (!firstLesson) throw new Error("Course outline has no lessons to generate.");

  // Reuse is read-only. Re-saving an unchanged aggregate can write stale
  // template descriptions over a concurrent per-lesson enrichment update.
  if (!isNewCourse) {
    return { course, firstLesson, summary: summarizeCourse(course), isNewCourse: false };
  }

  try {
    await saveCourse(course, ownerId, input.db);
  } catch (error) {
    if (input.db || !scopeKey || !isOwnerScopeUniqueViolation(error)) throw error;

    // Concurrent cold-start requests can both miss getCourseByScopeKey(), build
    // different random course ids, then race on courses_owner_scope_uidx. The
    // winner already created the canonical owner+scope course; reuse it.
    const existingCourse = await getCourseByScopeKey(ownerId, scopeKey);
    if (!existingCourse) throw error;

    const existingFirstLesson = firstLessonForTopic(existingCourse, targetTopicId);
    if (!existingFirstLesson) throw new Error("Course outline has no lessons to generate.");
    return {
      course: existingCourse,
      firstLesson: existingFirstLesson,
      summary: summarizeCourse(existingCourse),
      isNewCourse: false,
    };
  }
  if (isNewCourse && !input.db) scheduleNewCourseFollowUps(course, ownerId);
  return { course, firstLesson, summary: summarizeCourse(course), isNewCourse };
}

/** After a new course has committed: its outline enrichment and cover. */
export function scheduleNewCourseFollowUps(course: Course, ownerId: string) {
  scheduleOutlineEnrichment(course.id, ownerId);
  scheduleCourseCover(course, ownerId);
}

// Best-effort: rewrite the freshly persisted template descriptions with one
// background LLM call. after() throws outside a request scope (workers,
// scripts, tests) — the outline keeps its template descriptions there.
function scheduleOutlineEnrichment(courseId: string, ownerId: string) {
  runAfterResponse("courses.outline_enrichment", () => enrichCourseOutlineDescriptions({ courseId, ownerId }));
}

function firstLessonForTopic(course: Course, targetTopicId: string | null) {
  const ordered = [...course.lessons].sort((a, b) => a.sortKey - b.sortKey);
  // Concept-frontier outlines are strictly prerequisite-ordered, so the first
  // bundle (lowest sortKey) is always the correct entry — a targetTopicId match
  // could otherwise jump ahead of the target's prerequisite lessons.
  if (ordered.some((lesson) => (lesson.conceptIds?.length ?? 0) > 0)) return ordered[0];
  return (targetTopicId ? ordered.find((lesson) => lesson.topicId === targetTopicId) : undefined) ?? ordered[0];
}

// Mastery snapshot taken once at course creation. A read failure degrades to an
// empty set (cold outline) — never silently skip content on a DB blip.
async function loadMasteredConceptIds(ownerId: string, graphId: string): Promise<Set<string>> {
  try {
    const rows = await listConceptMasteryByOwner(ownerId, graphId);
    return new Set(rows.filter((row) => row.status === "mastered").map((row) => row.conceptId));
  } catch (error) {
    console.warn(`[course-generator] mastery snapshot failed for owner=${ownerId} graph=${graphId}; building cold outline`, error);
    return new Set<string>();
  }
}

export function isOwnerScopeUniqueViolation(error: unknown) {
  return isUniqueViolation(error, "courses_owner_scope_uidx");
}

function tryGetTopicGraph(graphId: string | null): TopicGraph | null {
  if (!graphId) return null;
  try {
    return getTopicGraph(graphId);
  } catch {
    return null;
  }
}

// Concept-frontier outline: mastery-aware bundles of 2-3 concepts, each a planned
// lesson. Mastered concepts drop out; an all-mastered scope degrades to a cold
// (full) outline so the learner still gets a course rather than nothing.
function conceptFrontierLessons(
  graph: TopicGraph,
  startTopicId: string | null,
  targetConceptId: string | null,
  targetConceptIds: string[],
  masteredConceptIds: ReadonlySet<string>,
  language: string | null | undefined,
  now: number,
): Lesson[] {
  let bundles = buildConceptFrontierOutline({ graph, startTopicId, targetConceptId, targetConceptIds, masteredConceptIds });
  if (bundles.length === 0) {
    bundles = buildConceptFrontierOutline({
      graph,
      startTopicId,
      targetConceptId,
      targetConceptIds,
      masteredConceptIds: new Set(),
    });
  }
  return plannedBundleLessons(bundles, language, now);
}

/** Planned lessons (concept-name template titles, sortKey 1…n) for frontier
 * bundles; also used to append new folder-graph concepts to a course. */
export function plannedBundleLessons(bundles: ConceptBundle[], language: string | null | undefined, now: number): Lesson[] {
  return bundles.map((bundle, index) => {
    const names = bundle.concepts.map((concept) => lessonConceptName(concept, language));
    return {
      ...plannedLesson(bundle.primaryTopicId, bundleTitle(names, language), bundleDescription(names, language), index + 1, now),
      conceptIds: bundle.conceptIds,
    };
  });
}

function bundleTitle(names: string[], language?: string | null): string {
  const isChinese = language?.toLowerCase().startsWith("zh") ?? false;
  if (names.length <= 1) return names[0] ?? "";
  const head = names.slice(0, -1);
  const tail = names[names.length - 1];
  return isChinese ? `${head.join("、")} 与 ${tail}` : `${head.join(", ")} and ${tail}`;
}

function bundleDescription(names: string[], language?: string | null): string {
  const isChinese = language?.toLowerCase().startsWith("zh") ?? false;
  if (isChinese) return `围绕 ${names.join("、")} 建立核心理解并完成应用。`;
  return `Build a working understanding of ${names.join(", ")} and apply them.`;
}

function plannedLesson(topicId: string | null, title: string, description: string, order: number, now: number): Lesson {
  return {
    id: randomId("lsn"),
    title,
    description,
    role: "new",
    progress: "not_started",
    status: "planned",
    sortKey: order,
    topicId: topicId ?? null,
    triggeredFrom: null,
    blocks: null,
    estimatedMinutes: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function subjectFor(graphId: string | null, fallback: string): string {
  if (!graphId) return fallback;
  try {
    return getTopicGraph(graphId).subject;
  } catch {
    return fallback;
  }
}

// A fresh Course: subject-level metadata + an outline of planned lessons. With a
// KG (library or generated) the outline is a mastery-aware concept-frontier of
// 2-3-concept bundles; free-form topics with no KG stay a single planned node.
function buildOutlineCourse(
  input: GenerateCourseInput,
  graphId: string | null,
  scopeKey: string | null,
  masteredConceptIds: ReadonlySet<string>,
): Course {
  const now = Date.now();
  const startTopic = input.kgContext?.startTopic ?? null;
  const subject = input.generatedGraph?.subject ?? subjectFor(graphId, input.topic);
  const isChinese = isZhLanguage(input.language);
  const graph = input.generatedGraph ?? tryGetTopicGraph(graphId);
  const targets = input.kgContext?.targetConceptIds?.length
    ? input.kgContext.targetConceptIds
    : input.kgContext?.targetConceptId ? [input.kgContext.targetConceptId] : [];
  const target = targets.length === 1
    ? graph?.topics.flatMap((topic) => topic.conceptIds).find((concept) => concept.conceptId === targets[0])
    : undefined;
  const focusedTitle = target
    ? isChinese ? target.nameZh || target.name : target.name
    : null;
  const lessons = graph
    ? conceptFrontierLessons(
        graph,
        input.generatedGraph ? null : startTopic?.topicId ?? null,
        input.kgContext?.targetConceptId ?? null,
        input.kgContext?.targetConceptIds ?? [],
        masteredConceptIds,
        input.language,
        now,
      )
    : [];
  const finalLessons =
    lessons.length > 0
      ? lessons
      : [
          plannedLesson(
            startTopic?.topicId ?? null,
            startTopic?.name ?? input.topic,
            plannedLessonDescription(startTopic?.name ?? input.topic, [], input.language),
            1,
            now,
          ),
        ];
  return {
    id: input.courseId ?? randomId("crs"),
    title: focusedTitle ?? subject,
    topic: input.kgContext?.learningGoal ?? subject,
    summary: input.summary ?? (input.kgContext?.learningGoal
      ? isChinese ? `${subject}：围绕「${input.kgContext.learningGoal}」的定制学习路径` : `${subject}: a learning path focused on "${input.kgContext.learningGoal}".`
      : focusedTitle
        ? isChinese ? `${subject}：聚焦「${focusedTitle}」及其必要前置概念` : `${subject}: focused study of ${focusedTitle} and its prerequisites`
        : graphId
        ? isChinese ? `${subject}的个性化学习路径` : `A personalized learning path for ${subject}.`
        : input.topic),
    estimatedMinutes: 0,
    anchorConceptId: input.kgContext?.targetConceptIds?.[0] ?? input.kgContext?.targetConceptId ?? null,
    graphId,
    scopeKey,
    language: input.language ?? null,
    lessons: finalLessons,
    archivedAt: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function plannedLessonDescription(title: string, conceptNames: string[], language?: string | null): string {
  const isChinese = language?.toLowerCase().startsWith("zh") ?? false;
  const concepts = conceptNames.filter(Boolean).slice(0, 3);
  if (isChinese) {
    if (concepts.length > 0) return `围绕 ${concepts.join("、")} 建立「${title}」的核心理解。`;
    return `围绕「${title}」生成核心讲解、例子和练习。`;
  }
  if (concepts.length > 0) return `Builds the core understanding of ${title} through ${concepts.join(", ")}.`;
  return `A planned lesson covering the core ideas, examples, and practice for ${title}.`;
}

function lessonConceptName(concept: { name: string; nameZh?: string | null }, language?: string | null): string {
  return language?.toLowerCase().startsWith("zh") && concept.nameZh ? concept.nameZh : concept.name;
}

const BLOCK_SCHEMAS = {
  text: TextBlockSchema,
  analogy: AnalogyBlockSchema,
  transfer: TransferBlockSchema,
  visual: VisualBlockSchema,
  code: CodeBlockSchema,
  quiz: QuizBlockSchema,
} as const;

export type GeneratableBlockType = Exclude<BlockType, "mind_map" | "slide" | "worksheet">;

const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL ?? "gemini-3.1-flash-lite-image";

const ImageBriefContentSchema = z.object({
  title: z.string(),
  learningGoal: z.string(),
  imageKind: z.enum(["educational_illustration", "structure_diagram", "realistic_scene", "analogy_illustration"]),
  prompt: z.string(),
  alt: z.string(),
  caption: z.string(),
  negativePrompt: z.string().optional(),
});

const ImageTitleSchema = z.object({ title: z.string().trim().min(1) });

export type GenerateBlockInput = {
  course: Course;
  targetType: GeneratableBlockType;
  instruction: string;
  sourceBlock?: CourseBlock;
  /** Required for material (mat_*) courses, whose images are owner-private. */
  ownerId?: string | null;
};

export async function generateBlock(
  input: GenerateBlockInput,
  settings: TutorProviderSettings = {},
): Promise<CourseBlock> {
  if (input.targetType === "image") return generateImageBlock(input, settings);

  const model = createTutorModel(settings);
  const schema = BLOCK_SCHEMAS[input.targetType];
  const systemPrompt = `${COURSE_SYSTEM_PROMPT}

You are now generating EXACTLY ONE block of type "${input.targetType}" for an existing course. Return only that single block as JSON matching the schema for this type. Do not return a full course.`;
  let userPrompt = buildSingleBlockPrompt(input);
  const trustedSource = input.targetType === "visual" && input.sourceBlock?.type === "visual" && input.sourceBlock.engine === "interactive"
    ? parseInteractivePayload(input.sourceBlock.interactive)
    : null;
  if (trustedSource) {
    const payload = trustedSource;
    const component = getImplementedComponent(payload.componentId)!;
    userPrompt += `\nPreserve the trusted visualization engine. Emit engine="interactive", interactive={componentId:${JSON.stringify(payload.componentId)},configVersion:${payload.configVersion},config:{...}}. Update only the requested semantic parameters, retain other parameters, and update title/description as needed. Never replace this component with HTML.\n${component.schemaDoc}`;
  }

  const raw = await invokeSingleBlock(model, schema, systemPrompt, userPrompt, input.targetType);
  const withType = raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>), type: input.targetType } : raw;
  const normalized = normalizeBlock(withType, input.course.topic);
  if (!normalized || normalized.type !== input.targetType) {
    throw new Error(`Could not generate a usable "${input.targetType}" block.`);
  }
  if (trustedSource && (normalized.type !== "visual" || normalized.engine !== "interactive"
    || normalized.interactive?.componentId !== trustedSource.componentId
    || normalized.interactive?.configVersion !== trustedSource.configVersion)) {
    throw new Error("A trusted visualization edit must preserve its component and configuration version.");
  }
  return { id: randomId("blk"), ...normalized };
}

// Image blocks don't go through schema→final-block: the LLM writes a brief and
// the imaging step generates/caches a global asset. An image generation failure
// yields an inline error block; an unusable brief is an editor error, like any
// other block the model cannot write.
async function generateImageBlock(input: GenerateBlockInput, settings: TutorProviderSettings): Promise<CourseBlock> {
  const conceptIds = input.sourceBlock?.conceptIds ?? [];
  // Global asset (ownerId null): the brief-keyed cache is shared across users, so
  // the asset must be globally readable or reuse would 404 — except material
  // courses, which stay owner-private. See the imaging stage note in
  // lesson-generation-processor.ts.
  const materialCourse = isMaterialGraphId(input.course.graphId);
  if (materialCourse && !input.ownerId) throw new Error("Material course images require an owner.");
  const imageOwnerId = materialCourse ? input.ownerId ?? null : null;
  const cacheScope = materialCourse ? editorImageScope(input.course, input.sourceBlock?.id) : null;
  // A concept that already has a cached image always resolves to it, so the
  // model only titles that picture instead of briefing one nobody would see.
  const existing = await findReusableImage(conceptIds, { ownerId: imageOwnerId, cacheScope, language: input.course.language }).catch(() => null);

  const model = createTutorModel(settings);
  const systemPrompt = existing
    ? `${COURSE_SYSTEM_PROMPT}

You are now titling ONE static teaching IMAGE block for an existing course. This concept already has an approved image that is shown exactly as-is. The picture shows: "${existing.alt}". Caption under it: "${existing.caption}". Return only {"title"}: a short title naming what THIS picture shows.`
    : `${COURSE_SYSTEM_PROMPT}

You are now writing a BRIEF for ONE static teaching IMAGE block for an existing course. An image is a static cognitive anchor — a concrete object, structure, scene, or analogy picture — NOT an interactive diagram. Describe the scene/object/structure and the relationships that explain the concept; include exact label text, arrows, numbers, formulas, or chemical notation in the course language when they help, prioritizing factual accuracy and legibility over decoration. "alt" describes what is pictured; "caption" is a DIFFERENT short explanation of what to notice and why. Keep a space between prose words and numbers. Return only the brief JSON for this single image block.`;
  const userPrompt = buildSingleBlockPrompt(input);
  const parsed = existing
    ? { ...existing, ...ImageTitleSchema.parse(await invokeSingleBlock(model, ImageTitleSchema, systemPrompt, userPrompt, "image")) }
    : await writeImageBrief(model, systemPrompt, userPrompt, input.course.language);

  const brief: ImageBrief = {
    conceptIds,
    learningGoal: parsed.learningGoal,
    imageKind: parsed.imageKind,
    prompt: parsed.prompt,
    alt: parsed.alt,
    caption: parsed.caption,
    negativePrompt: parsed.negativePrompt,
    language: input.course.language ?? undefined,
  };
  const pending = makePendingImageBlock({
    id: randomId("blk"),
    title: parsed.title,
    conceptIds,
    pedagogicalRole: input.sourceBlock?.pedagogicalRole,
    brief,
  });
  const [finalized] = await finalizeImageBlocks([pending], { ownerId: imageOwnerId, cacheScope, model: IMAGE_MODEL, language: input.course.language ?? null });
  return finalized;
}

/** The cache scope of a picture the editor draws in a material course (see
 * mediaAssetCacheKey). A block is turned into a picture from what the lesson
 * shows, which was written from the sources it had when published; they may
 * be gone (a deleted lecture), or the concept may now come from another file,
 * and nothing records which. So the picture is kept to its lesson, apart from
 * the pictures the lesson worker caches by grounding: it is not offered to
 * another lesson, and no other lesson's picture is offered for it. A block in
 * no lesson keeps its own; a new block (no concepts: its picture is keyed by
 * its prompt) none. */
export function editorImageScope(
  course: { lessons: { id: string; blocks?: { id: string }[] | null }[] },
  blockId: string | undefined,
): string | null {
  if (!blockId) return null;
  const lesson = course.lessons.find((entry) => entry.blocks?.some((block) => block.id === blockId));
  return lesson ? `editor:lesson:${lesson.id}` : `editor:block:${blockId}`;
}

// A fresh brief gets one repair round for unusable alt/caption text, matching
// the lesson writer's targeted repair.
async function writeImageBrief(
  model: ReturnType<typeof createTutorModel>,
  systemPrompt: string,
  userPrompt: string,
  language: string | null | undefined,
): Promise<z.infer<typeof ImageBriefContentSchema>> {
  let repairHint = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A repair round only when the request still has time for it.
    throwIfBudgetExhausted();
    const brief = ImageBriefContentSchema.parse(await invokeSingleBlock(model, ImageBriefContentSchema, systemPrompt, `${userPrompt}${repairHint}`, "image"));
    const problems = imageTextIssues({ alt: brief.alt, caption: brief.caption, language: language ?? undefined }).filter((issue) => issue.severity === "error");
    if (problems.length === 0) return brief;
    repairHint = `\n\nYour previous brief was unusable: ${describeImageTextIssues(problems)}. Write it again.`;
  }
  throw new Error('Could not generate a usable "image" block.');
}

function buildSingleBlockPrompt(input: GenerateBlockInput): string {
  const outline = courseBlocks(input.course)
    .map((block, i) => `${i + 1}. [${block.type}] ${block.title ?? block.type}`)
    .join("\n");
  const lines = [
    `Course title: ${input.course.title}`,
    `Course topic: ${input.course.topic}`,
    `Existing blocks:`,
    outline || "(none)",
    "",
  ];
  if (input.sourceBlock) {
    const { id: _id, ...rest } = input.sourceBlock;
    lines.push(
      `Transform the following block into a "${input.targetType}" block, preserving its teaching intent and meaning:`,
      JSON.stringify(rest, null, 2),
      "",
    );
  }
  lines.push(
    `Learner request: ${input.instruction}`,
    "",
    `Generate exactly one "${input.targetType}" block as JSON. Write in the same language as the course. Make it specific to this course, not boilerplate.`,
  );
  return lines.join("\n");
}

async function invokeSingleBlock(
  model: ReturnType<typeof createTutorModel>,
  schema: z.ZodTypeAny,
  systemPrompt: string,
  userPrompt: string,
  targetType: GeneratableBlockType,
) {
  // Both attempts share the invocation's budget: the fallback gets what the
  // structured call left, never a fresh timeout.
  const signal = withBudgetSignal();
  try {
    const structured = model.withStructuredOutput(schema, { name: "course_block" });
    return await structured.invoke(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      { callbacks: [], signal },
    );
  } catch (error) {
    if (isBudgetStop(error) || signal?.aborted) throw error;
    console.warn("[course-generator] single-block structured output failed, falling back to JSON prompt", error);
  }

  const result = await model.invoke(
    [
      {
        role: "system",
        content: `${systemPrompt}

Your provider may not support native structured output. Return ONLY one JSON object for a "${targetType}" block. No markdown fences. No prose outside JSON.`,
      },
      { role: "user", content: userPrompt },
    ],
    { callbacks: [], signal },
  );

  return parseJsonObject(messageContentToString(result.content));
}

function messageContentToString(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text: unknown }).text);
        }
        return "";
      })
      .join("");
  }
  return String(content ?? "");
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const candidates: string[] = [];
  pushUnique(candidates, trimmed);

  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    pushUnique(candidates, match[1]);
  }
  for (const candidate of extractBalancedJsonObjects(trimmed)) {
    pushUnique(candidates, candidate);
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) pushUnique(candidates, trimmed.slice(start, end + 1));

  for (const candidate of candidates) {
    const parsed = tryParseCourseJson(candidate);
    if (parsed !== undefined) return parsed;
  }
  throw new Error(`Course generator did not return valid JSON. Preview: ${trimmed.replace(/\s+/g, " ").slice(0, 240)}`);
}

function pushUnique(candidates: string[], value: string | undefined) {
  const text = String(value ?? "").trim();
  if (text && !candidates.includes(text)) candidates.push(text);
}

function tryParseCourseJson(text: string): unknown | undefined {
  for (const variant of [text, repairLikelyJson(text)]) {
    try {
      const parsed = JSON.parse(variant) as unknown;
      if (Array.isArray(parsed)) {
        const textParts = parsed
          .map((part) => part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")
          .filter(Boolean)
          .join("\n");
        if (textParts) return parseJsonObject(textParts);
      }
      return parsed;
    } catch {
      // keep trying variants
    }
  }
  return undefined;
}

function extractBalancedJsonObjects(text: string) {
  const results: string[] = [];
  let start = -1;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return results.sort((a, b) => b.length - a.length);
}

function repairLikelyJson(text: string) {
  return text
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/},\s*"type"\s*:/g, '},{"type":')
    .replace(/}\s*{/g, "},{");
}

function normalizeBlock(block: unknown, topic: string): z.infer<typeof CourseSchema>["blocks"][number] | null {
  if (!block || typeof block !== "object") return null;
  const obj = block as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type.toLowerCase() : "text";
  const title = cleanText(obj.title, defaultBlockTitle(type, topic)).slice(0, 80);

  if (type === "analogy") {
    return {
      type: "analogy",
      title,
      source: cleanText(obj.source, "熟悉事物"),
      target: cleanText(obj.target, topic),
      mapping: cleanText(obj.mapping ?? obj.content ?? obj.markdown ?? obj.explanation, "把熟悉事物中的角色和关系对应到新概念中。"),
    };
  }

  if (type === "transfer") {
    return {
      type: "transfer",
      title,
      fromDomain: cleanText(obj.fromDomain ?? obj.from_domain, "当前主题"),
      toDomain: cleanText(obj.toDomain ?? obj.to_domain, "真实应用"),
      explanation: cleanText(obj.explanation ?? obj.content ?? obj.markdown, "把这个概念迁移到另一个场景中理解。"),
      example: cleanText(obj.example ?? obj.code, `尝试用「${topic}」解释一个生活或编程中的例子。`),
    };
  }

  if (type === "visual") {
    const engine = typeof obj.engine === "string" ? obj.engine : undefined;
    const base = {
      type: "visual" as const,
      title,
      description: cleanText(obj.description ?? obj.content ?? obj.markdown, `互动观察「${topic}」的关键关系。`).slice(0, 220),
      engine: engine as "html" | "echarts" | "mermaid" | "physics" | "interactive" | undefined,
    };
    if (engine === "interactive") return { ...base, engine: "interactive", interactive: parseInteractivePayload(obj.interactive) };
    if (engine === "echarts" && obj.echartsOption && typeof obj.echartsOption === "object") {
      return { ...base, echartsOption: obj.echartsOption as Record<string, unknown>, echartsHeight: typeof obj.echartsHeight === "number" ? obj.echartsHeight : undefined };
    }
    if (engine === "mermaid" && typeof obj.mermaidDefinition === "string" && obj.mermaidDefinition.trim()) {
      return { ...base, mermaidDefinition: obj.mermaidDefinition };
    }
    if (engine === "physics" && obj.physicsScene && typeof obj.physicsScene === "object") {
      return { ...base, physicsScene: obj.physicsScene as z.infer<typeof PhysicsSceneZodSchema> };
    }
    return { ...base, engine: "html" as const, html: normalizeHtml(obj.html, topic) };
  }

  if (type === "code") {
    const language = cleanText(obj.language, "python").slice(0, 30);
    return {
      type: "code",
      title,
      language,
      code: normalizeCode(obj.code ?? obj.example ?? obj.content, language),
      explanation: cleanText(obj.explanation ?? obj.content, "这段代码把数学关系写成可执行的函数。"),
    };
  }

  if (type === "quiz") {
    const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
    const questions = rawQuestions
      .map((q: unknown) => normalizeQuizQuestion(q))
      .filter((q): q is NonNullable<ReturnType<typeof normalizeQuizQuestion>> => q !== null)
      .slice(0, 6);
    if (questions.length === 0) return null;
    return { type: "quiz", title, questions };
  }

  return {
    type: "text",
    title,
    markdown: cleanText(obj.markdown ?? obj.content ?? obj.description ?? obj.text, `围绕「${topic}」建立核心直觉。`),
  };
}

function normalizeQuizQuestion(q: unknown): z.infer<typeof SingleQuestionSchema> | z.infer<typeof MultiQuestionSchema> | z.infer<typeof TrueFalseQuestionSchema> | null {
  if (!q || typeof q !== "object") return null;
  const obj = q as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind : "single";
  const id = cleanText(obj.id, `q${Math.random().toString(36).slice(2, 6)}`);
  const question = cleanText(obj.question, "").slice(0, 400);
  if (!question) return null;
  const explanation = typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

  if (kind === "truefalse") {
    return { kind: "truefalse", id, question, correct: obj.correct === true, explanation };
  }

  const rawChoices = Array.isArray(obj.choices) ? obj.choices : [];
  const choices = rawChoices
    .map((c: unknown) => {
      if (!c || typeof c !== "object") return null;
      const co = c as Record<string, unknown>;
      const choiceId = cleanText(co.id, `c${Math.random().toString(36).slice(2, 6)}`);
      const text = cleanText(co.text, "").slice(0, 200);
      if (!text) return null;
      return { id: choiceId, text };
    })
    .filter((c): c is { id: string; text: string } => c !== null);

  if (choices.length < 2) return null;

  if (kind === "multi") {
    const correctIds = Array.isArray(obj.correctIds)
      ? obj.correctIds.filter((cid) => typeof cid === "string" && choices.some((c) => c.id === cid))
      : [];
    if (correctIds.length === 0) return null;
    return { kind: "multi", id, question, choices, correctIds, explanation };
  }

  const correctId = typeof obj.correctId === "string" && choices.some((c) => c.id === obj.correctId)
    ? obj.correctId
    : choices[0].id;
  return { kind: "single", id, question, choices, correctId, explanation };
}

function cleanText(value: unknown, fallback: string): string {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function defaultBlockTitle(type: string, topic: string): string {
  switch (type) {
    case "analogy":
      return `类比理解${topic}`;
    case "transfer":
      return "迁移应用";
    case "visual":
      return "互动观察";
    case "code":
      return "代码中的函数";
    case "quiz":
      return "知识检测";
    default:
      return `理解${topic}`;
  }
}

function normalizeMinutes(value: unknown, blockCount: number): number {
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(3, Math.min(60, Math.round(n)));
  return Math.max(12, Math.min(60, (blockCount || 4) * 3));
}

function normalizeHtml(value: unknown, topic: string): string {
  const html = String(value ?? "").trim();
  const hasControl = /<(input|button|select)\b/i.test(html);
  const looksRunnable = /<([a-z][\w:-]*)(\s|>)/i.test(html) && !/yM\b|\bax\s*\+/i.test(html);
  if (html && hasControl && looksRunnable) return stripEmoji(html);

  const safeTopic = escapeHtml(topic || "函数");
  return `<div style="background:#ffffff;border:1px solid #e7dfd0;border-radius:16px;padding:18px;color:#29241c;font-family:system-ui,sans-serif">
  <h3 style="margin:0 0 8px">互动观察：${safeTopic}</h3>
  <p style="margin:0 0 12px;color:#6b6357">拖动输入值 x，观察输出如何按固定规则变化。</p>
  <label style="display:block;margin-bottom:8px;color:#6b6357">x = <span id="xv">2</span></label>
  <input id="x" type="range" min="-5" max="5" step="1" value="2" style="width:100%;accent-color:#2e6b52">
  <div id="out" style="margin-top:12px;padding:12px;background:#fbeed3;border:2px solid #a66f10;border-radius:12px">f(2)=5</div>
  <script>
    const x=document.getElementById('x'),xv=document.getElementById('xv'),out=document.getElementById('out');
    function draw(){const v=Number(x.value);xv.textContent=String(v);out.textContent='f('+v+') = 2×'+v+' + 1 = '+(2*v+1)}
    x.addEventListener('input',draw);draw();
  </script>
</div>`;
}

function normalizeCode(value: unknown, language: string): string {
  const code = String(value ?? "").trim();
  if (code) return fixCommonCodeTypos(code, language);
  return "def f(x):\n    return 2 * x + 1\n\nprint(f(3))  # 7";
}

function fixCommonCodeTypos(code: string, language: string): string {
  if (!/python/i.test(language)) return code;
  return code
    .replace(/return\s+([A-Za-z_][\w]*)\s*2\b/g, "return $1**2")
    .replace(/return\s+(\d+)\s*([A-Za-z_][\w]*)\b/g, "return $1 * $2")
    .replace(/return\s+([A-Za-z_][\w]*)\s*([A-Za-z_][\w]*)\s*([+-])/g, "return $1 * $2 $3");
}

function stripEmoji(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);
}
