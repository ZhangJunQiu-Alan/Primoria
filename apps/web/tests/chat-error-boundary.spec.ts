// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// A chat that fails to render stays in its panel (the course page around it
// keeps working) and can be loaded again.

const mocks = vi.hoisted(() => ({ failing: false, agent: { messages: [], setMessages: () => {}, setState: () => {} } }));
vi.mock("@copilotkit/react-core/v2", () => {
  const stub = () => null;
  return {
    CopilotChat: () => {
      if (mocks.failing) throw new Error("Agent not found");
      return createElement("p", null, "chat ready");
    },
    CopilotChatAssistantMessage: stub, CopilotChatMessageView: stub, CopilotChatUserMessage: stub, CopilotChatInput: stub,
    CopilotChatSuggestionView: stub, CopilotChatView: stub, CopilotChatAttachmentQueue: stub, CopilotChatReasoningMessage: stub, CopilotChatToolCallsView: stub,
    useAgentContext: stub, useConfigureSuggestions: stub, UseAgentUpdate: { OnMessagesChanged: "messages" },
    useAgent: () => ({ agent: mocks.agent }),
  };
});
vi.mock("@/hooks/use-primoria-copilot", () => ({ sanitizeCopilotAssistantText: (text: string) => text }));
vi.mock("@/components/course/course-markdown", () => ({ CourseMarkdown: () => null }));
vi.mock("../src/components/tutor/home-summary", () => ({ HomeSummarySection: () => null }));
vi.mock("@/lib/copilot-thread-history", () => ({
  ensureThreadSummary: (_id: string, summary: unknown) => summary,
  hydrateThreadMessagesFromServer: vi.fn(async () => []),
  persistChatFeedbackToServer: vi.fn(),
  persistThreadMessageToServer: vi.fn(async () => {}),
  persistThreadSummaryToServer: vi.fn(async () => {}),
}));

import { PrimoriaCopilotChatSurface } from "../src/components/tutor/copilot-chat-surface";

afterEach(() => { vi.restoreAllMocks(); });

describe("the chat surface", () => {
  it("shows a notice with a reload button when the chat throws, and loads it again", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.failing = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement("main", null, createElement("h1", null, "Lesson"), createElement(PrimoriaCopilotChatSurface, { threadId: "course-v5-c1" })));
    });
    expect(container.querySelector("h1")?.textContent).toBe("Lesson");
    const retry = container.querySelector<HTMLButtonElement>('[role="alert"] button');
    expect(retry).not.toBeNull();
    mocks.failing = false;
    await act(async () => { retry!.click(); });
    expect(container.textContent).toContain("chat ready");
    await act(async () => root.unmount());
  });
});
