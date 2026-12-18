export type JobLogLevel = "info" | "warn" | "error";

/** One structured JSON line per event; fields must never carry secrets or
 * learner content. */
export function jobLog(level: JobLogLevel, message: string, fields: Record<string, unknown> = {}) {
  const text = JSON.stringify({ ts: new Date().toISOString(), scope: "jobs", message, ...fields });
  if (level === "error") console.error(text);
  else if (level === "warn") console.warn(text);
  else console.log(text);
}
