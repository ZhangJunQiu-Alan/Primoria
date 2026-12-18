import { NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { toSafeAuthError } from "@/lib/auth/errors";
import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { getDb, hasDatabaseUrl, type DbOrTx } from "@/lib/db/client";
import { quizAttempts } from "@/lib/db/schema";
import { getCourse, lockCourse, lockLessonForQuiz, markLessonProgress } from "@/lib/courses/store";
import { enqueueLearningProgressJob } from "@/lib/courses/learning-progress-jobs";
import { enqueueExtractorJob } from "@/lib/courses/extractor-jobs";
import { quizDefinitionDigest } from "@/lib/courses/quiz-definition";
import type { QuizQuestion } from "@/lib/courses/types";
import { recordLearningEvent, type QuizSelected } from "@/lib/learning-events/store";
import { applyQuizProgression, currentRewardSnapshot } from "@/lib/gamification/store";
import { getUserPreferences } from "@/lib/settings/user-settings";
import { withRequestBudget } from "@/lib/runtime/request-budget";

// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

const AnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("single"), questionId: z.string(), selectedId: z.string() }),
  z.object({ kind: z.literal("multi"), questionId: z.string(), selectedIds: z.array(z.string()) }),
  z.object({ kind: z.literal("truefalse"), questionId: z.string(), selected: z.boolean() }),
]);

// score/total are computed server-side from the course's quiz block — the
// client never supplies them (a client-sent score would be unverifiable).
const RequestSchema = z.object({
  blockId: z.string(),
  submissionId: z.string().uuid(),
  answers: z.array(AnswerSchema),
  // The quiz as the browser showed it (quizDefinitionDigest); absent from a
  // page loaded before it was sent.
  quizDigest: z.string().max(32).optional(),
});

type SubmittedAnswer = z.infer<typeof AnswerSchema>;

