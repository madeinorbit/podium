-- Saved schedules keep their due times, holds and retry state.
-- reactions: none, because only jobs move and no synced record reads jobs
UPDATE jobs SET lane = 'worker' WHERE kind = 'housekeeping.automation-fires' AND lane = 'machine-link';
