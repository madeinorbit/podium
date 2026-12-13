-- POD-8103: THE DELIVERY JOBS NO TIME NEEDS, DROPPED ONCE (from POD-7974's boot step).
-- Before POD-7974 a target whose mail waited for its recipient (an issue with no session, a
-- parked session and `wait` mail) kept its `messages.deliver` row and ran every 30 minutes,
-- handing nothing on. Such a target now has no row: a session or issue change re-arms it. Each
-- boot of a workspace dropped the rows saved before; this migration drops them once, so a load
-- issues no statement for it. Dropped: idle (not held, not parked, no pending reason) and due
-- past the 30-second safety net, so a fresh send's row and a trigger's row due now stay. A target
-- with a waiting `wake` row keeps its row: a wake cooldown or a used-up spawn budget ends at a
-- time.
-- reactions: none, because it deletes only rows of the jobs table, which no record type reads
DELETE FROM `jobs`
WHERE `kind` = 'messages.deliver'
  AND `holder` IS NULL AND `parked_at` IS NULL AND `pending_due_at` IS NULL
  AND `due_at` > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + 30000
  AND NOT EXISTS (
    SELECT 1 FROM `messages` AS m
    WHERE m.`workspace_id` = `jobs`.`workspace_id`
      AND m.`to_kind` || ':' || m.`to_id` = `jobs`.`job_key`
      AND m.`delivery_status` = 'stored' AND m.`lifecycle` = 'wake'
  );
