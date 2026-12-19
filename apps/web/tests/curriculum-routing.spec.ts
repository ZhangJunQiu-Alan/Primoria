import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  detectCurriculumContext,
  resolveCurriculumRoute,
  resolveLearnerCurriculumContext,
} from "../src/lib/knowledge-graph/curriculum-routing";
import { positionLearningGoal } from "../src/lib/knowledge-graph/position-learning-goal";
import { fallbackIntakeQuestions, intakeGoal, intakeTargetAnswer } from "../src/lib/courses/course-intake";
import { encodeKnowledgeGraphQuery } from "../src/lib/knowledge-graph/query-encoding";
import { getTopicGraph } from "../src/lib/knowledge-graph/topic-graph";
import { buildConceptFrontierOutline } from "../src/lib/knowledge-graph/concept-frontier";
import { planFromPositioning } from "../src/lib/knowledge-graph/position-learning-goal";

describe("curriculum routing policy", () => {
  it("does not treat a Chinese-language goal as Mainland China curriculum context", () => {
    expect(detectCurriculumContext("我想学习高中数学")).toBeNull();
    expect(resolveCurriculumRoute({ query: "我想学习高中数学" })).toMatchObject({
      kind: "clarify",
      graphIds: expect.arrayContaining([
        "a_level_mathematics",
        "senior_secondary_mathematics",
        "singapore_h2_mathematics",
        "singapore_secondary_mathematics",
      ]),
    });
  });

  it("uses an explicit Mainland China learner fact for a generic high-school goal", () => {
    const learnerContext = resolveLearnerCurriculumContext([
      { text: "我目前在中国大陆读高中。", category: "profile_context" },
    ]);
    expect(learnerContext).toEqual({ system: null, region: "mainland_china" });
    expect(resolveCurriculumRoute({ query: "我想学习高中数学", learnerContext })).toEqual({
      kind: "restricted",
      graphIds: ["senior_secondary_mathematics"],
      context: learnerContext,
    });
  });

  it("lets an explicit goal override conflicting learner background", () => {
    const learnerContext = { system: null, region: "mainland_china" } as const;
    expect(resolveCurriculumRoute({ query: "I want to learn Singapore H2 Mathematics", learnerContext })).toEqual({
      kind: "restricted",
      graphIds: ["singapore_h2_mathematics"],
      context: { system: "singapore_h2", region: "singapore" },
    });
    expect(resolveCurriculumRoute({ query: "I study A-Level Mathematics in Singapore", learnerContext })).toEqual({
      kind: "restricted",
      graphIds: ["singapore_h2_mathematics"],
      context: { system: "singapore_h2", region: "singapore" },
    });
  });

  it("keeps Singapore mathematics ambiguous when the stage is unknown", () => {
    const learnerContext = resolveLearnerCurriculumContext([
      { text: "I study in Singapore.", category: "profile_context" },
    ]);
    expect(resolveCurriculumRoute({ query: "I want to learn mathematics", learnerContext })).toEqual({
      kind: "clarify",
      graphIds: ["singapore_h2_mathematics", "singapore_secondary_mathematics"],
    });
  });

  it("does not choose from conflicting curriculum facts", () => {
    expect(resolveLearnerCurriculumContext([
      { text: "I follow the Mainland China senior high school curriculum.", category: "profile_context" },
      { text: "I now follow Singapore H2.", category: "profile_context" },
    ])).toBeNull();
  });

  it("routes a confirmed curriculum with no matching library graph out of library", async () => {
    const learnerContext = {
      system: "mainland_china_junior_secondary",
      region: "mainland_china",
    } as const;
    expect(resolveCurriculumRoute({ query: "我想学习初中数学", learnerContext })).toEqual({
      kind: "uncovered",
      context: learnerContext,
    });

    const searchKnowledgeGraphNodes = vi.fn();
    const { result } = await positionLearningGoal(
      { query: "我想学习初中数学", curriculumContext: learnerContext },
      { searchKnowledgeGraphNodes },
    );

    expect(result).toMatchObject({
      branch: "out_of_library",
      freeformTopic: expect.stringContaining("Mainland China junior secondary curriculum"),
    });
    expect(searchKnowledgeGraphNodes).not.toHaveBeenCalled();
  });

  it("short-circuits a generic shared subject to clarification before recall", async () => {
    const searchKnowledgeGraphNodes = vi.fn();
    const runStage2Positioning = vi.fn();
    const { result } = await positionLearningGoal(
      { query: "我想学习高中数学", language: "zh" },
      { searchKnowledgeGraphNodes, runStage2Positioning },
    );

    expect(result).toMatchObject({
      branch: "clarify_subject",
      candidates: expect.arrayContaining([
        expect.objectContaining({ graphId: "senior_secondary_mathematics" }),
        expect.objectContaining({ graphId: "singapore_h2_mathematics" }),
      ]),
    });
    expect(searchKnowledgeGraphNodes).not.toHaveBeenCalled();
    expect(runStage2Positioning).not.toHaveBeenCalled();
  });

  it("constrains recall and Stage 2 to the curriculum resolved from facts", async () => {
    const query = "我想学习高中数学";
    const graphId = "senior_secondary_mathematics";
    const root = [...getTopicGraph(graphId).topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0]!;
    const searchKnowledgeGraphNodes = vi.fn(async () => ({
      encodedQuery: encodeKnowledgeGraphQuery(query),
      graphId,
      modelVersion: "test-model",
      topK: 15,
      results: [{
        graphId,
        kind: "topic" as const,
        nodeId: root.topicId,
        name: root.name,
        description: null,
        topicId: null,
        topicName: null,
        embedText: root.name,
        modelVersion: "test-model",
        distance: 0.1,
        similarity: 0.9,
      }],
    }));
    const runStage2Positioning = vi.fn(async () => ({
      outcome: "positioned" as const,
      graphId,
      mode: "subject_start" as const,
      startTopicId: root.topicId,
    }));

    const { result } = await positionLearningGoal(
      { query, curriculumContext: { system: null, region: "mainland_china" } },
      { searchKnowledgeGraphNodes, runStage2Positioning },
    );

    expect(searchKnowledgeGraphNodes).toHaveBeenCalledWith(
      expect.objectContaining({ graphId: "senior_secondary_mathematics" }),
    );
    expect(runStage2Positioning).toHaveBeenCalledWith(
      expect.objectContaining({
        graphs: [{ graphId, subject: "Mainland China Senior High School Mathematics" }],
        librarySubjects: [{ graphId, subject: "Mainland China Senior High School Mathematics" }],
      }),
      undefined,
    );
    expect(result).toMatchObject({ branch: "positioned", graphId });
  });

  it("reads the subject from the learner's goal, not from an intake answer", async () => {
    const learnerGoal = "Create a course on linear algebra, starting with vectors and matrix multiplication.";
    const query = `${learnerGoal}. purpose: Math or science coursework`;
    expect(resolveCurriculumRoute({ query, subjectQuery: learnerGoal })).toEqual({ kind: "none" });
    const graphId = "linear_algebra";
    const root = [...getTopicGraph(graphId).topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0]!;
    const searchKnowledgeGraphNodes = vi.fn(async () => ({
      encodedQuery: encodeKnowledgeGraphQuery(query),
      graphId,
      modelVersion: "test-model",
      topK: 15,
      results: [{
        graphId, kind: "topic" as const, nodeId: root.topicId, name: root.name, description: null,
        topicId: null, topicName: null, embedText: root.name, modelVersion: "test-model", distance: 0.1, similarity: 0.9,
      }],
    }));
    const runStage2Positioning = vi.fn(async () => ({
      outcome: "positioned" as const, graphId, mode: "subject_start" as const, startTopicId: root.topicId,
    }));
    const { result } = await positionLearningGoal(
      { query, learnerGoal, language: "en" },
      { searchKnowledgeGraphNodes, runStage2Positioning },
    );
    expect(result).toMatchObject({ branch: "positioned", graphId });
    // Without the learner's own words the answer's "science" still names a second subject.
    const unscoped = await positionLearningGoal({ query, language: "en" }, { searchKnowledgeGraphNodes, runStage2Positioning });
    expect(unscoped.result.branch).toBe("clarify_subject");
  });

  it("applies subject rules to the learner's goal, not to an intake answer", async () => {
    const rootOf = (graphId: string) => [...getTopicGraph(graphId).topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0]!;
    const searchKnowledgeGraphNodes = vi.fn(async (input: { query: string; graphId?: string }) => {
      const graphId = input.graphId ?? "deep_learning";
      const root = rootOf(graphId);
      return {
        encodedQuery: encodeKnowledgeGraphQuery(input.query),
        graphId,
        modelVersion: "test-model",
        topK: 15,
        results: [{
          graphId, kind: "topic" as const, nodeId: root.topicId, name: root.name, description: null,
          topicId: null, topicName: null, embedText: root.name, modelVersion: "test-model", distance: 0.1, similarity: 0.9,
        }],
      };
    });
    const runStage2Positioning = vi.fn(async (input: { graphs: { graphId: string }[] }) => ({
      outcome: "positioned" as const, graphId: input.graphs[0]!.graphId, mode: "subject_start" as const, startTopicId: rootOf(input.graphs[0]!.graphId).topicId,
    }));
    const deps = { searchKnowledgeGraphNodes, runStage2Positioning } as never;
    // Linear algebra is the learner's background, not the subject asked for.
    const deep = "I want to learn deep learning";
    const background = await positionLearningGoal({ query: `${deep}. purpose: I want to apply my linear algebra background`, learnerGoal: deep, language: "en" }, deps);
    expect(background.result).toMatchObject({ branch: "positioned", graphId: "deep_learning" });
    // A later interest named in an answer does not take the course out of the library.
    const aLevel = "I want a course in Cambridge International A-Level Mathematics";
    const later = await positionLearningGoal({ query: `${aLevel}. purpose: Artificial intelligence coursework later`, learnerGoal: aLevel, language: "en" }, deps);
    expect(later.result).toMatchObject({ branch: "positioned", graphId: "a_level_mathematics" });
    // Both subjects in the learner's own goal keep the rule.
    const both = "linear algebra for deep learning";
    const scoped = await positionLearningGoal({ query: `${both}. purpose: Personal interest`, learnerGoal: both, language: "en" }, deps);
    expect(scoped.result).toMatchObject({ branch: "positioned", graphId: "linear_algebra", mode: "goal_scoped" });
  });

  it("does not read a beneficiary or an intake answer as a scope", async () => {
    const rootOf = (graphId: string) => [...getTopicGraph(graphId).topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0]!;
    const searchKnowledgeGraphNodes = vi.fn(async (input: { query: string; graphId?: string }) => {
      const graphId = input.graphId ?? "linear_algebra";
      const root = rootOf(graphId);
      return {
        encodedQuery: encodeKnowledgeGraphQuery(input.query),
        graphId,
        modelVersion: "test-model",
        topK: 15,
        results: [{
          graphId, kind: "topic" as const, nodeId: root.topicId, name: root.name, description: null,
          topicId: null, topicName: null, embedText: root.name, modelVersion: "test-model", distance: 0.1, similarity: 0.9,
        }],
      };
    });
    const runStage2Positioning = vi.fn(async () => ({
      outcome: "positioned" as const, graphId: "linear_algebra", mode: "subject_start" as const, startTopicId: rootOf("linear_algebra").topicId,
    }));
    // The scope selector would call the library's coverage partial.
    const selectGoalScope = vi.fn(async () => ({ coverage: "partial" as const, targetConceptIds: [], reason: "test" }));
    const deps = { searchKnowledgeGraphNodes, runStage2Positioning, selectGoalScope } as never;
    // Live run 6: "for me" and the purpose answer took the course out of the library.
    const goal = "Please create a new structured course on linear algebra for me now, starting with vectors and matrix multiplication.";
    const asked = await positionLearningGoal({ query: `${goal}. purpose: School or university coursework`, learnerGoal: goal, language: "en" }, deps);
    expect(asked.result).toMatchObject({ branch: "positioned", graphId: "linear_algebra", mode: "subject_start" });
    const answered = await positionLearningGoal({ query: "Teach me linear algebra. purpose: for my robotics job", learnerGoal: "Teach me linear algebra", language: "en" }, deps);
    expect(answered.result).toMatchObject({ branch: "positioned", graphId: "linear_algebra", mode: "subject_start" });
    expect(selectGoalScope).not.toHaveBeenCalled();
    // A purpose in the learner's own words still scopes the course.
    const scoped = await positionLearningGoal({ query: "linear algebra for robotics", language: "en" }, deps);
    expect(selectGoalScope).toHaveBeenCalledTimes(1);
    expect(scoped.result.branch).toBe("out_of_library");
  });

  it("starts at the topic the learner names, not one an intake answer mentions", async () => {
    const reject = async () => { throw new Error("must not be called"); };
    const deps = { searchKnowledgeGraphNodes: reject, runStage2Positioning: reject, selectGoalScope: reject } as never;
    const questions = fallbackIntakeQuestions("en");
    const goal = "I want a course in Python fundamentals. Focus on working with text.";
    const background = intakeGoal(goal, questions, {
      background: { option: 2, detail: "" },
      purpose: { option: 1, detail: "I already know inheritance and composition from Java." },
      target: { option: 0, detail: "" },
    });
    const named = await positionLearningGoal({ query: background, learnerGoal: goal, language: "en" }, deps);
    expect(named.result).toMatchObject({ branch: "positioned", graphId: "python_fundamentals", startTopicId: "pyf_topic_working_with_text" });
    // With no topic in the goal, the answer about what to achieve first may name one.
    const plain = "I want a course in Python fundamentals.";
    const answered = (purpose: string) => {
      const answers = { background: { option: 0, detail: "" }, purpose: { option: 1, detail: purpose }, target: { option: 1, detail: "Working with text" } };
      return { query: intakeGoal(plain, questions, answers), learnerGoal: plain, intakeTarget: intakeTargetAnswer(questions, answers)!, language: "en" };
    };
    const refined = await positionLearningGoal(answered("I already know inheritance and composition from Java."), deps);
    expect(refined.result).toMatchObject({ branch: "positioned", graphId: "python_fundamentals", startTopicId: "pyf_topic_working_with_text" });
    // A purpose answer that reads like a target answer does not stand in for it.
    const lookalike = await positionLearningGoal(answered("From the Java syllabus I already finished. target: Inheritance and Composition."), deps);
    expect(lookalike.result).toMatchObject({ startTopicId: "pyf_topic_working_with_text" });
    // Nor does a long purpose answer cut the target answer out of the goal.
    const long = answered(`At work I maintain reports ${"and scripts ".repeat(24)}for my team.`);
    expect(long.query).not.toContain("Working with text");
    expect((await positionLearningGoal(long, deps)).result).toMatchObject({ startTopicId: "pyf_topic_working_with_text" });
  });

  it("builds the topic the intake target names in the subject picked from a clarification", async () => {
    const reject = async () => { throw new Error("must not be called"); };
    const deps = { searchKnowledgeGraphNodes: reject, runStage2Positioning: reject, selectGoalScope: reject } as never;
    const questions = fallbackIntakeQuestions("en");
    const goal = "I want to learn mathematics.";
    const answers = { background: { option: 0, detail: "" }, purpose: { option: 0, detail: "" }, target: { option: 1, detail: "Hypothesis testing" } };
    const { result } = await positionLearningGoal(
      { query: intakeGoal(goal, questions, answers), learnerGoal: goal, intakeTarget: intakeTargetAnswer(questions, answers)!, language: "en" },
      deps,
    );
    const plan = planFromPositioning(result);
    expect(plan.branch).toBe("clarify_subject");
    const candidates = plan.branch === "clarify_subject" ? plan.candidates : [];
    const h2 = candidates.find((candidate) => candidate.graphId === "singapore_h2_mathematics");
    const graph = getTopicGraph("singapore_h2_mathematics");
    const topic = graph.topics.find((candidate) => candidate.topicId === "sg_h2_math_topic_hypothesis_testing")!;
    expect(h2).toMatchObject({ startTopicId: topic.topicId, targetConceptId: null, targetConceptIds: topic.conceptIds.map((concept) => concept.conceptId) });
    // A subject that names no such topic still starts at its root, whole.
    const other = candidates.find((candidate) => candidate.graphId !== "singapore_h2_mathematics" && !candidate.targetConceptIds)!;
    expect(other.startTopicId).toBe(getTopicGraph(other.graphId).topics[0]!.topicId);
    // The chip's course covers the named topic, not the subject.
    const outline = (chip: { startTopicId: string; targetConceptId?: string | null; targetConceptIds?: string[] }) =>
      buildConceptFrontierOutline({ graph, startTopicId: chip.startTopicId, targetConceptId: chip.targetConceptId ?? null, targetConceptIds: chip.targetConceptIds, masteredConceptIds: new Set() });
    const named = outline(h2!);
    const whole = outline({ startTopicId: graph.topics[0]!.topicId });
    expect(named.length).toBeLessThan(whole.length);
    expect(named.flatMap((bundle) => bundle.conceptIds)).toEqual(expect.arrayContaining(topic.conceptIds.map((concept) => concept.conceptId)));
  });

  for (const goal of [
    "I want a chemistry course that examines everyday reactions.",
    "I want to study the chemistry of a mine's runoff.",
  ]) {
    it(`does not let words that only hold a name stand in for the intake target on a chip: "${goal}"`, async () => {
      const reject = async () => { throw new Error("must not be called"); };
      const deps = { searchKnowledgeGraphNodes: reject, runStage2Positioning: reject, selectGoalScope: reject } as never;
      const questions = fallbackIntakeQuestions("en");
      const answers = { background: { option: 0, detail: "" }, purpose: { option: 0, detail: "" }, target: { option: 1, detail: "Isotopes" } };
      const { result } = await positionLearningGoal(
        { query: intakeGoal(goal, questions, answers), learnerGoal: goal, intakeTarget: intakeTargetAnswer(questions, answers)!, language: "en" },
        deps,
      );
      const plan = planFromPositioning(result);
      expect(plan.branch).toBe("clarify_subject");
      const chip = plan.branch === "clarify_subject" ? plan.candidates.find((candidate) => candidate.graphId === "a_level_chemistry") : undefined;
      expect(chip).toMatchObject({ startTopicId: "che_atomic", targetConceptId: "che_isotopes", targetConceptIds: ["che_isotopes"] });
    });
  }

  it("sends a clarification chip's named targets to the course build", () => {
    const tutor = readFileSync(new URL("../src/hooks/use-primoria-copilot.tsx", import.meta.url), "utf8");
    expect(tutor).toContain("targetConceptId: typeof c.targetConceptId === \"string\" ? c.targetConceptId : null,");
    expect(tutor).toContain("targetConceptId: item.targetConceptId,\n                      targetConceptIds: item.targetConceptIds,");
  });

  it("is sent the target answer by the tutor, through the positioning route", () => {
    const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    expect(source("../src/hooks/use-primoria-copilot.tsx")).toContain("intakeTarget: (this.intake && intakeTargetAnswer(this.intake.questions, this.intake.answers)) || undefined,");
    const route = source("../src/app/api/knowledge-graph/position/route.ts");
    expect(route).toContain("intakeTarget: z.string().min(1).max(1000).optional(),");
    expect(route).toContain("positionLearningGoal({ ...body, curriculumContext })");
  });

  it("still takes the curriculum from an intake answer", () => {
    const learnerGoal = "I want to learn mathematics";
    expect(resolveCurriculumRoute({ query: `${learnerGoal}. purpose: Singapore H2 exam`, subjectQuery: learnerGoal })).toMatchObject({
      kind: "restricted",
      graphIds: ["singapore_h2_mathematics"],
    });
  });

  it("does not let lexical subject matches escape an explicit curriculum graph", async () => {
    const query = "I want to learn Cambridge International A-Level Biology from the beginning";
    const graphId = "a_level_biology";
    const root = [...getTopicGraph(graphId).topics].sort((a, b) => a.defaultOrder - b.defaultOrder)[0]!;
    const runStage2Positioning = vi.fn(async () => ({
      outcome: "positioned" as const,
      graphId,
      mode: "subject_start" as const,
      startTopicId: root.topicId,
    }));

    const { result } = await positionLearningGoal(
      { query, language: "en" },
      {
        searchKnowledgeGraphNodes: vi.fn(async () => ({
          encodedQuery: encodeKnowledgeGraphQuery(query),
          graphId,
          modelVersion: "test-model",
          topK: 15,
          results: [{
            graphId,
            kind: "topic" as const,
            nodeId: root.topicId,
            name: root.name,
            description: null,
            topicId: null,
            topicName: null,
            embedText: root.name,
            modelVersion: "test-model",
            distance: 0.1,
            similarity: 0.9,
          }],
        })),
        runStage2Positioning,
      },
    );

    expect(runStage2Positioning).toHaveBeenCalledWith(
      expect.objectContaining({
        graphs: [{ graphId, subject: "Cambridge International A-Level Biology" }],
        librarySubjects: [{ graphId, subject: "Cambridge International A-Level Biology" }],
      }),
      undefined,
    );
    expect(result).toMatchObject({ branch: "positioned", graphId });
  });
});
