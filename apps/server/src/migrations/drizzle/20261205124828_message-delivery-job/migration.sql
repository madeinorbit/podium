-- POD-7917 (design POD-7834 D9): when a waiting message is tried is the background job
-- `messages.deliver`, one row per target (key `<kind>:<id>`, payload the target), and no longer a
-- queue, a walk at start and a 5-minute sweep in one server process's memory. Messages saved
-- before this migration have no job row yet: schedule one, due now, for every distinct target
-- that has a waiting (`stored`) message; its first run hands them on, or holds them as before.
-- A message to the operator has no target and is never tried.
-- reactions: none, because it writes only the jobs table, which no record type reads
INSERT INTO `jobs` (`workspace_id`, `kind`, `job_key`, `lane`, `due_at`, `payload_json`, `created_at`, `updated_at`)
SELECT DISTINCT `workspace_id`, 'messages.deliver', `to_kind` || ':' || `to_id`, 'machine-link', 0,
  json_object('kind', `to_kind`, 'id', `to_id`), 0, 0
FROM `messages`
WHERE `delivery_status` = 'stored' AND `to_kind` IN ('session', 'issue') AND `to_id` IS NOT NULL
ON CONFLICT DO NOTHING;
