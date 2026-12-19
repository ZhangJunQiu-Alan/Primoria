// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Course } from "@/lib/courses/types";
import type { LessonGenerationJobSummary } from "@/lib/courses/lesson-generation-jobs";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", () => ({ default: ({ children }: { children: unknown }) => children }));

const { CourseDetailClient } = await import("@/components/course/course-detail-client");
const { I18nProvider } = await import("@/lib/i18n/client");
const { getDictionary } = await import("@/lib/i18n/dictionaries");
const { codeDraftKey, discardCodeDraft, editCodeDraft, getCodeDraft, loadLatestCode } = await import("@/components/course/code-drafts");

const roots = new Set<Root>();
const quiz = {
  id: "quiz-1",
  type: "quiz" as const,
  title: "Check",
  questions: [{ id: "q1", kind: "single" as const, question: "Choose A", choices: [{ id: "a", text: "A" }, { id: "b", text: "B" }], correctId: "a" }],
};

function course(lesson: Partial<Course["lessons"][number]>): Course {
  return {
    id: "c1",
    title: "Waves",
    topic: "Waves",
    summary: "Waves",
    estimatedMinutes: 10,
    graphId: null,
    language: "en",
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    lessons: [{
      id: "l1",
      title: "First",
      description: "",
      topicId: null,
      role: "new",
      progress: "not_started",
      status: "generating",
      sortKey: 1,
      blocks: [quiz],
      estimatedMinutes: null,
      version: 1,
      ...lesson,
    }],
  } as unknown as Course;
}

function job(status: LessonGenerationJobSummary["status"]): LessonGenerationJobSummary {
  return {
    id: "job-1", courseId: "c1", lessonId: "l1", status, stage: status === "running" ? "writing" : "failed",
    attempts: 1, maxAttempts: 2, progressCompleted: 1, progressTotal: 4, lastError: null, createdAt: 1, updatedAt: 1,
  };
}

/** The server: the job runs until `stop()`; then it stops (fails, or goes
 * with its lesson). The course shows the preview until the reader has seen the
 * job stop, so only a read made after that shows the lesson as it is now. */
function server(after: { jobs: LessonGenerationJobSummary[]; course: Course | null }) {
  let stopped = false;
  let seen = false;
  let courseReadsAfter = 0;
  const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/lesson-generation-jobs")) {
      if (stopped) seen = true;
      return json({ jobs: stopped ? after.jobs : [job("running")] });
    }
    if (url === "/api/courses/c1") {
      if (!seen) return json({ course: course({}) });
      courseReadsAfter += 1;
      // A course that is gone: the owner-scoped read answers 404.
      return after.course ? json({ course: after.course }) : json({ error: "Course not found." }, 404);
    }
    return json({});
  }));
  return { stop: () => { stopped = true; }, courseReadsAfter: () => courseReadsAfter };
}

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.add(root);
  await act(async () => root.render(createElement(
    I18nProvider,
    { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
    createElement(CourseDetailClient, { initialCourse: course({}), initialLessonId: "l1", initialLessonJobs: [job("running")], copilotEnabled: false }),
  )));
  return container;
}

async function waitFor(assertion: () => void, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  }
  throw lastError;
}

