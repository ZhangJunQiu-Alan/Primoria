"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AnalogyBlock,
  CodeBlock,
  CourseBlock,
  FillBlankItem,
  ImageBlock,
  MindMapBlock,
  MultiQuestion,
  ProblemItem,
  QuizBlock,
  QuizQuestion,
  ShortAnswerItem,
  SingleQuestion,
  Slide,
  SlideBlock,
  TextBlock,
  TransferBlock,
  TrueFalseQuestion,
  VisualBlock,
  WorksheetBlock,
  WorksheetItem,
  Lesson,
} from "@/lib/courses/types";
import { CourseInlineMarkdown, CourseMarkdown } from "@/components/course/course-markdown";
import type {
  AlgorithmVisualizationArtifact,
  EChartsArtifact,
  MathExplorerArtifact,
  MermaidArtifact,
  PhysicsSceneArtifact,
} from "@/lib/agent-os";
import { achievementByCode, LEVELS, type AchievementCode, type LevelCode } from "@/lib/gamification/catalog";
import { quizDefinitionDigest } from "@/lib/courses/quiz-definition";
import { InteractiveVisualization } from "@/components/generative-ui/interactive-visualization";
import { useInteractiveT } from "@/components/generative-ui/interactive/i18n";
import { ContentLanguageContext, fill, useBlockCopy } from "@/components/course/block-copy";

type RendererVariant = "tool" | "course";
type CodeBlockRunnerProps = {
  block: CodeBlock;
  courseId?: string;
  lessonVersion?: number;
  lessonCreatedAt?: number;
  onSaved?: (lesson: Lesson) => void;
};
type MindMapBlockRendererProps = {
  block: MindMapBlock;
  courseId?: string;
  onSaved?: (lesson: Lesson) => void;
};
type WidgetRendererProps = {
  title: string;
  description: string;
  html: string;
  dependencies?: { url: string; global?: string; kind?: "script" | "module" | "style" }[];
  onSendPrompt?: (prompt: string) => void;
  variant?: RendererVariant;
};

const MindMapBlockRenderer = dynamic<MindMapBlockRendererProps>(
  () => import("@/components/course/mind-map-block-renderer").then((mod) => mod.MindMapBlockRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading mind map..." />,
  },
);

const CodeBlockRunner = dynamic<CodeBlockRunnerProps>(
  () => import("@/components/course/code-block-view").then((mod) => mod.CodeBlockView),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading code editor..." />,
  },
);

const WidgetRenderer = dynamic<WidgetRendererProps>(
  () => import("@/components/generative-ui/widget-renderer").then((mod) => mod.WidgetRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading visualization..." />,
  },
);

const EChartsRenderer = dynamic<{ artifact: EChartsArtifact; variant?: RendererVariant }>(
  () => import("@/components/generative-ui/echarts-renderer").then((mod) => mod.EChartsRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading chart..." />,
  },
);

const MermaidRenderer = dynamic<{ artifact: MermaidArtifact; variant?: RendererVariant }>(
  () => import("@/components/generative-ui/mermaid-renderer").then((mod) => mod.MermaidRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading diagram..." />,
  },
);

const PhysicsSceneRenderer = dynamic<{ artifact: PhysicsSceneArtifact; variant?: RendererVariant }>(
  () => import("@/components/generative-ui/physics-scene-renderer").then((mod) => mod.PhysicsSceneRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading simulation..." />,
  },
);

const AlgorithmVisualizer = dynamic<{ artifact: AlgorithmVisualizationArtifact; variant?: RendererVariant }>(
  () => import("@/components/generative-ui/algorithm-visualizer").then((mod) => mod.AlgorithmVisualizer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading visualizer..." />,
  },
);

const MathExplorerRenderer = dynamic<{ artifact: MathExplorerArtifact; variant?: RendererVariant }>(
  () => import("@/components/generative-ui/math-explorer-renderer").then((mod) => mod.MathExplorerRenderer),
  {
    ssr: false,
    loading: () => <CourseLazyBlockLoading label="Loading explorer..." />,
  },
);

function CourseLazyBlockLoading({ label }: { label: string }) {
  return (
    <div className="course-lazy-block-loading" role="status">
      {label}
    </div>
  );
}

