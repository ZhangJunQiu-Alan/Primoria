import { ChatOpenAI } from "@langchain/openai";
import { ChatAnthropic } from "@langchain/anthropic";

// One structured line per LLM call so prompt-cache hit rate is observable in
// dev/prod logs. Field names vary by provider; every lookup is best-effort.
// Disable with PRIMORIA_LLM_USAGE_LOG=0.
/** @param {string} source */
function usageLogCallbacks(source) {
  if (process.env.PRIMORIA_LLM_USAGE_LOG === "0") return [];
  const startedAt = new Map();
  return [
    {
      /**
       * @param {unknown} _llm
       * @param {unknown[]} _prompts
       * @param {string} runId
       */
      handleLLMStart(_llm, _prompts, runId) {
        startedAt.set(String(runId), Date.now());
      },
      /**
       * @param {any} output
       * @param {string} runId
       */
      handleLLMEnd(output, runId) {
        try {
          const message = output?.generations?.[0]?.[0]?.message;
          const usage = message?.usage_metadata ?? {};
          const raw = message?.response_metadata?.usage ?? output?.llmOutput?.tokenUsage ?? {};
          console.log(
            JSON.stringify({
              ts: new Date().toISOString(),
              message: "llm usage",
              source,
              provider: process.env.AI_PROVIDER ?? "openai-compatible",
              model: message?.response_metadata?.model_name ?? message?.response_metadata?.model ?? null,
              durationMs: startedAt.has(String(runId)) ? Date.now() - startedAt.get(String(runId)) : null,
              cost: null,
              inputTokens: usage.input_tokens ?? raw.prompt_tokens ?? raw.promptTokens ?? null,
              outputTokens: usage.output_tokens ?? raw.completion_tokens ?? raw.completionTokens ?? null,
              cacheReadTokens:
                usage.input_token_details?.cache_read ??
                raw.prompt_cache_hit_tokens ??
                raw.prompt_tokens_details?.cached_tokens ??
                null,
              cacheWriteTokens: usage.input_token_details?.cache_creation ?? null,
            }),
          );
        } catch {
          // observability must never break the call
        } finally {
          startedAt.delete(String(runId));
        }
      },
    },
  ];
}

/** Per-request deadline for tutor calls. Without one the provider SDKs wait
 * 600 s and LangChain retries 6 times, far past a serverless function's life;
 * the run's AbortSignal (cancel / time budget) also cancels in-flight calls. */
export const TUTOR_MODEL_TIMEOUT_MS = 120_000;

export function resolveTutorModel() {
  const provider = process.env.AI_PROVIDER || "openai-compatible";
  return process.env.AI_MODEL_TUTOR?.trim() ||
    (provider === "anthropic-compatible" ? process.env.ANTHROPIC_MODEL : process.env.OPENAI_MODEL) ||
    (provider === "anthropic-compatible" ? "claude-3-5-sonnet-latest" : "gpt-5.4");
}

/**
 * @param {{ streaming?: boolean, model?: string, temperature?: number }} [options]
 */
export function createModel(options = {}) {
  const provider = process.env.AI_PROVIDER || "openai-compatible";
  const streaming = options.streaming ?? true;
  const baseUrl =
    provider === "anthropic-compatible" ? process.env.ANTHROPIC_BASE_URL : process.env.OPENAI_BASE_URL;
  const apiKey =
    provider === "anthropic-compatible" ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
  const model = options.model ?? resolveTutorModel();
  if (!apiKey) throw new Error(`Missing ${provider === "anthropic-compatible" ? "ANTHROPIC" : "OPENAI"}_API_KEY`);

  if (provider === "anthropic-compatible") {
    return new ChatAnthropic({
      model,
      apiKey,
      anthropicApiUrl: baseUrl?.replace(/\/$/, ""),
      temperature: options.temperature ?? 0.2,
      maxTokens: streaming ? 24000 : 4096,
      streaming,
      callbacks: usageLogCallbacks("tutor-agent"),
      maxRetries: 1,
      clientOptions: {
        timeout: TUTOR_MODEL_TIMEOUT_MS,
        maxRetries: 0,
      },
    });
  }

  if (!baseUrl) throw new Error("Missing OPENAI_BASE_URL");
  return new ChatOpenAI({
    model,
    apiKey,
    temperature: options.temperature ?? 0.2,
    maxTokens: 24000,
    streaming,
    // DeepSeek defaults to thinking mode; the tutor runs without it for latency
    // and output-token cost (decision 2026-10-24, checked with the style eval).
    modelKwargs: model.startsWith("deepseek-") ? { thinking: { type: "disabled" } } : undefined,
    callbacks: usageLogCallbacks("tutor-agent"),
    maxRetries: 1,
    timeout: TUTOR_MODEL_TIMEOUT_MS,
    configuration: { baseURL: baseUrl.replace(/\/$/, ""), maxRetries: 0 },
  });
}
