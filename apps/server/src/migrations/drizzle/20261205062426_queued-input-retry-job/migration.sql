-- POD-7916 (design POD-7834 D10): the 60-second queued-input sweep that ran in every server
-- process became the background job `sessions.queued-input`, one row per workspace. Rows queued
-- before this migration have no job row yet: schedule it, due now, for every workspace that holds
-- a queued row; its first run nudges the machines of running sessions, or ends.
-- reactions: none, because it writes only the jobs table, which no record type reads
INSERT INTO `jobs` (`workspace_id`, `kind`, `job_key`, `lane`, `due_at`, `created_at`, `updated_at`)
SELECT DISTINCT `queued_messages`.`workspace_id`, 'sessions.queued-input', '', 'worker', 0, 0, 0
FROM `queued_messages`
WHERE true
ON CONFLICT DO NOTHING;
