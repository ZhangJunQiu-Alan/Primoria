export declare const TUTOR_RUN_LEASE_MS: number;

export declare const RUN_ABORT: Readonly<{
  cancelled: "cancelled";
  shutdown: "shutdown";
  budget: "budget";
  deadline: "deadline";
  leaseLost: "lease_lost";
  heartbeatFailed: "heartbeat_failed";
}>;

/** The model the tutor uses (AI_MODEL_TUTOR, else the provider default). */
export declare function resolveTutorModel(): string;

/** Days finished tutor runs are kept (AGENT_RUN_RETENTION_DAYS, default 30). */
export declare function resolveRunRetentionDays(value?: unknown): number;

export type TutorRunEvent = Record<string, any> & { type: string };

export type TutorRunOutcome = "completed" | "cancelled" | "failed" | "queued" | "lost" | "shutdown";

export declare function parseTutorRunInput(input: unknown): any;

export declare function startTutorRun(
  input: any,
  ownerId: string,
  /** requestedAt: when the run's request arrived (ms); a stop of the same
   * client thread at or after it cancels the run. */
  options?: { signal?: AbortSignal; requestedAt?: number },
  /** created: this call created the run (a repeated request only watches
   * it). */
): Promise<{ runId: string; created: boolean; execution: Promise<TutorRunOutcome> | null }>;

export declare function resumeTutorRun(
  runId: string,
  ownerId: string,
  options?: { signal?: AbortSignal },
): Promise<Promise<TutorRunOutcome> | null>;

export declare function streamTutorRunEvents(
  runId: string,
  ownerId: string,
  /** cancelOnDeadline (default true): stop the run when the stream reaches
   * its deadline; false for a request that only watches it. */
  options?: { signal?: AbortSignal; deadlineAt?: number; afterId?: number; cancelOnDeadline?: boolean },
): AsyncGenerator<TutorRunEvent>;

export declare function cancelTutorRun(runId: string, ownerId: string): Promise<boolean>;

export declare function cancelTutorRunsForClientThread(ownerId: string, clientThreadId: string, requestedAt?: number): Promise<number>;

export declare function claimNextTutorRun(workerId: string): Promise<(Record<string, any> & { id: string }) | null>;

export declare function executeTutorRun(
  run: Record<string, any>,
  options?: { signal?: AbortSignal },
): Promise<TutorRunOutcome>;

export declare function recoverStaleTutorRuns(): Promise<number>;

export declare function pruneTutorRuns(retentionDays: number): Promise<number>;

export declare function compactFinishedTutorRuns(maxRuns?: number): Promise<number>;

export declare function snapshotMessages(messages: readonly unknown[]): any[];
