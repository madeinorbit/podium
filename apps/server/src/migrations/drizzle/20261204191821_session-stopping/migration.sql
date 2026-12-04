ALTER TABLE `sessions` ADD `stopping_json` text;--> statement-breakpoint
CREATE INDEX `idx_sessions_stopping` ON `sessions` (`workspace_id`) WHERE "sessions"."stopping_json" IS NOT NULL;