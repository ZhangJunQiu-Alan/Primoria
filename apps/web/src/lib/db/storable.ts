/** Values as Postgres can store them: text columns reject NUL characters, and
 * jsonb rejects them and lone surrogate halves too (both are valid in a JS
 * string and in JSON). */
export function storableString(value: string): string {
  return value.replace(/\u0000/g, "").toWellFormed();
}

export function storableJson<T>(value: T): T {
  if (typeof value === "string") return storableString(value) as T;
  if (Array.isArray(value)) return value.map(storableJson) as T;
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[storableString(key)] = storableJson(entry);
    return result as T;
  }
  return value;
}
