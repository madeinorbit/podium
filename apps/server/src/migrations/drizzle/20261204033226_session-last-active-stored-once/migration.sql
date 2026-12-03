DROP INDEX IF EXISTS `idx_sessions_pending_activity`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_sessions_published_active`;--> statement-breakpoint
CREATE INDEX `idx_sessions_last_active` ON `sessions` (`workspace_id`,`last_active_at`);--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `published_last_active_at`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_active_publish_after`;--> statement-breakpoint
-- The session record now carries the exact last-active time (POD-7678) instead of the
-- published copy dropped above, so client apps reload the session-derived records in
-- every workspace that has a feed (POD-6920's generation rule, keyed per workspace).
INSERT INTO `sync_kind` (`workspace_id`, `kind`, `generation`)
SELECT feed.`workspace_id`, bumped.`kind`, 1
FROM `sync_feed` AS feed, (SELECT 'session' AS kind UNION ALL SELECT 'sessionUserState' UNION ALL SELECT 'message') AS bumped
WHERE true
ON CONFLICT (`workspace_id`, `kind`) DO UPDATE SET `generation` = `sync_kind`.`generation` + 1;
