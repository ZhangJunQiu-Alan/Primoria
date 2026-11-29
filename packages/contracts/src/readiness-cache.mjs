/** @template T @param {() => Promise<T>} check @param {(result: T) => boolean} isHealthy @param {number} healthyTtlMs */
export function cacheReadinessCheck(check, isHealthy, healthyTtlMs) {
  /** @type {{ result: T, expiresAt: number } | undefined} */
  let cached;
  /** @type {Promise<T> | undefined} */
  let inFlight;

  return async () => {
    if (cached && Date.now() < cached.expiresAt) return cached.result;
    if (!inFlight) {
      const startedAt = Date.now();
      inFlight = check().then((result) => {
        cached = { result, expiresAt: startedAt + (isHealthy(result) ? healthyTtlMs : 5_000) };
        return result;
      }).finally(() => {
        inFlight = undefined;
      });
    }
    return inFlight;
  };
}
