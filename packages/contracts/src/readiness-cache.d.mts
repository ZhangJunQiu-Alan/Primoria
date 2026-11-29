export function cacheReadinessCheck<T>(
  check: () => Promise<T>,
  isHealthy: (result: T) => boolean,
  healthyTtlMs: number,
): () => Promise<T>;