export function BlockRenderer({
  block,
  courseId,
  onLessonSaved,
  lessonVersion,
  lessonCreatedAt,
  contentLanguage,
  lessonGenerating = false,
  onPracticeStateChange,
}: {
  block: CourseBlock;
  courseId?: string;
  /** A block saved by the learner: its lesson as stored. */
  onLessonSaved?: (lesson: Lesson) => void;
  /** The version of the reader's copy of the block's lesson. */
  lessonVersion?: number;
  /** When that lesson was created (a lesson removed and created again keeps its id). */
  lessonCreatedAt?: number;
  contentLanguage?: string | null;
  /** The lesson is still a preview: its quizzes cannot be submitted yet. */
  lessonGenerating?: boolean;
  /** What the reader's Check button can do for this quiz now. */
  onPracticeStateChange?: (blockId: string, state: PracticeState) => void;
}) {
  return (
    <ContentLanguageContext.Provider value={contentLanguage ?? null}>
      <BlockView
        block={block}
        courseId={courseId}
        onLessonSaved={onLessonSaved}
        lessonVersion={lessonVersion}
        lessonCreatedAt={lessonCreatedAt}
        contentLanguage={contentLanguage}
        lessonGenerating={lessonGenerating}
        onPracticeStateChange={onPracticeStateChange}
      />
    </ContentLanguageContext.Provider>
  );
}

function BlockView({
  block,
  courseId,
  onLessonSaved,
  lessonVersion,
  lessonCreatedAt,
  contentLanguage,
  lessonGenerating,
  onPracticeStateChange,
}: {
  block: CourseBlock;
  courseId?: string;
  onLessonSaved?: (lesson: Lesson) => void;
  lessonVersion?: number;
  lessonCreatedAt?: number;
  contentLanguage?: string | null;
  lessonGenerating: boolean;
  onPracticeStateChange?: (blockId: string, state: PracticeState) => void;
}) {
  if (block.type === "text") return <TextBlockView block={block} />;
  if (block.type === "analogy") return <AnalogyBlockView block={block} />;
  if (block.type === "transfer") return <TransferBlockView block={block} />;
  if (block.type === "visual") return <VisualBlockView block={block} />;
  if (block.type === "image") return <ImageBlockView block={block} />;
  if (block.type === "code") return <CodeBlockView block={block} courseId={courseId} lessonVersion={lessonVersion} lessonCreatedAt={lessonCreatedAt} onLessonSaved={onLessonSaved} />;
  if (block.type === "quiz") {
    // Keyed by its questions too: a quiz the writer rewrote under the same id
    // starts over instead of keeping answers chosen for other questions.
    return (
      <QuizBlockView
        key={quizDefinitionKey(block)}
        block={block}
        courseId={courseId}
        contentLanguage={contentLanguage}
        lessonGenerating={lessonGenerating}
        onPracticeStateChange={onPracticeStateChange}
      />
    );
  }
  if (block.type === "mind_map") return <MindMapBlockView block={block} courseId={courseId} onLessonSaved={onLessonSaved} />;
  if (block.type === "slide") return <SlideBlockView block={block} />;
  if (block.type === "worksheet") return <WorksheetBlockView block={block} />;
  return <UnknownBlockView block={block} />;
}

function UnknownBlockView({ block }: { block: CourseBlock }) {
  const unknown = block as { type: string; title?: string };
  const [before, after = ""] = useBlockCopy().unknownType.split("{type}");
  return (
    <BlockShell kind="unknown" title={unknown.title}>
      <p className="course-block-fallback-note">
        {before}<code>{unknown.type}</code>{after}
      </p>
    </BlockShell>
  );
}

function BlockShell({
  kind,
  title,
  children,
}: {
  kind: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`course-block course-block-${kind}`}>
      {title ? (
        <div className="course-block-meta">
          <strong>{title}</strong>
        </div>
      ) : null}
      <div className="course-block-body">{children}</div>
    </div>
  );
}

function TextBlockView({ block }: { block: TextBlock }) {
  return (
    <BlockShell kind="text" title={block.title}>
      <CourseMarkdown markdown={block.markdown} />
    </BlockShell>
  );
}

function AnalogyBlockView({ block }: { block: AnalogyBlock }) {
  return (
    <BlockShell kind="analogy" title={block.title}>
      <div className="course-block-analogy">
        <div className="course-analogy-pair">
          <span className="course-analogy-side">
            <em>Familiar</em>
            <CourseInlineMarkdown markdown={block.source} className="course-analogy-value" />
          </span>
          <span className="course-analogy-arrow">≈</span>
          <span className="course-analogy-side">
            <em>Target</em>
            <CourseInlineMarkdown markdown={block.target} className="course-analogy-value" />
          </span>
        </div>
        <CourseMarkdown markdown={block.mapping} className="course-analogy-mapping" />
      </div>
    </BlockShell>
  );
}

function TransferBlockView({ block }: { block: TransferBlock }) {
  const copy = useBlockCopy();
  return (
    <BlockShell kind="transfer" title={block.title}>
      <div className="course-block-transfer">
        <div className="course-transfer-path" aria-label={copy.transferPath}>
          <span className="course-transfer-node">
            <em>{copy.transferFrom}</em>
            <CourseInlineMarkdown markdown={block.fromDomain} className="course-transfer-domain" />
          </span>
          <span className="course-transfer-arrow" aria-hidden="true">→</span>
          <span className="course-transfer-node">
            <em>{copy.transferTo}</em>
            <CourseInlineMarkdown markdown={block.toDomain} className="course-transfer-domain" />
          </span>
        </div>
        <CourseMarkdown markdown={block.explanation} className="course-transfer-explanation" />
        <div className="course-transfer-example">
          <span className="course-transfer-example-label">{copy.example}</span>
          <CourseMarkdown markdown={block.example} className="course-transfer-example-body" />
        </div>
      </div>
    </BlockShell>
  );
}

