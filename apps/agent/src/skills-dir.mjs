import { existsSync } from "node:fs";
import path from "node:path";

// Where the tutor's skill files live. Never derived from import.meta.url: the
// web app bundles this package, so module URLs do not point at source files.
// The Agent server and agent tests run with cwd = apps/agent; the web app (and
// its deployed functions) run with cwd = apps/web.
/** @returns {string} */
export function resolveSkillsDir(cwd = process.cwd()) {
  const configured = process.env.PRIMORIA_AGENT_SKILLS_DIR?.trim();
  const candidates = configured
    ? [path.resolve(cwd, configured)]
    : [path.join(cwd, "skills"), path.join(cwd, "../agent/skills"), path.join(cwd, "apps/agent/skills")];
  return candidates.find((dir) => existsSync(path.join(dir, "primoria-visual-ui"))) ?? candidates[0];
}
