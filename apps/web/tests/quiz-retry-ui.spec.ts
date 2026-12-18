// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockRenderer } from "@/components/course/block-renderer";
import { quizDefinitionDigest } from "@/lib/courses/quiz-definition";
import type { QuizBlock } from "@/lib/courses/types";

const roots = new Set<Root>();
const block: QuizBlock = {
  id: "quiz-1",
  type: "quiz",
  title: "Retry check",
  questions: [{
    id: "q1",
    kind: "single",
    question: "Choose A",
    choices: [{ id: "a", text: "A" }, { id: "b", text: "B" }],
    correctId: "a",
  }],
};

type RendererProps = Parameters<typeof BlockRenderer>[0];

async function mount(props: Partial<RendererProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.add(root);
  const render = (next: Partial<RendererProps>) =>
    act(async () => root.render(createElement(BlockRenderer, { block, courseId: "course-1", contentLanguage: "en", ...next })));
  await render(props);
  return Object.assign(container, { rerender: render });
}

async function click(element: Element | null) {
  expect(element).not.toBeNull();
  await act(async () => {
    (element as HTMLElement).click();
    await Promise.resolve();
  });
}

async function waitFor(assertion: () => void, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  }
  throw lastError;
}

beforeEach(() => {
  window.sessionStorage.clear();
  vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "00000000-0000-4000-8000-000000000001") });
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("quiz persistence recovery", () => {
  it("retries with the same submission id and keeps the error visible until success", async () => {
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (requests.length === 1) throw new TypeError("response lost");
      return { ok: true, json: async () => ({ rewards: { xpAwarded: 0, levelUp: null, unlockedAchievements: [] } }) } as Response;
    }));

    const container = await mount();
    await click(container.querySelector(".course-quiz-choice"));
    await click(container.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(container.querySelector(".course-quiz-save-error")).not.toBeNull());
    expect(window.sessionStorage.length).toBe(1);

    await click(container.querySelector(".course-quiz-retry"));
    await waitFor(() => expect(container.querySelector(".course-quiz-save-error")).toBeNull());

    expect(requests).toHaveLength(2);
    expect(requests[0].submissionId).toBe(requests[1].submissionId);
    // The quiz as shown goes with the answers.
    expect(requests[0].quizDigest).toBe(quizDefinitionDigest(block.questions));
    expect(window.sessionStorage.length).toBe(0);
  });

  it("reuses an unresolved submission id after a remount when the answers match", async () => {
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      throw new TypeError("response lost");
    }));

    const first = await mount();
    await click(first.querySelector(".course-quiz-choice"));
    await click(first.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(first.querySelector(".course-quiz-save-error")).not.toBeNull());

    for (const root of roots) await act(async () => root.unmount());
    roots.clear();
    document.body.replaceChildren();

    const second = await mount();
    await click(second.querySelector(".course-quiz-choice"));
    await click(second.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(requests).toHaveLength(2));

    expect(requests[0].submissionId).toBe(requests[1].submissionId);
  });

  it("takes a new submission id for the same answers to a quiz rewritten under the same ids", async () => {
    let uuid = 0;
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => `00000000-0000-4000-8000-00000000000${++uuid}`) });
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      throw new TypeError("response lost");
    }));

    const first = await mount();
    await click(first.querySelector(".course-quiz-choice"));
    await click(first.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(first.querySelector(".course-quiz-save-error")).not.toBeNull());

    for (const root of roots) await act(async () => root.unmount());
    roots.clear();
    document.body.replaceChildren();

    const rewritten: QuizBlock = {
      ...block,
      questions: [{ ...block.questions[0], question: "Choose B", correctId: "b" } as QuizBlock["questions"][number]],
    };
    const second = await mount({ block: rewritten });
    await click(second.querySelector(".course-quiz-choice"));
    await click(second.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(requests).toHaveLength(2));

    expect(requests[0].answers).toEqual(requests[1].answers);
    expect(requests[1].submissionId).not.toBe(requests[0].submissionId);
    expect(requests[1].quizDigest).not.toBe(requests[0].quizDigest);
  });
});

describe("quiz state for the reader's Check button", () => {
  function track() {
    const states: string[] = [];
    const onPracticeStateChange = vi.fn((_blockId: string, state: string) => {
      if (states.at(-1) !== state) states.push(state);
    });
    return { states, onPracticeStateChange };
  }

  it("waits while the lesson is generating, then is ready", async () => {
    const { states, onPracticeStateChange } = track();
    const container = await mount({ lessonGenerating: true, onPracticeStateChange });
    await click(container.querySelector(".course-quiz-choice"));
    expect((container.querySelector(".course-quiz-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(states).toEqual(["waiting"]);
    await container.rerender({ lessonGenerating: false, onPracticeStateChange });
    expect((container.querySelector(".course-quiz-submit") as HTMLButtonElement).disabled).toBe(false);
    expect(states).toEqual(["waiting", "ready"]);
  });

  it("is busy while saving and done once the answer is saved", async () => {
    let finish: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const { states, onPracticeStateChange } = track();
    const container = await mount({ onPracticeStateChange });
    await click(container.querySelector(".course-quiz-choice"));
    await click(container.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(states.at(-1)).toBe("busy"));
    await act(async () => finish({ ok: true, json: async () => ({}) } as Response));
    await waitFor(() => expect(states).toEqual(["ready", "busy", "done"]));
  });

  it("goes back to answering when the lesson went back to generating", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ code: "lesson_generating" }) }) as Response));
    const { states, onPracticeStateChange } = track();
    const container = await mount({ onPracticeStateChange });
    await click(container.querySelector(".course-quiz-choice"));
    await click(container.querySelector(".course-quiz-submit"));
    await waitFor(() => expect(states).toEqual(["ready", "busy", "ready"]));
    expect(container.querySelector(".course-quiz-score")).toBeNull();
    expect(container.querySelector(".course-quiz-choice.selected")).not.toBeNull();
  });

  it("is done, with nothing to retry, when the quiz changed or is gone", async () => {
    for (const reply of [
      { status: 409, json: async () => ({ code: "quiz_changed" }) },
      { status: 404, json: async () => ({ error: "Not found" }) },
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, ...reply }) as Response));
      const { states, onPracticeStateChange } = track();
      const container = await mount({ onPracticeStateChange });
      await click(container.querySelector(".course-quiz-choice"));
      await click(container.querySelector(".course-quiz-submit"));
      await waitFor(() => expect(states.at(-1)).toBe("done"));
      expect(container.querySelector(".course-quiz-submit")).toBeNull();
      expect(container.querySelector(".course-quiz-retry")).toBeNull();
      for (const root of roots) await act(async () => root.unmount());
      roots.clear();
      document.body.replaceChildren();
    }
  });

  it("starts over when the quiz under the same id gets new questions", async () => {
    const container = await mount();
    await click(container.querySelector(".course-quiz-choice"));
    expect(container.querySelector(".course-quiz-choice.selected")).not.toBeNull();
    await container.rerender({ block: { ...block } });
    expect(container.querySelector(".course-quiz-choice.selected")).not.toBeNull();
    const rewritten: QuizBlock = {
      ...block,
      questions: [{ ...block.questions[0], question: "Choose B", correctId: "b" }],
    };
    await container.rerender({ block: rewritten });
    expect(container.textContent).toContain("Choose B");
    expect(container.querySelector(".course-quiz-choice.selected")).toBeNull();
  });
});