beforeEach(() => {
  window.sessionStorage.clear();
  Element.prototype.scrollTo = function scrollTo() {};
  Element.prototype.scrollIntoView = function scrollIntoView() {};
  const stored = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, String(value)),
      removeItem: (key: string) => void stored.delete(key),
      clear: () => stored.clear(),
      key: (index: number) => [...stored.keys()][index] ?? null,
      get length() { return stored.size; },
    },
  });
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("the reader when the lesson's job stops without publishing", () => {
  for (const [how, after] of [
    ["fails", { jobs: [job("failed")], course: course({ status: "planned", blocks: null }) }],
    ["goes with its lesson", { jobs: [], course: course({ status: "planned", blocks: null }) }],
  ] as const) {
    it(`drops the preview and its waiting quiz when the job ${how}`, async () => {
      const { stop } = server(after);
      const container = await mount();
      await waitFor(() => expect(container.querySelector(".course-quiz")).not.toBeNull());
      expect((container.querySelector(".lesson-next") as HTMLButtonElement).disabled).toBe(true);
      stop();
      await waitFor(() => {
        expect(container.querySelector(".course-quiz")).toBeNull();
        expect(container.querySelector(".lesson-next")).toBeNull();
      });
    }, 15_000);
  }

  it("leaves a code draft for recovery when a read of the course comes in after the course was removed", async () => {
    const code = { id: "code1", type: "code", title: "Loop", language: "python", explanation: "Run it", code: "print(1)" };
    const held = course({ blocks: [quiz, code], createdAt: 5 } as never);
    const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
    let gone = false;
    let late: ((response: Response) => void) | null = null;
    let lateArmed = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/lesson-generation-jobs")) return json({ jobs: [job("running")] });
      if (url === "/api/courses/c1") {
        if (lateArmed) {
          lateArmed = false;
          return new Promise<Response>((resolve) => { late = resolve; });
        }
        return gone ? json({ error: "Course not found." }, 404) : json({ course: held });
      }
      return json({});
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.add(root);
    await act(async () => root.render(createElement(
      I18nProvider,
      { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
      createElement(CourseDetailClient, { initialCourse: held, initialLessonId: "l1", initialLessonJobs: [job("running")], copilotEnabled: false }),
    )));
    const key = codeDraftKey("c1", "code1", 5);
    editCodeDraft(key, "learner work", { base: { code: "print(1)", language: "python" }, known: 1 });
    // "Load the latest version": its read of the course (still holding the block) is slow.
    lateArmed = true;
    const loading = loadLatestCode(key, { courseId: "c1", blockId: "code1" });
    // Meanwhile the course goes, and the reader says so.
    gone = true;
    await waitFor(() => expect(container.textContent).toContain("This course was removed"), 10_000);
    await act(async () => {
      late!(json({ course: held }));
      await loading;
    });
    expect(getCodeDraft(key)).toMatchObject({ code: "learner work", loading: false });
    discardCodeDraft(key);
  }, 20_000);

  it("stops, and says so, when the whole course went with its last lecture", async () => {
    const { stop, courseReadsAfter } = server({ jobs: [], course: null });
    const container = await mount();
    await waitFor(() => expect(container.querySelector(".course-quiz")).not.toBeNull());
    stop();
    await waitFor(() => {
      expect(container.querySelector(".course-quiz")).toBeNull();
      expect(container.querySelector(".lesson-next")).toBeNull();
      expect(container.textContent).toContain("This course was removed");
      expect(container.textContent).toContain("Back to your library");
    });
    const reads = courseReadsAfter();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 6_000)));
    expect(courseReadsAfter()).toBe(reads);
  }, 20_000);
});

