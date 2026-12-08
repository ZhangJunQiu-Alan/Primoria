import { createRequire } from "node:module";
import { createMemoryProvider } from "@primoria/memory";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod/v3";

const requireFromWeb = createRequire(import.meta.url);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps AG-UI record fields and A2UI component schemas usable after the Zod override", () => {
  const runtimeRequire = createRequire(requireFromWeb.resolve("@copilotkit/runtime"));
  const { RunAgentInputSchema } = runtimeRequire("@ag-ui/core");
  const messages = [{ id: "activity", role: "activity", activityType: "note", content: { saved: true } }];
  const tools = [{ name: "example", description: "Example", parameters: {}, metadata: { optional: true } }];

  expect(RunAgentInputSchema.parse({
    threadId: "thread",
    runId: "run",
    messages,
    tools,
    context: [],
  })).toMatchObject({ messages, tools });

  const reactRequire = createRequire(requireFromWeb.resolve("@copilotkit/react-core"));
  const { extractCatalogComponentSchemas } = reactRequire("@copilotkit/a2ui-renderer");
  expect(extractCatalogComponentSchemas()).toContainEqual(expect.objectContaining({
    name: "Text",
    props: expect.objectContaining({ type: "object", required: ["text"] }),
  }));
});

it("checks collection size before parsing elements on the Zod compatibility path", async () => {
  const validateItem = vi.fn(() => true);
  const item = z.string().refine(validateItem);

  expect(z.array(item).max(1).safeParse(["first"]).success).toBe(true);
  expect(validateItem).toHaveBeenCalledOnce();
  validateItem.mockClear();

  expect(z.array(item).max(1).safeParse(["first", "second"]).success).toBe(false);
  expect((await z.array(item).length(1).safeParseAsync(["first", "second"])).success).toBe(false);
  expect(z.tuple([item]).safeParse(["first", "second"]).success).toBe(false);
  expect(z.set(item).max(1).safeParse(new Set(["first", "second"])).success).toBe(false);
  expect(validateItem).not.toHaveBeenCalled();
});

it("uses the Mem0 hosted client to add and search course memory", async () => {
  vi.stubEnv("MEM0_TELEMETRY", "false");
  const fetchMock = vi.fn(async (url: string) => {
    switch (new URL(url).pathname) {
      case "/v1/ping/":
        return Response.json({ status: "ok" });
      case "/v3/memories/add/":
        return Response.json([{ id: "memory" }]);
      case "/v3/memories/search/":
        return Response.json({ results: [{ id: "memory", memory: "Reviewed limits." }] });
      default:
        throw new Error(`Unexpected Mem0 request to ${url}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  const provider = createMemoryProvider({ apiKey: "test-key", host: "https://memory.example" });
  const scope = { type: "user_course", userId: "learner", courseId: "course" } as const;

  await expect(provider.add({ scope, messages: [{ role: "user", content: "Reviewed limits." }] }))
    .resolves.toEqual({ ok: true, ids: ["memory"] });
  await expect(provider.search({ scope, query: "limits" }))
    .resolves.toEqual([expect.objectContaining({ id: "memory", text: "Reviewed limits." })]);
});

it("keeps the Mem0 OSS fact transforms usable with LangChain structured output", async () => {
  vi.stubEnv("MEM0_TELEMETRY", "false");
  const memoryRequire = createRequire(requireFromWeb.resolve("@primoria/memory"));
  const sdkRequire = createRequire(memoryRequire.resolve("mem0ai"));
  const { LangchainLLM } = memoryRequire("mem0ai/oss");
  const { toJsonSchema } = sdkRequire("@langchain/core/utils/json_schema");
  const invoke = vi.fn();
  const llm = new LangchainLLM({
    model: {
      invoke,
      withStructuredOutput(schema: z.ZodType) {
        const jsonSchema = toJsonSchema(schema);
        if (!jsonSchema.properties?.facts) throw new Error("Missing facts schema");
        return { invoke: async () => schema.parse({ facts: [{ fact: "Reviewed limits." }] }) };
      },
    },
  });

  await expect(llm.generateResponse([{
    role: "system",
    content: "Personal Information Organizer: extract relevant pieces of information",
  }])).resolves.toBe('{"facts":["Reviewed limits."]}');
  expect(invoke).not.toHaveBeenCalled();
});
