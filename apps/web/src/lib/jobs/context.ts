import { AsyncLocalStorage } from "node:async_hooks";

// Kept apart from the executor so job stores can ask "am I inside a slice?"
// without importing the executor (which imports every job store).
export const executorContext = new AsyncLocalStorage<{ workerId: string }>();

/** True while code runs inside an executor slice. Work enqueued there is picked
 * up by the same slice's claim loop or by its hand-over, so no kick is needed. */
export function isInsideExecutor(): boolean {
  return executorContext.getStore() !== undefined;
}