describe("the reader when its lesson is removed and created again while it waits", () => {
  // Folder sync removes the lesson and creates it again under the same id: it
  // comes back planned, its old job gone with it, and a new job may write it.
  function recreatedServer() {
    const state = { phase: "preview" as "preview" | "removed" | "rewriting" | "published", courseReads: 0 };
    const recreated = (lesson: Partial<Course["lessons"][number]>) =>
      course({ createdAt: 2, version: 1, status: "planned", blocks: null, ...lesson } as never);
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    const second = { ...job("running"), id: "job-2" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/lesson-generation-jobs")) {
        if (state.phase === "preview") return json({ jobs: [job("running")] });
        if (state.phase === "removed") return json({ jobs: [] });
        return json({ jobs: [state.phase === "rewriting" ? second : { ...second, status: "completed", stage: "completed" }] });
      }
      if (url === "/api/courses/c1") {
        state.courseReads += 1;
        if (state.phase === "preview") return json({ course: course({ createdAt: 1 } as never) });
        if (state.phase === "published") {
          return json({ course: recreated({ status: "generated", version: 3, blocks: [quiz] }) });
        }
        return json({ course: recreated({}) });
      }
      return json({});
    }));
    return state;
  }

  it("follows the new lesson's job until it is published, having missed the removal", async () => {
    const server = recreatedServer();
    const container = await mount();
    await waitFor(() => expect(container.querySelector(".course-quiz")).not.toBeNull());
    server.phase = "rewriting";
    // The planned lesson is not shown, but its running job is.
    await waitFor(() => {
      expect(container.querySelector(".course-quiz")).toBeNull();
      expect(container.querySelector(".lesson-pending h2")?.textContent).toBe("First");
    });
    server.phase = "published";
    await waitFor(() => {
      expect(container.querySelector(".lesson-pending")).toBeNull();
      expect(container.querySelector(".course-quiz")).not.toBeNull();
    }, 10_000);
  }, 25_000);

  it("stops when the lesson came back with no job to follow", async () => {
    const server = recreatedServer();
    const container = await mount();
    await waitFor(() => expect(container.querySelector(".course-quiz")).not.toBeNull());
    server.phase = "removed";
    await waitFor(() => {
      expect(container.querySelector(".course-quiz")).toBeNull();
      expect(container.textContent).toContain("Lesson content is not ready yet.");
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 3_000)));
    const reads = server.courseReads;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 6_000)));
    expect(server.courseReads).toBe(reads);
  }, 25_000);
});

