/** What a learner may keep in one block. A request is capped at 4.5 MB on
 * Vercel, and the block also travels inside every course response (and a
 * code block inside the course Tutor's context); quotes and escapes grow it
 * when it is encoded. Shared by the save route and the editors. */
export const MAX_CODE_BLOCK_CHARS = 100_000;
export const MAX_MIND_MAP_BYTES = 200_000;

/** The size of a mind map as it is saved: UTF-8 bytes of its JSON. */
export function mindMapBytes(root: unknown): number {
  return new TextEncoder().encode(JSON.stringify(root ?? null)).byteLength;
}
