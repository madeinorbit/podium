DROP TABLE `maintenance_leases`;--> statement-breakpoint
ALTER TABLE `maintenance_commands` DROP COLUMN `fencing_token`;
--> statement-breakpoint
-- Reactions: none, because only unsynced jobs and outside-effect receipts change.
-- Every existing workspace gets the sparse recurring retention jobs. The other
-- rows name an existing reason; each handler rechecks it and its deadline.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT sync_feed.workspace_id, kinds.kind, '', 'worker', 0, 0, 0
FROM sync_feed,
 (SELECT 'housekeeping.event-log-prune' AS kind
  UNION ALL SELECT 'housekeeping.change-log-prune'
  UNION ALL SELECT 'housekeeping.maintenance-commands-prune'
  UNION ALL SELECT 'housekeeping.applied-mutations-prune') AS kinds
WHERE true ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.projector-lag', '', 'machine-link', 0, 0, 0
FROM sync_feed WHERE true ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.message-expiry', '', 'worker', 0, 0, 0
FROM messages WHERE delivery_status = 'stored' AND (expires_at IS NOT NULL OR lifecycle = 'wait')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.queued-messages-expiry', session_id, 'worker', 0, 0, 0
FROM queued_messages WHERE true ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.automation-fires', id, 'machine-link', 0, 0, 0
FROM automations WHERE enabled AND next_run_at IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.issue-auto-archive', id, 'machine-link', 0, 0, 0
FROM issues WHERE NOT archived AND deleted_at IS NULL AND (stage = 'done' OR closed_reason IS NOT NULL)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.session-auto-archive', id, 'machine-link', 0, 0, 0
FROM sessions WHERE NOT archived AND stopped_at IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.worktree-gc', id, 'machine-link', 0, 0, 0
FROM issues WHERE worktree_path IS NOT NULL AND closed_at IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'housekeeping.connect-scans', id, 'machine-link', 0, 0, 0
FROM machines WHERE revoked_at IS NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'housekeeping.steward-poll', '', 'machine-link', 0, 0, 0
FROM podium_events WHERE true ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM maintenance_commands WHERE job_kind NOT IN ('worktree-gc', 'connect-scan');
--> statement-breakpoint
-- Preserve the prior steward activation watermark so an upgrade cannot skip pending events.
UPDATE steward_state SET key = 'background-worker-ownership-v1' WHERE key = 'janitor-ownership-v1';
