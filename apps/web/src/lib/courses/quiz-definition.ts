import type { QuizQuestion } from "./types";

// Keys sorted at every level and undefined fields left out: the same quiz
// read from jsonb (which reorders keys) or built in the browser digests alike.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => [key, canonical(record[key])]),
    );
  }
  return value;
}

/** A digest of a quiz's questions as the reader shows them (prompts, options,
 * answers): the browser sends it with its answers, so answers to a quiz that
 * was rewritten since are not graded against the new one (the block id stays
 * when the course editor rewrites a block). Runs in the browser and on the
 * server alike (cyrb53, 53 bits). */
export function quizDefinitionDigest(questions: readonly QuizQuestion[]): string {
  const text = JSON.stringify(canonical(questions));
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
