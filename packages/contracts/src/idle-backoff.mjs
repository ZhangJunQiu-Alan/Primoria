const MAX_TIMER_MS = 2_147_483_647;

/** @param {number | string | undefined} value @param {number} fallback */
function parseInterval(value, fallback) {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS ? ms : fallback;
}

/** @param {number | string | undefined} base @param {number | string | undefined} max @param {number} defaultBaseMs */
export function getIdlePollIntervals(base, max, defaultBaseMs) {
  const baseMs = parseInterval(base, defaultBaseMs);
  return { baseMs, maxMs: Math.max(baseMs, parseInterval(max, 30_000)) };
}

/** @param {{ baseMs: number, maxMs: number }} intervals */
export function createIdleBackoff({ baseMs, maxMs }) {
  let nextMs = baseMs;
  return {
    reset() {
      nextMs = baseMs;
    },
    /** @param {AbortSignal} signal */
    wait(signal) {
      if (signal.aborted) return Promise.resolve();
      const delayMs = Math.min(maxMs, Math.max(baseMs, Math.round(nextMs * (1 + 0.1 * Math.random() - 0.05))));
      nextMs = Math.min(maxMs, nextMs * 2);
      return new Promise((resolve) => {
        const timer = setTimeout(finish, delayMs);
        signal.addEventListener("abort", finish, { once: true });
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve(undefined);
        }
      });
    },
  };
}
