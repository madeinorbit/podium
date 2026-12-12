-- Saved scans and reminders keep their deadlines, holds and retry state.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker'
WHERE lane = 'machine-link' AND kind IN ('housekeeping.connect-scans', 'housekeeping.steward-poll');
