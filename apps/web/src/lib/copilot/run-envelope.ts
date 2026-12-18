// CopilotKit's browser client talks to /api/copilotkit in one of two shapes:
// single-endpoint transport wraps the run input in { method, params, body },
// the REST transport posts the run input itself. Code that inspects the run
// input (messages, context) must look inside the envelope.

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSingleRouteEnvelope(body: unknown): body is JsonObject & { method: string } {
  return isObject(body) && typeof body.method === "string";
}

/** The AG-UI run input inside a request body, or null when there is none. */
export function runInputOf(body: unknown): JsonObject | null {
  if (isSingleRouteEnvelope(body)) return isObject(body.body) ? body.body : null;
  return isObject(body) ? body : null;
}

/** The same request body with the run input's messages replaced. */
export function withRunMessages(body: unknown, messages: unknown[]): unknown {
  if (isSingleRouteEnvelope(body)) {
    return isObject(body.body) ? { ...body, body: { ...body.body, messages } } : body;
  }
  return isObject(body) ? { ...body, messages } : body;
}