function MissingInteractiveConfig() {
  return <p role="alert">{useInteractiveT().card.configMissing}</p>;
}

function VisualBlockView({ block }: { block: VisualBlock }) {
  if (block.engine === "interactive") {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          {block.interactive ? <InteractiveVisualization payload={block.interactive} /> : <MissingInteractiveConfig />}
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  if (block.engine === "echarts" && block.echartsOption) {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          <EChartsRenderer variant="course" artifact={{ type: "echarts_widget", title: block.title ?? "Chart", description: block.description, option: block.echartsOption, height: block.echartsHeight }} />
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  if (block.engine === "mermaid" && block.mermaidDefinition) {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          <MermaidRenderer variant="course" artifact={{ type: "mermaid_diagram", title: block.title ?? "Diagram", definition: block.mermaidDefinition }} />
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  if (block.engine === "physics" && block.physicsScene) {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          <PhysicsSceneRenderer variant="course" artifact={{ type: "physics_scene", title: block.title ?? "Simulation", description: block.description, scene: block.physicsScene }} />
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  if (block.engine === "algorithm" && block.algorithmViz) {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          <AlgorithmVisualizer variant="course" artifact={{ type: "algorithm_visualization", title: block.title ?? "Algorithm", description: block.description, algorithm: block.algorithmViz.algorithm, steps: block.algorithmViz.steps }} />
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  if (block.engine === "math_explorer" && block.mathExplorer) {
    return (
      <BlockShell kind="visual" title={block.title}>
        <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
        <CourseVisualFrame>
          <MathExplorerRenderer variant="course" artifact={{ type: "math_explorer", title: block.title ?? "Explorer", description: block.description, ...block.mathExplorer }} />
        </CourseVisualFrame>
      </BlockShell>
    );
  }
  return (
    <BlockShell kind="visual" title={block.title}>
      <CourseMarkdown markdown={block.description} className="course-block-text course-visual-caption" />
      <CourseVisualFrame>
        <WidgetRenderer variant="course" title={block.title ?? "Visual"} description={block.description} html={block.html ?? ""} />
      </CourseVisualFrame>
    </BlockShell>
  );
}

function CourseVisualFrame({ children }: { children: React.ReactNode }) {
  return <div className="course-visual-frame" data-course-interactive="true">{children}</div>;
}

function ImageBlockView({ block }: { block: ImageBlock }) {
  const failed = block.status === "error" || !block.imageUrl;
  const copy = useBlockCopy();
  return (
    <BlockShell kind="image" title={block.title}>
      <figure className="course-image-block">
        {failed ? (
          <div className="course-image-error" role="img" aria-label={block.alt || copy.imageFailed}>
            <span className="course-image-error-icon" aria-hidden="true">⚠</span>
            <span className="course-image-error-text">
              {copy.imageFailed}{block.errorMessage ? `: ${block.errorMessage}` : ""}
            </span>
          </div>
        ) : (
          // The media endpoint is authenticated and dimensions vary by asset;
          // a direct browser request preserves the user's session.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className="course-image"
            src={block.imageUrl}
            alt={block.alt}
            loading="lazy"
            decoding="async"
          />
        )}
        {block.caption ? (
          <figcaption className="course-image-caption">
            <CourseInlineMarkdown markdown={block.caption} />
          </figcaption>
        ) : null}
      </figure>
    </BlockShell>
  );
}

function CodeBlockView({
  block,
  courseId,
  lessonVersion,
  lessonCreatedAt,
  onLessonSaved,
}: {
  block: CodeBlock;
  courseId?: string;
  lessonVersion?: number;
  lessonCreatedAt?: number;
  /** A block saved by the learner: its lesson as stored. */
  onLessonSaved?: (lesson: Lesson) => void;
}) {
  return (
    <BlockShell kind="code" title={block.title}>
      <CodeBlockRunner block={block} courseId={courseId} lessonVersion={lessonVersion} lessonCreatedAt={lessonCreatedAt} onSaved={onLessonSaved} />
    </BlockShell>
  );
}

function MindMapBlockView({
  block,
  courseId,
  onLessonSaved,
}: {
  block: MindMapBlock;
  courseId?: string;
  /** A block saved by the learner: its lesson as stored. */
  onLessonSaved?: (lesson: Lesson) => void;
}) {
  return (
    <BlockShell kind="mind_map" title={block.title}>
      <MindMapBlockRenderer block={block} courseId={courseId} onSaved={onLessonSaved} />
    </BlockShell>
  );
}

function SlideContent({ slide }: { slide: Slide }) {
  if (slide.layout === "title") {
    return (
      <div className="course-slide course-slide-layout-title">
        <h2 className="course-slide-title">{slide.title}</h2>
        {slide.markdown && <CourseMarkdown markdown={slide.markdown} className="course-slide-body" />}
      </div>
    );
  }
  if (slide.layout === "quote") {
    return (
      <div className="course-slide course-slide-layout-quote">
        <blockquote className="course-slide-quote">
          {slide.markdown ?? slide.title}
        </blockquote>
        {slide.markdown && <p className="course-slide-quote-label">{slide.title}</p>}
      </div>
    );
  }
  if (slide.layout === "bullets") {
    return (
      <div className="course-slide course-slide-layout-bullets">
        <h3 className="course-slide-heading">{slide.title}</h3>
        {slide.bullets && slide.bullets.length > 0 ? (
          <ul className="course-slide-bullets">
            {slide.bullets.map((b, i) => <li key={i}>{b}</li>)}
          </ul>
        ) : (
          slide.markdown && <CourseMarkdown markdown={slide.markdown} className="course-slide-body" />
        )}
      </div>
    );
  }
  // image-text (no actual image — title + markdown)
  return (
    <div className="course-slide course-slide-layout-image-text">
      <h3 className="course-slide-heading">{slide.title}</h3>
      {slide.markdown && <CourseMarkdown markdown={slide.markdown} className="course-slide-body" />}
      {slide.bullets && slide.bullets.length > 0 && (
        <ul className="course-slide-bullets">
          {slide.bullets.map((b, i) => <li key={i}>{b}</li>)}
        </ul>
      )}
    </div>
  );
}

function SlideBlockView({ block }: { block: SlideBlock }) {
  const [current, setCurrent] = useState(0);
  const total = block.slides.length;
  const slide = block.slides[Math.min(current, total - 1)];

  return (
    <BlockShell kind="slide" title={block.title}>
      <div className="course-slide-deck">
        <SlideContent slide={slide} />
        {slide.note && (
          <div className="course-slide-note">{slide.note}</div>
        )}
        <div className="course-slide-nav">
          <button
            className="course-slide-nav-btn"
            disabled={current === 0}
            onClick={() => setCurrent((c) => Math.max(0, c - 1))}
            aria-label="Previous slide"
          >
            ←
          </button>
          <span className="course-slide-counter">{current + 1} / {total}</span>
          <button
            className="course-slide-nav-btn"
            disabled={current === total - 1}
            onClick={() => setCurrent((c) => Math.min(total - 1, c + 1))}
            aria-label="Next slide"
          >
            →
          </button>
        </div>
      </div>
    </BlockShell>
  );
}

/** ready: Check can run (or retry a failed save); waiting: the lesson is
 * still generating; busy: saving; done: answered and saved, or the quiz is
 * gone or changed — Check has nothing left to do. */
export type PracticeState = "ready" | "waiting" | "busy" | "done";

function quizDefinitionKey(block: QuizBlock) {
  return `${block.id}:${quizDefinitionDigest(block.questions)}`;
}

type QuizState =
  | { phase: "answering"; selections: Record<string, string | string[] | boolean> }
  | { phase: "submitted"; selections: Record<string, string | string[] | boolean>; score: number };

type QuizSubmission = { id: string; fingerprint: string };

function quizSubmissionStorageKey(courseId: string, blockId: string) {
  return `primoria:quiz-submission:${courseId}:${blockId}`;
}

function loadQuizSubmission(courseId: string, blockId: string, fingerprint: string): QuizSubmission | null {
  try {
    const raw = window.sessionStorage.getItem(quizSubmissionStorageKey(courseId, blockId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<QuizSubmission>;
    return typeof parsed.id === "string" && parsed.fingerprint === fingerprint
      ? { id: parsed.id, fingerprint }
      : null;
  } catch {
    return null;
  }
}

function storeQuizSubmission(courseId: string, blockId: string, submission: QuizSubmission) {
  try {
    window.sessionStorage.setItem(quizSubmissionStorageKey(courseId, blockId), JSON.stringify(submission));
  } catch {
    // In-memory retry still works when storage is unavailable.
  }
}

function clearQuizSubmission(courseId: string, blockId: string, submissionId: string) {
  try {
    const key = quizSubmissionStorageKey(courseId, blockId);
    const raw = window.sessionStorage.getItem(key);
    if (!raw || (JSON.parse(raw) as Partial<QuizSubmission>).id === submissionId) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // A completed server submission does not depend on client storage cleanup.
  }
}

function isCorrect(q: QuizQuestion, sel: string | string[] | boolean | undefined): boolean {
  if (sel === undefined) return false;
  if (q.kind === "single") return sel === q.correctId;
  if (q.kind === "multi") {
    const selected = Array.isArray(sel) ? [...sel].sort() : [];
    return JSON.stringify(selected) === JSON.stringify([...q.correctIds].sort());
  }
  return sel === q.correct;
}

const QUIZ_COPY = {
  en: {
    single: "Single choice",
    multi: "Multiple choice",
    truefalse: "True or false",
    correct: "Correct",
    incorrect: "Incorrect",
    score: "Score",
    allCorrect: "All correct!",
    saveFailed: "Progress was not saved. Try again before leaving this lesson.",
    lessonGenerating: "This lesson is still being written. You can check your answers once it finishes.",
    quizChanged: "This quiz was updated. Reload the lesson to answer it again.",
    retry: "Retry saving",
    saving: "Saving…",
    xpEarned: "XP earned",
    levelUp: "Guild rank advanced",
    badgesUnlocked: "Badge unlocked",
    true: "True",
    false: "False",
  },
  zh: {
    single: "单选",
    multi: "多选",
    truefalse: "判断",
    correct: "正确",
    incorrect: "错误",
    score: "得分",
    allCorrect: "全部正确！",
    saveFailed: "学习进度未保存，请在离开课程前重试。",
    lessonGenerating: "本课还在生成，生成完成后即可检查作答。",
    quizChanged: "这道测验已更新，请刷新页面后重新作答。",
    retry: "重试保存",
    saving: "保存中…",
    xpEarned: "获得 XP",
    levelUp: "公会阶位提升",
    badgesUnlocked: "解锁徽章",
    true: "正确",
    false: "错误",
  },
} as const;

function quizCopyFor(language?: string | null) {
  return language?.toLowerCase().startsWith("zh") ? QUIZ_COPY.zh : QUIZ_COPY.en;
}

function QuizBlockView({
  block,
  courseId,
  contentLanguage,
  lessonGenerating,
  onPracticeStateChange,
}: {
  block: QuizBlock;
  courseId?: string;
  contentLanguage?: string | null;
  lessonGenerating: boolean;
  onPracticeStateChange?: (blockId: string, state: PracticeState) => void;
}) {
  const copy = quizCopyFor(contentLanguage);
  const locale = contentLanguage?.toLowerCase().startsWith("zh") ? "zh" : "en";
  const submissionRef = useRef<QuizSubmission | null>(null);
  const [rewardNotice, setRewardNotice] = useState<{
    xpAwarded: number;
    levelUp: { from: LevelCode; to: LevelCode } | null;
    unlockedAchievements: AchievementCode[];
  } | null>(null);
  const [saveError, setSaveError] = useState(false);
  // The server turned the attempt away for good (the quiz changed or is gone).
  const [stale, setStale] = useState(false);
  // Persisted quizzes wait for the finished lesson (the server refuses previews).
  const waiting = Boolean(courseId) && lessonGenerating;
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState<QuizState>({
    phase: "answering",
    selections: {},
  });

  const setSelection = useCallback((qId: string, value: string | string[] | boolean) => {
    setState((prev) => {
      if (prev.phase !== "answering") return prev;
      return { ...prev, selections: { ...prev.selections, [qId]: value } };
    });
  }, []);

  const allAnswered = block.questions.every((q) => state.selections[q.id] !== undefined);
  const practiceState: PracticeState = saving
    ? "busy"
    : stale || (state.phase === "submitted" && !saveError)
      ? "done"
      : waiting
        ? "waiting"
        : "ready";
  useEffect(() => {
    onPracticeStateChange?.(block.id, practiceState);
  }, [block.id, onPracticeStateChange, practiceState]);

  useEffect(() => {
    if (!rewardNotice) return;
    const timeout = window.setTimeout(() => setRewardNotice(null), 5_000);
    return () => window.clearTimeout(timeout);
  }, [rewardNotice]);

  const handleSubmit = useCallback(async () => {
    if (saving || waiting || stale || (state.phase === "submitted" && !saveError)) return;
    // Local score is optimistic UI only; the server regrades authoritatively.
    const score = block.questions.filter((q) => isCorrect(q, state.selections[q.id])).length;
    if (state.phase === "answering") {
      setState({ phase: "submitted", selections: state.selections, score });
    }

    if (courseId) {
      setSaving(true);
      setSaveError(false);
      const answers = block.questions.map((q) => {
        const sel = state.selections[q.id];
        if (q.kind === "single") return { kind: "single" as const, questionId: q.id, selectedId: String(sel ?? "") };
        if (q.kind === "multi") return { kind: "multi" as const, questionId: q.id, selectedIds: Array.isArray(sel) ? sel : [] };
        return { kind: "truefalse" as const, questionId: q.id, selected: sel === true };
      });
      // A retry reuses its submission id only for the same answers to the same
      // quiz: answers with the same ids to a quiz rewritten since are new.
      const quizDigest = quizDefinitionDigest(block.questions);
      const fingerprint = JSON.stringify({ quizDigest, answers });
      if (!submissionRef.current || submissionRef.current.fingerprint !== fingerprint) {
        submissionRef.current = loadQuizSubmission(courseId, block.id, fingerprint) ?? {
          id: crypto.randomUUID(),
          fingerprint,
        };
        storeQuizSubmission(courseId, block.id, submissionRef.current);
      }
      try {
        const response = await fetch(`/api/courses/${courseId}/quiz`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            blockId: block.id,
            submissionId: submissionRef.current.id,
            answers,
            quizDigest,
          }),
        });
        if (!response.ok) {
          const code = (await response.json().catch(() => null) as { code?: string } | null)?.code;
          if (response.status === 409 && code === "lesson_generating") {
            // The lesson went back to generating under us: answer again later.
            setState({ phase: "answering", selections: state.selections });
            return;
          }
          if (response.status === 404 || (response.status === 409 && code === "quiz_changed")) {
            clearQuizSubmission(courseId, block.id, submissionRef.current.id);
            setStale(true);
            return;
          }
          throw new Error("quiz persistence failed");
        }
        clearQuizSubmission(courseId, block.id, submissionRef.current.id);
        const payload = await response.json() as {
          rewards?: {
            xpAwarded: number;
            levelUp: { from: LevelCode; to: LevelCode } | null;
            unlockedAchievements: AchievementCode[];
          };
        };
        if (payload.rewards && (
          payload.rewards.xpAwarded > 0
          || payload.rewards.levelUp
          || payload.rewards.unlockedAchievements.length > 0
        )) {
          setRewardNotice(payload.rewards);
        }
      } catch {
        setSaveError(true);
      } finally {
        setSaving(false);
      }
    }
  }, [block, courseId, saveError, saving, stale, state, waiting]);

  return (
    <BlockShell kind="quiz" title={block.title}>
      <div className="course-quiz">
        {block.questions.map((q, idx) => (
          <QuestionView
            key={q.id}
            index={idx}
            question={q}
            selection={state.selections[q.id]}
            submitted={state.phase === "submitted"}
            onSelect={setSelection}
            copy={copy}
          />
        ))}
        {stale ? (
          <div className="course-quiz-save-error" role="alert">
            <span>{copy.quizChanged}</span>
          </div>
        ) : waiting && state.phase === "answering" ? (
          <div className="course-quiz-save-error" role="status">
            <span>{copy.lessonGenerating}</span>
          </div>
        ) : null}
        {!stale && (state.phase === "answering" || saveError) ? (
          <button
            className="course-quiz-submit"
            type="button"
            disabled={saving || waiting || (state.phase === "answering" && !allAnswered)}
            onClick={handleSubmit}
            tabIndex={-1}
            aria-hidden="true"
          >
            {saving ? copy.saving : state.phase === "answering" ? "Check" : copy.retry}
          </button>
        ) : null}
        {state.phase === "submitted" ? (
          <div className="course-quiz-result-stack">
            <div className="course-quiz-score">
              {copy.score}: {state.score} / {block.questions.length}
              {state.score === block.questions.length ? ` ${copy.allCorrect}` : ""}
            </div>
            {saveError && !stale ? (
              <div className="course-quiz-save-error" role="alert">
                <span>{copy.saveFailed}</span>
                <button type="button" className="course-quiz-retry" disabled={saving} onClick={handleSubmit}>
                  {saving ? copy.saving : copy.retry}
                </button>
              </div>
            ) : null}
            {rewardNotice ? (
              <div className="course-reward-toast" role="status" aria-live="polite">
                {rewardNotice.xpAwarded > 0 ? <strong>+{rewardNotice.xpAwarded} XP · {copy.xpEarned}</strong> : null}
                {rewardNotice.levelUp ? (
                  <span>{copy.levelUp} · {LEVELS.find((level) => level.code === rewardNotice.levelUp?.to)?.[locale]}</span>
                ) : null}
                {rewardNotice.unlockedAchievements.map((code) => (
                  <span key={code}>{copy.badgesUnlocked} · {achievementByCode(code)[locale][0]}</span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </BlockShell>
  );
}

function QuestionView({
  index,
  question,
  selection,
  submitted,
  onSelect,
  copy,
}: {
  index: number;
  question: QuizQuestion;
  selection: string | string[] | boolean | undefined;
  submitted: boolean;
  onSelect: (id: string, value: string | string[] | boolean) => void;
  copy: (typeof QUIZ_COPY)[keyof typeof QUIZ_COPY];
}) {
  const correct = submitted ? isCorrect(question, selection) : null;

  return (
    <div className={`course-quiz-question ${submitted ? (correct ? "is-correct" : "is-wrong") : ""}`}>
      <div className="course-quiz-q-header">
        <span className="course-quiz-q-index">{index + 1}</span>
        <span className="course-quiz-q-kind">
          {question.kind === "single" ? copy.single : question.kind === "multi" ? copy.multi : copy.truefalse}
        </span>
        {submitted && (
          <span className={`course-quiz-q-result ${correct ? "correct" : "wrong"}`}>
            {correct ? `✓ ${copy.correct}` : `✗ ${copy.incorrect}`}
          </span>
        )}
      </div>
      {/* A div: a question can hold a code block, and a <pre> inside a <p> is
          moved out of it by the HTML parser (a hydration mismatch). */}
      <div className="course-quiz-q-text"><CourseInlineMarkdown markdown={question.question} /></div>

      {question.kind === "single" && (
        <SingleChoiceView
          question={question}
          selected={typeof selection === "string" ? selection : undefined}
          submitted={submitted}
          onSelect={(id) => onSelect(question.id, id)}
        />
      )}
      {question.kind === "multi" && (
        <MultiChoiceView
          question={question}
          selected={Array.isArray(selection) ? selection : []}
          submitted={submitted}
          onSelect={(ids) => onSelect(question.id, ids)}
        />
      )}
      {question.kind === "truefalse" && (
        <TrueFalseView
          question={question}
          selected={typeof selection === "boolean" ? selection : undefined}
          submitted={submitted}
          onSelect={(val) => onSelect(question.id, val)}
          trueLabel={copy.true}
          falseLabel={copy.false}
        />
      )}

      {submitted && question.explanation && (
        <CourseMarkdown className="course-quiz-explanation" markdown={question.explanation} />
      )}
    </div>
  );
}

function SingleChoiceView({
  question,
  selected,
  submitted,
  onSelect,
}: {
  question: SingleQuestion;
  selected: string | undefined;
  submitted: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="course-quiz-choices">
      {question.choices.map((c) => {
        const isSelected = selected === c.id;
        const isCorrectChoice = submitted && c.id === question.correctId;
        const isWrongSelection = submitted && isSelected && c.id !== question.correctId;
        return (
          <button
            key={c.id}
            disabled={submitted}
            className={`course-quiz-choice ${isSelected ? "selected" : ""} ${isCorrectChoice ? "correct" : ""} ${isWrongSelection ? "wrong" : ""}`}
            onClick={() => onSelect(c.id)}
          >
            <CourseInlineMarkdown markdown={c.text} />
          </button>
        );
      })}
    </div>
  );
}

function MultiChoiceView({
  question,
  selected,
  submitted,
  onSelect,
}: {
  question: MultiQuestion;
  selected: string[];
  submitted: boolean;
  onSelect: (ids: string[]) => void;
}) {
  const toggle = (id: string) => {
    const next = selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
    onSelect(next);
  };

  return (
    <div className="course-quiz-choices">
      {question.choices.map((c) => {
        const isSelected = selected.includes(c.id);
        const isCorrectChoice = submitted && question.correctIds.includes(c.id);
        const isWrongSelection = submitted && isSelected && !question.correctIds.includes(c.id);
        return (
          <button
            key={c.id}
            disabled={submitted}
            className={`course-quiz-choice ${isSelected ? "selected" : ""} ${isCorrectChoice ? "correct" : ""} ${isWrongSelection ? "wrong" : ""}`}
            onClick={() => toggle(c.id)}
          >
            <span className="course-quiz-choice-check">{isSelected ? "☑" : "☐"}</span>
            <CourseInlineMarkdown markdown={c.text} />
          </button>
        );
      })}
    </div>
  );
}

function TrueFalseView({
  question,
  selected,
  submitted,
  onSelect,
  trueLabel,
  falseLabel,
}: {
  question: TrueFalseQuestion;
  selected: boolean | undefined;
  submitted: boolean;
  onSelect: (val: boolean) => void;
  trueLabel: string;
  falseLabel: string;
}) {
  return (
    <div className="course-quiz-choices course-quiz-truefalse">
      {([true, false] as const).map((val) => {
        const isSelected = selected === val;
        const isCorrectChoice = submitted && val === question.correct;
        const isWrongSelection = submitted && isSelected && val !== question.correct;
        return (
          <button
            key={String(val)}
            disabled={submitted}
            className={`course-quiz-choice ${isSelected ? "selected" : ""} ${isCorrectChoice ? "correct" : ""} ${isWrongSelection ? "wrong" : ""}`}
            onClick={() => onSelect(val)}
          >
            {val ? `${trueLabel} ✓` : `${falseLabel} ✗`}
          </button>
        );
      })}
    </div>
  );
}

// ── worksheet block ────────────────────────────────────────────────

function FillBlankView({
  item,
  values,
  revealed,
  onChange,
}: {
  item: FillBlankItem;
  values: string[];
  revealed: boolean;
  onChange: (idx: number, val: string) => void;
}) {
  const parts = item.prompt.split("___");
  return (
    <div className="worksheet-item-body">
      <p className="worksheet-fill-text">
        {parts.map((part, i) => (
          <span key={i}>
            {part}
            {i < parts.length - 1 && (
              <span className="worksheet-blank-wrap">
                <input
                  className={`worksheet-blank-input ${revealed ? "revealed" : ""}`}
                  value={revealed ? (item.blanks[i] ?? "") : (values[i] ?? "")}
                  readOnly={revealed}
                  onChange={(e) => onChange(i, e.target.value)}
                  size={Math.max(6, (item.blanks[i] ?? "").length + 2)}
                />
                {revealed && (
                  <span className="worksheet-blank-answer">{item.blanks[i]}</span>
                )}
              </span>
            )}
          </span>
        ))}
      </p>
    </div>
  );
}

function ShortAnswerView({
  item,
  value,
  revealed,
  onChange,
}: {
  item: ShortAnswerItem | ProblemItem;
  value: string;
  revealed: boolean;
  onChange: (val: string) => void;
}) {
  const copy = useBlockCopy();
  return (
    <div className="worksheet-item-body">
      <CourseMarkdown markdown={item.prompt} className="worksheet-prompt" />
      <textarea
        className="worksheet-textarea"
        placeholder={copy.answerPlaceholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={item.kind === "problem" ? 5 : 3}
      />
      {revealed && item.sampleAnswer && (
        <div className="worksheet-sample-answer">
          <span className="worksheet-sample-label">{copy.sampleAnswer}</span>
          <CourseMarkdown markdown={item.sampleAnswer} className="worksheet-sample-body" />
        </div>
      )}
    </div>
  );
}

function WorksheetItemView({
  item,
  index,
  fillValues,
  openValue,
  revealed,
  onFillChange,
  onOpenChange,
  onReveal,
}: {
  item: WorksheetItem;
  index: number;
  fillValues: string[];
  openValue: string;
  revealed: boolean;
  onFillChange: (idx: number, val: string) => void;
  onOpenChange: (val: string) => void;
  onReveal: () => void;
}) {
  const copy = useBlockCopy();
  const kindLabel = item.kind === "short_answer" ? copy.shortAnswer : item.kind === "fill_blank" ? copy.fillBlank : copy.problem;
  const hasAnswer = item.kind === "fill_blank"
    ? item.blanks.length > 0
    : !!item.sampleAnswer;

  return (
    <div className={`worksheet-item ${revealed ? "is-revealed" : ""}`}>
      <div className="worksheet-item-header">
        <span className="worksheet-item-index">{index + 1}</span>
        <span className="worksheet-item-kind">{kindLabel}</span>
      </div>

      {item.kind === "fill_blank" ? (
        <FillBlankView
          item={item}
          values={fillValues}
          revealed={revealed}
          onChange={onFillChange}
        />
      ) : (
        <ShortAnswerView
          item={item}
          value={openValue}
          revealed={revealed}
          onChange={onOpenChange}
        />
      )}

      {item.hint && !revealed && (
        <p className="worksheet-hint">{fill(copy.hint, { hint: item.hint })}</p>
      )}

      {hasAnswer && !revealed && (
        <button className="worksheet-reveal-btn" onClick={onReveal}>
          {copy.revealAnswer}
        </button>
      )}
    </div>
  );
}

function WorksheetBlockView({ block }: { block: WorksheetBlock }) {
  const [fillAnswers, setFillAnswers] = useState<Record<string, string[]>>({});
  const [openAnswers, setOpenAnswers] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Set<string>>(new Set());

  const handleFillChange = useCallback((itemId: string, idx: number, val: string) => {
    setFillAnswers((prev) => {
      const arr = [...(prev[itemId] ?? [])];
      arr[idx] = val;
      return { ...prev, [itemId]: arr };
    });
  }, []);

  const handleReveal = useCallback((itemId: string) => {
    setRevealed((prev) => new Set([...prev, itemId]));
  }, []);

  return (
    <BlockShell kind="worksheet" title={block.title}>
      <div className="course-worksheet">
        {block.items.map((item, idx) => (
          <WorksheetItemView
            key={item.id}
            item={item}
            index={idx}
            fillValues={fillAnswers[item.id] ?? []}
            openValue={openAnswers[item.id] ?? ""}
            revealed={revealed.has(item.id)}
            onFillChange={(i, val) => handleFillChange(item.id, i, val)}
            onOpenChange={(val) => setOpenAnswers((prev) => ({ ...prev, [item.id]: val }))}
            onReveal={() => handleReveal(item.id)}
          />
        ))}
      </div>
    </BlockShell>
  );
}