describe("the reader when the lesson it was opened on is created again while another is shown", () => {
  // A course of lesson A and the requested lesson S (?lessonId=l2).
  const lessonA = (progress: "not_started" | "completed") =>
    ({ id: "l1", title: "First", description: "", topicId: null, role: "new", progress, status: "generated", sortKey: 1, blocks: [quiz], estimatedMinutes: null, version: 1, createdAt: 1 });
  const lessonS = (lesson: Record<string, unknown>) =>
    ({ id: "l2", title: "Second", description: "", topicId: null, role: "new", progress: "not_started", sortKey: 2, estimatedMinutes: null, ...lesson });
  const twoLessons = (lessons: unknown[]) => ({ ...course({}), lessons }) as unknown as Course;
  const sJob = (id: string, status: LessonGenerationJobSummary["status"]) => ({ ...job(status), id, lessonId: "l2", stage: status === "completed" ? "completed" : "writing" });
  // What the new job publishes, unlike anything shown before it.
  const published = { ...quiz, id: "quiz-published", questions: [{ ...quiz.questions[0]!, id: "qp", question: "Choose the published answer" }] };

  for (const [how, progress, snapshotWhileRunning] of [
    ["A is unfinished and S came back planned", "not_started", "planned"],
    ["A is finished and the reader saw S removed", "completed", "missing"],
  ] as const) {
    for (const preview of [true, false]) {
      it(`shows S once its new job publishes it${preview ? " after a preview" : ", with no preview"}, when ${how}, then stops polling`, async () => {
        let phase: "running" | "writing" | "published" = "running";
        const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
        const fetchMock = vi.fn(async (url: string) => {
          if (url.endsWith("/lesson-generation-jobs")) return json({ jobs: [sJob("job-2", phase === "published" ? "completed" : "running")] });
          if (url === "/api/courses/c1") {
            if (phase === "published") return json({ course: twoLessons([lessonA(progress), lessonS({ status: "generated", blocks: [published], version: 3, createdAt: 2 })]) });
            if (phase === "writing") return json({ course: twoLessons([lessonA(progress), lessonS({ status: "generating", blocks: [quiz], version: 2, createdAt: 2 })]) });
            return json({ course: twoLessons(snapshotWhileRunning === "planned"
              ? [lessonA(progress), lessonS({ status: "planned", blocks: null, version: 1, createdAt: 2 })]
              : [lessonA(progress)]) });
          }
          return json({});
        });
        vi.stubGlobal("fetch", fetchMock);
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        roots.add(root);
        await act(async () => root.render(createElement(
          I18nProvider,
          { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
          createElement(CourseDetailClient, {
            initialCourse: twoLessons([lessonA(progress), lessonS({ status: "generating", blocks: [quiz], version: 2, createdAt: 1 })]),
            initialLessonId: "l2",
            initialLessonJobs: [sJob("job-1", "running")],
            copilotEnabled: false,
          }),
        )));
        // The snapshot read while S was rebuilt shows A.
        await waitFor(() => expect(container.textContent).toMatch(/Lesson 1 of [12]/));
        if (preview) {
          // S's preview is shown as its new job writes it.
          phase = "writing";
          await waitFor(() => {
            expect(container.textContent).toContain("Lesson 2 of 2");
            expect((container.querySelector(".lesson-next") as HTMLButtonElement | null)?.disabled).toBe(true);
          }, 10_000);
        } else {
          // S stays planned or missing until the job reports it complete.
          await act(async () => new Promise((resolve) => setTimeout(resolve, 3_000)));
          expect(container.textContent).toMatch(/Lesson 1 of [12]/);
        }
        expect(container.textContent).not.toContain("Choose the published answer");
        phase = "published";
        await waitFor(() => {
          expect(container.textContent).toContain("Lesson 2 of 2");
          expect(container.textContent).toContain("Choose the published answer");
          expect((container.querySelector(".lesson-next") as HTMLButtonElement | null)?.disabled).toBe(false);
        }, 10_000);
        // Reconciled: neither the course nor its jobs are read any more (the
        // recommendation poll runs whatever the lesson does).
        const lessonReads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/courses/c1" || url.endsWith("/lesson-generation-jobs")).length;
        await act(async () => new Promise((resolve) => setTimeout(resolve, 1_000)));
        const settled = lessonReads();
        await act(async () => new Promise((resolve) => setTimeout(resolve, 5_500)));
        expect(lessonReads()).toBe(settled);
      }, 35_000);
    }
  }
});

describe("the reader when an accepted remediation's course is deleted", () => {
  it("closes the waiting dialog, says the course was removed, and stops polling", async () => {
    let accepted = false;
    let courseReadsAfter = 0;
    const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
    const recommendation = {
      id: "lp1", courseId: "c1", lessonId: "l1", status: "completed", stage: "completed", decisionStatus: "pending",
      lastError: null, createdAt: 1, updatedAt: 1,
      decision: {
        kind: "remediation", reason: "Review first", targetLessonId: null, targetTopicId: null, targetConceptId: null,
        proposedSortKey: null, proposedTitle: "Review", nextLessonTitle: null,
      },
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/learning-progress/recommendation")) return json({ recommendations: accepted ? [] : [recommendation] });
      if (url.endsWith("/learning-progress/lp1") && init?.method === "POST") {
        accepted = true;
        return json({ status: "accepted", kind: "remediation", lessonId: "l2" });
      }
      if (url.endsWith("/lesson-generation-jobs")) return json({ jobs: [] });
      if (url === "/api/courses/c1") {
        if (!accepted) return json({ course: course({ status: "generated", blocks: [{ id: "t1", type: "text", content: "Done." }] }) });
        // The course was deleted from the library in another tab.
        courseReadsAfter += 1;
        return json({ error: "Course not found." }, 404);
      }
      return json({});
    }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.add(root);
    await act(async () => root.render(createElement(
      I18nProvider,
      { initialLanguage: "en", initialDictionary: getDictionary("en") } as never,
      createElement(CourseDetailClient, {
        initialCourse: course({ status: "generated", blocks: [{ id: "t1", type: "text", content: "Done." }] }),
        initialLessonId: "l1",
        initialLessonJobs: [],
        copilotEnabled: false,
      }),
    )));

    await waitFor(() => expect(container.querySelector(".lesson-dialog .lesson-button.primary")).not.toBeNull());
    await act(async () => (container.querySelector(".lesson-dialog .lesson-button.primary") as HTMLElement).click());
    await waitFor(() => {
      expect(container.textContent).toContain("This course was removed");
      expect(container.querySelector(".lesson-dialog")).toBeNull();
    });
    const reads = courseReadsAfter;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 6_000)));
    expect(courseReadsAfter).toBe(reads);
  }, 20_000);
});
