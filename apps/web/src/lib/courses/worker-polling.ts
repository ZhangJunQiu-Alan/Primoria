import { getIdlePollIntervals } from "@primoria/contracts/idle-backoff";

export const EXHAUSTED_LEASE_SWEEP_MS = 60_000;

export function getWorkerIdlePollIntervals() {
  return getIdlePollIntervals(process.env.WORKER_IDLE_POLL_MS, process.env.WORKER_IDLE_POLL_MAX_MS, 2_500);
}

export function startWorkerTimer(task: () => Promise<unknown>, intervalMs: number, onError: (error: unknown) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<unknown>;
  function tick() {
    inFlight = Promise.resolve().then(task).catch(onError).finally(() => {
      if (!stopped) timer = setTimeout(tick, intervalMs).unref();
    });
  }
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return inFlight;
  };
}
