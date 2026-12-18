import { byteStream } from "./byte-stream";

/** Past this size a JSON body is streamed: Vercel caps buffered function
 * responses at 4.5 MB, streamed ones are not capped. */
export const BUFFERED_JSON_MAX_BYTES = 1024 * 1024;

/** A JSON response for a body that can grow with what a learner keeps (a
 * whole course, with every lesson's blocks): buffered while small, streamed
 * past BUFFERED_JSON_MAX_BYTES. */
export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  if (bytes.byteLength <= BUFFERED_JSON_MAX_BYTES) return new Response(bytes, { ...init, headers });
  return new Response(byteStream(bytes), { ...init, headers });
}
