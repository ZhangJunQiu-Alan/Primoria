-- When the request that created a run arrived. A learner's stop covers the
-- runs whose request arrived before it, never a newer message on the same
-- chat thread. Null for runs created before this column existed.
ALTER TABLE agent_runtime.runs ADD COLUMN IF NOT EXISTS requested_at timestamptz;

-- Stop requests look up a learner's active runs by chat thread.
CREATE INDEX IF NOT EXISTS agent_runtime_runs_active_client_thread_idx
  ON agent_runtime.runs (owner_id, (input->'state'->>'primoria_client_thread_id'))
  WHERE status IN ('queued', 'running');

-- When a finished run's checkpoints and inline image data were released
-- (they are only needed while it runs; a run whose image data was dropped is
-- no longer retryable). Null on a finished run: release is still due.
ALTER TABLE agent_runtime.runs ADD COLUMN IF NOT EXISTS released_at timestamptz;
CREATE INDEX IF NOT EXISTS agent_runtime_runs_unreleased_idx
  ON agent_runtime.runs (completed_at)
  WHERE released_at IS NULL AND status IN ('completed', 'failed', 'cancelled');
