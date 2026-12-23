-- podium:backfill-job
-- Fill older chats from the server's own raw copy of their harness's file (POD-9204): the file is
-- gone from the machine, which said it has no history, so they show empty. The job
-- `chat.history-from-copy` does it after the deploy, one chat per run; it ends at once where no raw
-- copies are kept.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'chat.history-from-copy', '', 'worker',
  0,
  (extract(epoch from clock_timestamp()) * 1000)::bigint,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
FROM sync_feed WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
