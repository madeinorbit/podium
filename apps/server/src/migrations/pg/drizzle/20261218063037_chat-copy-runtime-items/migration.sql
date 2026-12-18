-- podium:backfill-job
-- Copy the finished items still kept only in the event log (`podium_events`, kind
-- `session.runtime`) into `chat_items`, below the rows the gate wrote (POD-9054). The job
-- `chat.copy-runtime-items` does it after the deploy, a bounded batch per run.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'chat.copy-runtime-items', '', 'worker', 0,
  (extract(epoch from clock_timestamp()) * 1000)::bigint,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
FROM sync_feed WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
  due_at = CASE WHEN jobs.holder IS NULL THEN 0 ELSE jobs.due_at END,
  pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at ELSE 0 END,
  payload_json = NULL,
  updated_at = excluded.updated_at,
  revision = jobs.revision + 1,
  attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
  parked_at = NULL,
  last_error = NULL;
