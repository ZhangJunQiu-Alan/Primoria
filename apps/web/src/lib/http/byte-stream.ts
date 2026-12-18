// Chunk size for streamed byte responses.
const STREAM_CHUNK_BYTES = 256 * 1024;

/** A response body that sends `bytes` as a stream: Vercel caps buffered
 * function responses at 4.5 MB, streamed ones are not capped. */
export function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}
