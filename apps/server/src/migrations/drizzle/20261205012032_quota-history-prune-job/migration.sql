-- Existing history must be retained without waiting for another quota sample.
-- reactions: none, because quota_windows and jobs build no synced record.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'quota-history.prune', '', 'worker', 0, 0, 0
FROM quota_windows
WHERE true
ON CONFLICT DO NOTHING;
