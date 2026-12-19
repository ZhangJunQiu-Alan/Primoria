// @vitest-environment jsdom
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BlockRenderer } from "../src/components/course/block-renderer";
import type { QuizBlock } from "../src/lib/courses/types";

// Server-rendered markup must survive the browser's HTML parser unchanged,
// or hydration fails (React error #418, seen on a shared course): a question
// holding a code block must not put its <pre> inside a <p>, which the parser
// closes before it.

const question = "What does this print?\n\n```python\nprint(\"Hello\")\n```";
const block: QuizBlock = {
  id: "q1",
  type: "quiz",
  title: "Output",
  questions: [{ id: "a", kind: "single", question, choices: [{ id: "x", text: "Hello" }, { id: "y", text: "Nothing" }], correctId: "x", explanation: "It prints." }],
};

function reparsed(html: string) {
  const parsed = new DOMParser().parseFromString(`<div id="root">${html}</div>`, "text/html").getElementById("root")!;
  return { parsed };
}

describe("quiz markup", () => {
  it("keeps a question's code block inside the question when parsed", () => {
    const html = renderToString(createElement(BlockRenderer, { block, contentLanguage: "en" }));
    const { parsed } = reparsed(html);
    expect(parsed.querySelector(".course-quiz-q-text pre code")?.textContent).toContain('print("Hello")');
    // Nothing of the question was moved out of it.
    expect(parsed.querySelectorAll(".course-quiz-question > pre")).toHaveLength(0);
    expect(parsed.querySelector("[node]")).toBeNull();
  });

});
