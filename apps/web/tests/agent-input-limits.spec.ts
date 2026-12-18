import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { AGENT_INPUT_MAX_ARRAY_ITEMS, exceedsAgentInputArrayLimit } from "@primoria/contracts/agent-input-limits";

const items = (n: number, value: unknown = 0) => Array.from({ length: n }, () => value);

describe("exceedsAgentInputArrayLimit", () => {
  it("allows inputs at the limit and rejects one element over it", () => {
    expect(exceedsAgentInputArrayLimit({ messages: items(AGENT_INPUT_MAX_ARRAY_ITEMS) })).toBe(false);
    expect(exceedsAgentInputArrayLimit({ messages: items(AGENT_INPUT_MAX_ARRAY_ITEMS + 1) })).toBe(true);
  });

  it("sums messages, tools, context, toolCalls, and content parts", () => {
    const quarter = AGENT_INPUT_MAX_ARRAY_ITEMS / 4;
    const input = {
      messages: [
        { role: "assistant", toolCalls: items(quarter - 1) },
        { role: "user", content: items(quarter - 1) },
      ],
      tools: items(quarter),
      context: items(quarter),
    };
    expect(exceedsAgentInputArrayLimit(input)).toBe(false);
    input.context.push(0);
    expect(exceedsAgentInputArrayLimit(input)).toBe(true);
  });

  it("ignores non-object bodies and string message content", () => {
    for (const body of [null, undefined, "x", 1, []]) expect(exceedsAgentInputArrayLimit(body)).toBe(false);
    expect(exceedsAgentInputArrayLimit({ messages: [{ role: "user", content: "x".repeat(AGENT_INPUT_MAX_ARRAY_ITEMS * 2) }] })).toBe(false);
  });
});

describe("agent input limit wiring", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("rejects oversized Tutor input before CopilotKit parses it", () => {
    const route = read("../src/app/api/copilotkit/route.ts");
    const post = route.slice(route.indexOf("export const POST"));
    expect(post.indexOf("exceedsAgentInputArrayLimit(envelopeInput)")).toBeGreaterThan(-1);
    expect(post.indexOf("exceedsAgentInputArrayLimit(envelopeInput)")).toBeLessThan(post.indexOf("handleRequest("));
  });

  it("stores input values as Postgres can, and refuses keys it would have to rewrite", async () => {
    const { parseTutorRunInput } = await import("@primoria/agent/runtime/inline");
    const base = { threadId: "t", runId: "r", tools: [], context: [], forwardedProps: {}, messages: [{ id: "m", role: "user", content: "a\u0000b \ud83d" }] };
    const parsed = parseTutorRunInput({ ...base, state: {} });
    expect(parsed.messages[0].content).toBe("ab \ufffd");
    // Two keys that differ only by a NUL would collapse into one (and could
    // replace a field the server set), so such input is refused.
    for (const state of [{ "primoria_owner_id\u0000": "x", primoria_owner_id: "owner" }, { "key\ud800": 1 }]) {
      expect(() => parseTutorRunInput({ ...base, state })).toThrow(expect.objectContaining({ code: "invalid_agent_input" }));
    }
  });

  it("rejects oversized Agent input before AG-UI parses it", async () => {
    const { parseTutorRunInput } = await import("@primoria/agent/runtime/inline");
    const input = { threadId: "t", runId: "r", state: {}, tools: [], context: [], forwardedProps: {}, messages: items(AGENT_INPUT_MAX_ARRAY_ITEMS + 1, { id: "m", role: "user", content: "x" }) };
    expect(() => parseTutorRunInput(input)).toThrow(expect.objectContaining({ code: "agent_input_too_large" }));
  });
});
