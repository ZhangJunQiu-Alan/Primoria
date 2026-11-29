type IdlePollIntervals = { baseMs: number; maxMs: number };

export function getIdlePollIntervals(
  base: number | string | undefined,
  max: number | string | undefined,
  defaultBaseMs: number,
): IdlePollIntervals;

export function createIdleBackoff(intervals: IdlePollIntervals): {
  reset(): void;
  wait(signal: AbortSignal): Promise<void>;
};
