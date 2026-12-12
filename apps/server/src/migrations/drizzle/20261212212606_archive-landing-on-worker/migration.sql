-- Preserve deadlines, holds and retries for all workspaces.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind IN (
  'housekeeping.issue-auto-archive', 'housekeeping.session-auto-archive', 'issues.finish-landing'
);
