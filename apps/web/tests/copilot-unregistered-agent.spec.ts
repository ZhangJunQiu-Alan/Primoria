// @vitest-environment jsdom

import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CopilotChatConfigurationProvider,
  CopilotKit,
  useAgent,
  useRenderCustomMessages,
} from "@copilotkit/react-core/v2";

// The chat restores a thread's history into the agent useAgent hands out
// before the runtime's /info has answered (a cold function, a slow network).
// CopilotKit's provider always registers a custom message renderer, and it
// threw "Agent not found" for a message whose agent the runtime had not
// registered yet, which took the course page down. Patched to render nothing
// for such a message (patches/@copilotkit__react-core@1.55.2-next.1.patch).

let root: Root;
let container: HTMLDivElement;

function RestoredThread() {
  const { agent } = useAgent({ agentId: "primoria_tutor", threadId: "course-v5-c1" });
  const renderCustom = useRenderCustomMessages();
  useEffect(() => {
    agent.setMessages([{ id: "m1", role: "user", content: "restored question" }]);
  }, [agent]);
  return createElement(
    "div",
    null,
    agent.messages.map((message) =>
      createElement("p", { key: message.id }, renderCustom?.({ message, position: "before" }), String(message.content ?? "")),
    ),
  );
}

beforeEach(() => {
  // /info never answers: the runtime's agents are not registered.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("a restored thread before the runtime registers its agent", () => {
  it("renders its messages instead of throwing", async () => {
    const errors: unknown[] = [];
    window.addEventListener("error", (event) => errors.push(event.error));
    await act(async () => {
      root.render(
        createElement(
          CopilotKit,
          { runtimeUrl: "/api/copilotkit", agent: "primoria_tutor", enableInspector: false },
          createElement(
            CopilotChatConfigurationProvider,
            { agentId: "primoria_tutor", threadId: "course-v5-c1" },
            createElement(RestoredThread),
          ),
        ),
      );
    });
    expect(container.textContent).toContain("restored question");
    expect(errors).toEqual([]);
  });
});
