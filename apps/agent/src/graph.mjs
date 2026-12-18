// Composition point for the primoria_tutor graph. Tool implementations,
// prompts, middleware, and model wiring live in their own modules; only the
// createDeepAgent assembly happens here. Cross-runtime Zod schemas come from
// @primoria/contracts/artifacts/schemas.
import { MemorySaver } from "@langchain/langgraph";
import { CompositeBackend, createDeepAgent, FilesystemBackend, StateBackend } from "deepagents";
import { createModel } from "./model.mjs";
import { resolveSkillsDir } from "./skills-dir.mjs";
import { SYSTEM_PROMPT, subagents } from "./prompts.mjs";
import {
  PrimoriaContextSchema,
  primoriaContextMiddleware,
  primoriaCourseDetailMiddleware,
  primoriaHistoryTrimMiddleware,
  primoriaTutorStyleMiddleware,
} from "./middleware.mjs";
import {
  planVisualizationTool,
  render3dSceneTool,
  stemRendererTool,
  widgetRendererTool,
} from "./tools/visualization.mjs";
import {
  renderAlgorithmTool,
  renderChartTool,
  renderDiagramTool,
  renderGraphTool,
  renderMathExplorerTool,
  renderMoleculeTool,
  renderPhysicsSceneTool,
  renderWaveTool,
} from "./tools/renderers.mjs";
import { getCourseCardTool, positionLearningGoalTool, requestCourseIntakeTool } from "./tools/course.mjs";
import { openInteractiveComponentTool, searchInteractiveComponentsTool } from "./tools/interactive.mjs";
import { renderChatQuizTool } from "./tools/quiz.mjs";

/** Scratch files live in graph state (checkpointed per run); only `/skills/`
 * reads real files. Nothing else touches the disk, which is read-only in a
 * serverless function. */
function createTutorBackend() {
  return new CompositeBackend(new StateBackend(), {
    "/skills/": new FilesystemBackend({ rootDir: resolveSkillsDir(), virtualMode: true }),
  });
}

/** Build the tutor graph. Call it where it is used: building it at import
 * time would create a model client (and require provider keys) during builds.
 * @param {{ checkpointer?: any }} [options] */
export function createPrimoriaGraph({ checkpointer = new MemorySaver() } = {}) {
  return createDeepAgent({
    name: "primoria-tutor",
    model: createModel(),
    tools: [
      planVisualizationTool,
      widgetRendererTool,
      renderChatQuizTool,
      getCourseCardTool,
      renderChartTool,
      renderDiagramTool,
      renderPhysicsSceneTool,
      render3dSceneTool,
      renderAlgorithmTool,
      renderMathExplorerTool,
      renderWaveTool,
      renderGraphTool,
      renderMoleculeTool,
      stemRendererTool,
      positionLearningGoalTool,
      requestCourseIntakeTool,
      openInteractiveComponentTool,
      searchInteractiveComponentsTool,
    ],
    systemPrompt: SYSTEM_PROMPT,
    // concept-agent explains to the learner, so it follows the same persona.
    subagents: subagents.map((subagent) =>
      subagent.name === "concept-agent" ? { ...subagent, middleware: [primoriaTutorStyleMiddleware] } : subagent),
    middleware: [primoriaContextMiddleware, primoriaHistoryTrimMiddleware, primoriaTutorStyleMiddleware, primoriaCourseDetailMiddleware],
    contextSchema: PrimoriaContextSchema,
    checkpointer,
    backend: createTutorBackend(),
    skills: ["/skills/"],
  });
}
