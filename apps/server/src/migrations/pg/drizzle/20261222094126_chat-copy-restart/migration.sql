-- podium:backfill-job
-- Restart the copy of older conversation items (`chat.copy-runtime-items`, POD-9054) where it
-- stopped at its retry limit (POD-9189): the build that first ran it wrote the synced session row
-- outside a change-log commit, so every run was refused, and a parked job is never tried again.
-- Its cursor, if any run committed, stays where it is. Only a parked row is touched: a copy that
-- is waiting, running or done is left alone. Due 2 minutes from now, with fresh attempts: that
-- build parks the row about 2 minutes after it takes it, and its worker may still be running
-- for a moment while this migration does. No later: a daemon that asks for its history while the
-- row exists is told to ask again in 10 minutes.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, kind, job_key, lane,
  (extract(epoch from clock_timestamp()) * 1000)::bigint + 120000,
  created_at,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
FROM jobs WHERE kind = 'chat.copy-runtime-items' AND parked_at IS NOT NULL
ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
  due_at = excluded.due_at,
  pending_due_at = NULL,
  attempt = 0,
  last_error = NULL,
  parked_at = NULL,
  revision = jobs.revision + 1,
  updated_at = excluded.updated_at;
