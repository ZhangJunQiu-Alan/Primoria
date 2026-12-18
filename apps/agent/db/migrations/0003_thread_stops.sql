-- A stop the learner pressed for a chat thread. The run it was meant for may
-- not be stored yet (the run request is still being prepared on another
-- instance): a run whose request arrived before the stop is cancelled as soon
-- as it is created.
CREATE TABLE IF NOT EXISTS agent_runtime.thread_stops (
  owner_id text NOT NULL,
  client_thread_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  PRIMARY KEY (owner_id, client_thread_id)
);

CREATE INDEX IF NOT EXISTS agent_runtime_thread_stops_requested_idx
  ON agent_runtime.thread_stops (requested_at);
