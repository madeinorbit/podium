-- Preserve due times, holds, attempts and pending schedules for every workspace.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind = 'operations.cleanup';
