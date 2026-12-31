-- POD-9534: WORKTREE CLEAN-UP ROWS SAVED FOR THE OLD LANE MOVE TO THE BACKGROUND WORKER.
-- `housekeeping.worktree-gc` runs on lane `worker` since 2026-12-11, but its saved rows were left on
-- `machine-link`, a lane no process takes any more: a task closed before the move was never
-- looked at again. Every such row moves. One that is due now, on no hold and not parked, gets a
-- minute of its own, oldest first, so a workspace with hundreds of old worktrees does not ask its
-- machines for all of them at once. Each run still reads the task, the setting and the sessions
-- again before it proposes or asks for anything. The rest keep their due time, hold and retries.
-- reactions: none, because only jobs move and no synced record reads jobs
WITH late AS (
  SELECT workspace_id, job_key,
    row_number() OVER (PARTITION BY workspace_id ORDER BY due_at, job_key) AS place
  FROM jobs
  WHERE kind = 'housekeeping.worktree-gc' AND lane = 'machine-link'
    AND holder IS NULL AND parked_at IS NULL
    AND due_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER)
)
UPDATE jobs SET lane = 'worker', due_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) + late.place * 60000
FROM late
WHERE jobs.workspace_id = late.workspace_id AND jobs.kind = 'housekeeping.worktree-gc'
  AND jobs.job_key = late.job_key;
--> statement-breakpoint
UPDATE jobs SET lane = 'worker'
WHERE kind = 'housekeeping.worktree-gc' AND lane = 'machine-link';