function randomId() {
  return `qa_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function answerFingerprint(answers: SubmittedAnswer[]) {
  return JSON.stringify(
    answers
      .map((answer) => answer.kind === "multi" ? { ...answer, selectedIds: [...answer.selectedIds].sort() } : answer)
      .sort((left, right) => left.questionId.localeCompare(right.questionId)),
  );
}

function gradeAnswer(question: QuizQuestion, answer: SubmittedAnswer): { selected: QuizSelected | null; isCorrect: boolean } {
  if (question.kind === "single" && answer.kind === "single") {
    return { selected: answer.selectedId, isCorrect: answer.selectedId === question.correctId };
  }
  if (question.kind === "multi" && answer.kind === "multi") {
    const got = [...answer.selectedIds].sort();
    const want = [...question.correctIds].sort();
    const isCorrect = got.length === want.length && got.every((v, i) => v === want[i]);
    return { selected: answer.selectedIds, isCorrect };
  }
  if (question.kind === "truefalse" && answer.kind === "truefalse") {
    return { selected: answer.selected, isCorrect: answer.selected === question.correct };
  }
  return { selected: null, isCorrect: false };
}

type RecordedAttempt =
  | { kind: "conflict" }
  | { kind: "replayed"; attemptId: string; score: number; total: number; rewards: Awaited<ReturnType<typeof currentRewardSnapshot>> };

function recordedResponse(recorded: RecordedAttempt) {
  if (recorded.kind === "conflict") {
    return NextResponse.json(
      { error: "Submission ID was already used for different answers.", code: "idempotency_conflict" },
      { status: 409 },
    );
  }
  return NextResponse.json({
    ok: true,
    persisted: true,
    attemptId: recorded.attemptId,
    score: recorded.score,
    total: recorded.total,
    deduplicated: true,
    rewards: recorded.rewards,
  });
}

async function handlePost(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id: courseId } = await context.params;
    const body = RequestSchema.parse(await request.json());

    if (!hasDatabaseUrl()) {
      return NextResponse.json({ ok: true, persisted: false });
    }

    const { denied, user } = await requireConfiguredAuthUser("courses-quiz");
    if (denied) return denied;
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    // Resolve the quiz block from the owner's course. An attempt is only valid
    // against a real quiz block — unknown course/block never writes anything.
    const [course, preferences] = await Promise.all([
      getCourse(courseId, user.id),
      getUserPreferences(user.id),
    ]);
    if (!course) {
      return NextResponse.json({ error: "Course not found.", code: "not_found" }, { status: 404 });
    }
    // This submission as recorded before (its response lost): the same answers
    // replay its result, whatever happened to the quiz since; other answers
    // under its id conflict.
    const recordedAttempt = async (tx: DbOrTx) => {
      const [existing] = await tx
        .select({
          id: quizAttempts.id,
          answers: quizAttempts.answers,
          score: quizAttempts.score,
          total: quizAttempts.total,
        })
        .from(quizAttempts)
        .where(and(
          eq(quizAttempts.ownerId, user.id),
          eq(quizAttempts.courseId, courseId),
          eq(quizAttempts.blockId, body.blockId),
          eq(quizAttempts.submissionId, body.submissionId),
        ));
      if (!existing) return null;
      const existingAnswers = z.array(AnswerSchema).safeParse(existing.answers);
      if (!existingAnswers.success || answerFingerprint(existingAnswers.data) !== answerFingerprint(body.answers)) {
        return { kind: "conflict" as const };
      }
      return {
        kind: "replayed" as const,
        attemptId: existing.id,
        score: existing.score,
        total: existing.total,
        rewards: await currentRewardSnapshot(user.id, tx),
      };
    };

    const lesson = course.lessons.find((l) => l.blocks?.some((b) => b.id === body.blockId));
    const block = lesson?.blocks?.find((b) => b.id === body.blockId);
    if (!lesson || !block || block.type !== "quiz") {
      // The block was removed or made another kind since this was recorded.
      const recorded = await recordedAttempt(getDb());
      if (recorded) return recordedResponse(recorded);
      return NextResponse.json({ error: "Quiz block not found.", code: "not_found" }, { status: 404 });
    }
    const lessonId = lesson.id;
    const questions = block.questions;
    if (questions.length === 0) {
      return NextResponse.json({ error: "Quiz block has no questions.", code: "invalid_request" }, { status: 400 });
    }

    // Answers to a quiz the browser showed before it was rewritten are not
    // graded against this one (the transaction answers a recorded replay, or
    // refuses them as changed).
    const shownQuiz = (current: QuizQuestion[]) => body.quizDigest === undefined || body.quizDigest === quizDefinitionDigest(current);
    const stale = !shownQuiz(questions);

    // Every submitted answer must target a distinct, existing question.
    const questionById = new Map(questions.map((q) => [q.id, q]));
    const seen = new Set<string>();
    for (const answer of stale ? [] : body.answers) {
      if (!questionById.has(answer.questionId) || seen.has(answer.questionId)) {
        return NextResponse.json({ error: "Unknown or duplicate quiz question.", code: "invalid_request" }, { status: 400 });
      }
      seen.add(answer.questionId);
    }

    // Server-authoritative grading: score/total derive from the block's
    // questions; unanswered questions count as incorrect.
    const graded = stale ? [] : body.answers.map((answer) => ({
      answer,
      ...gradeAnswer(questionById.get(answer.questionId)!, answer),
    }));
    const score = graded.filter((g) => g.isCorrect).length;
    const total = questions.length;

    const attemptId = randomId();
    const now = new Date();

    // One transaction: attempt row, per-question evidence, implicit lesson
    // completion, and the progress-job enqueue commit or roll back together —
    // the worker can never observe an attempt without its evidence, or a
    // completed lesson without its job.
    const result = await getDb().transaction(async (tx) => {
      // The course before the attempt, lesson and job rows (see lockCourse),
      // then the lesson as it is now, locked so submissions to it run one at a
      // time: a folder rebuild may have removed it, or a publication replaced
      // its blocks, since grading. Only a finished lesson takes answers — a
      // preview's quiz set is not final, so completion could not be judged.
      if (!(await lockCourse(tx, courseId, user.id))) return { kind: "gone" as const };
      const currentLesson = await lockLessonForQuiz(tx, { courseId, lessonId, ownerId: user.id });
      const current = currentLesson?.blocks.find((entry) => entry.id === body.blockId);
      // A submission recorded already is answered as it was, whatever changed
      // since; the lesson lock makes this final.
      const recorded = await recordedAttempt(tx);
      if (!currentLesson || !current || current.type !== "quiz") return recorded ?? { kind: "gone" as const };
      if (recorded) return recorded;
      if (currentLesson.status !== "generated") return { kind: "generating" as const };
      if (stale || !shownQuiz(current.questions) || JSON.stringify(current.questions) !== JSON.stringify(questions)) {
        return { kind: "changed" as const };
      }
      const [inserted] = await tx
        .insert(quizAttempts)
        .values({
          id: attemptId,
          ownerId: user.id,
          courseId,
          lessonId,
          blockId: body.blockId,
          submissionId: body.submissionId,
          answers: body.answers,
          score,
          total,
          quizDigest: quizDefinitionDigest(current.questions),
          createdAt: now,
        })
        .onConflictDoNothing({
          target: [quizAttempts.ownerId, quizAttempts.blockId, quizAttempts.submissionId],
        })
        .returning({ id: quizAttempts.id });

      if (!inserted) {
        const raced = await recordedAttempt(tx);
        if (!raced) throw new Error("Idempotent quiz attempt could not be loaded.");
        return raced;
      }

      // One learning_event per question so each row's concept attribution stays
      // clean (concept_id left null until quiz questions carry concept tags).
      for (const { answer, selected, isCorrect } of graded) {
        const question = questionById.get(answer.questionId)!;
        await recordLearningEvent(
          {
            type: "quiz.submit",
            ownerId: user.id,
            id: `${attemptId}__${answer.questionId}`,
            courseId,
            lessonId,
            blockId: body.blockId,
            conceptId: question.conceptId ?? null,
            questionId: answer.questionId,
            selected,
            isCorrect,
          },
          tx,
        );
      }

      // Implicit lesson completion: once every end-of-lesson quiz block has an
      // attempt, record lesson.completed (deduped by deterministic id) and
      // enqueue the learning-progress orchestration job (idempotent on lessonId).
      // A quiz rewritten under the same block id since it was answered is not
      // answered: an attempt counts for the definition it was graded against
      // (one recorded before definitions were kept counts as before).
      const attempted = await tx
        .selectDistinct({ blockId: quizAttempts.blockId, quizDigest: quizAttempts.quizDigest })
        .from(quizAttempts)
        .where(and(eq(quizAttempts.ownerId, user.id), eq(quizAttempts.lessonId, lessonId)));
      const complete = currentLesson.blocks
        .filter((b) => b.type === "quiz")
        .every((quiz) => {
          const digest = quizDefinitionDigest(quiz.questions);
          return attempted.some((row) => row.blockId === quiz.id && (row.quizDigest == null || row.quizDigest === digest));
        });
      const lessonCompleted = complete && currentLesson.progress !== "completed";
      if (complete) {
        // Advance the resume pointer: a completed lesson is no longer the
        // course's first non-completed lesson, so Continue moves to the next.
        await markLessonProgress(courseId, lessonId, user.id, "completed", tx);
        await recordLearningEvent(
          {
            type: "lesson.completed",
            ownerId: user.id,
            id: `lesson_completed_${lessonId}`,
            courseId,
            lessonId,
            graphId: course.graphId ?? null,
          },
          tx,
        );
        await enqueueLearningProgressJob(
          {
            ownerId: user.id,
            courseId,
            lessonId,
            graphId: course.graphId ?? null,
          },
          tx,
        );
        await enqueueExtractorJob(
          {
            ownerId: user.id,
            courseId,
            lessonId,
            graphId: course.graphId ?? null,
          },
          tx,
        );
      }
      const rewards = await applyQuizProgression(tx, {
        ownerId: user.id,
        attemptId,
        blockId: body.blockId,
        score,
        total,
        questionIds: graded.map(({ answer }) => answer.questionId),
        conceptIds: graded.map(({ answer }) => questionById.get(answer.questionId)?.conceptId ?? null),
        lessonId,
        lessonRole: currentLesson.role,
        lessonCompleted,
        courseId,
        timeZone: preferences.timeZone,
        now,
      });
      return { kind: "created" as const, attemptId, score, total, lessonCompleted, rewards };
    });

    if (result.kind === "gone") {
      return NextResponse.json({ error: "Quiz block not found.", code: "not_found" }, { status: 404 });
    }

    if (result.kind === "generating") {
      return NextResponse.json({ error: "This lesson is still being written. Submit once it finishes.", code: "lesson_generating" }, { status: 409 });
    }

    if (result.kind === "changed") {
      return NextResponse.json({ error: "This quiz changed. Reload the lesson and answer again.", code: "quiz_changed" }, { status: 409 });
    }

    if (result.kind === "conflict" || result.kind === "replayed") return recordedResponse(result);

    return NextResponse.json({
      ok: true,
      persisted: true,
      attemptId: result.attemptId,
      score,
      total,
      deduplicated: false,
      rewards: result.rewards,
    });
  } catch (error) {
    const safe = toSafeAuthError(error, "courses-quiz", "Failed to save quiz attempt.");
    return NextResponse.json(safe.body, { status: safe.status });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const POST = withRequestBudget(handlePost);
