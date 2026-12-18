import { describe, expect, it } from "vitest";
import { quizDefinitionDigest } from "../src/lib/courses/quiz-definition";
import type { QuizQuestion } from "../src/lib/courses/types";

const question = {
  id: "q1",
  kind: "single",
  question: "Which wave needs a medium?",
  choices: [{ id: "a", text: "Sound" }, { id: "b", text: "Light" }],
  correctId: "a",
} as unknown as QuizQuestion;

describe("quizDefinitionDigest", () => {
  it("is the same for the same quiz whatever its key order or undefined fields", () => {
    const reordered = JSON.parse('{"correctId":"a","choices":[{"text":"Sound","id":"a"},{"text":"Light","id":"b"}],"question":"Which wave needs a medium?","kind":"single","id":"q1"}');
    expect(quizDefinitionDigest([reordered])).toBe(quizDefinitionDigest([question]));
    expect(quizDefinitionDigest([{ ...question, conceptId: undefined } as QuizQuestion])).toBe(quizDefinitionDigest([question]));
  });

  it("changes with the prompt, the choices, the answer or the order", () => {
    const base = quizDefinitionDigest([question]);
    expect(quizDefinitionDigest([{ ...question, question: "Which wave needs no medium?" } as QuizQuestion])).not.toBe(base);
    expect(quizDefinitionDigest([{ ...question, correctId: "b" } as QuizQuestion])).not.toBe(base);
    expect(quizDefinitionDigest([{ ...question, choices: [...(question as unknown as { choices: unknown[] }).choices].reverse() } as unknown as QuizQuestion])).not.toBe(base);
    const second = { ...question, id: "q2" } as QuizQuestion;
    expect(quizDefinitionDigest([question, second])).not.toBe(quizDefinitionDigest([second, question]));
  });
});
