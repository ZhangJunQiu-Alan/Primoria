-- Supabase Cron safety net for the serverless job executor.
--
-- Every minute, if some job looks stuck (queued for a while with nobody
-- claiming it, or running on an expired lease), POST the app's sweep route.
-- Normal work never waits for this: enqueues kick the executor directly and
-- slices hand over to each other. This only recovers lost kicks and killed
-- invocations.
--
-- Apply as the Supabase `postgres` role (SQL editor or Management API). The
-- app URL and the internal secret live in Vault, never in this file:
--   select vault.create_secret('<https://app>', 'primoria_app_base_url');
--   select vault.create_secret('<PRIMORIA_INTERNAL_SECRET>', 'primoria_internal_secret');
-- (scripts/setup-supabase-cron.mjs does both from environment variables.)
-- Idempotent: safe to re-run.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Private schema: not exposed through the Data API.
create schema if not exists primoria_ops;
revoke all on schema primoria_ops from public;

create or replace function primoria_ops.jobs_need_sweep()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
       exists (select 1 from public.profile_fact_intake_jobs
               where (status = 'queued' and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    or exists (select 1 from public.learning_progress_jobs
               where (status = 'queued' and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    or exists (select 1 from public.lesson_generation_jobs
               where (status = 'queued' and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    or exists (select 1 from public.material_kg_jobs
               where (status = 'queued' and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    or exists (select 1 from public.extractor_jobs
               where (status = 'queued' and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    -- Tutor runs normally execute in the chat request; this catches retries and
    -- runs whose instance died.
    or exists (select 1 from agent_runtime.runs
               where (status = 'queued' and next_attempt_at <= now() and updated_at < now() - interval '45 seconds')
                  or (status = 'running' and lease_expires_at < now()))
    -- A finished run whose checkpoints and image data were not released as it
    -- ended (agent_runtime_runs_unreleased_idx keeps this cheap).
    or exists (select 1 from agent_runtime.runs
               where released_at is null and status in ('completed', 'failed', 'cancelled')
                 and completed_at < now() - interval '2 minutes');
$$;

create or replace function primoria_ops.jobs_tick()
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  base_url text;
  secret text;
  request_id bigint;
begin
  if not primoria_ops.jobs_need_sweep() then
    return null;
  end if;

  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'primoria_app_base_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'primoria_internal_secret';
  if base_url is null or secret is null then
    raise warning 'primoria_ops.jobs_tick: Vault secrets primoria_app_base_url / primoria_internal_secret are missing';
    return null;
  end if;

  select net.http_post(
    url := rtrim(base_url, '/') || '/api/internal/jobs/sweep',
    body := jsonb_build_object('source', 'supabase-cron'),
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || secret
    ),
    timeout_milliseconds := 10000
  ) into request_id;
  return request_id;
end;
$$;

revoke all on function primoria_ops.jobs_need_sweep() from public;
revoke all on function primoria_ops.jobs_tick() from public;

-- (Re)schedule. cron.schedule with an existing name updates that job.
select cron.schedule('primoria-jobs-tick', '* * * * *', 'select primoria_ops.jobs_tick()');

-- Keep cron's run log for these jobs small (a row per minute otherwise piles
-- up); other jobs' history in the project is left alone.
select cron.schedule(
  'primoria-cron-log-cleanup',
  '17 4 * * *',
  $$delete from cron.job_run_details
    where jobid in (select jobid from cron.job where jobname in ('primoria-jobs-tick', 'primoria-cron-log-cleanup'))
      and end_time < now() - interval '3 days'$$
);
