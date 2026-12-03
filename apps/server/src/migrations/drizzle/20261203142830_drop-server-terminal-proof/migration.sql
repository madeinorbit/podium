ALTER TABLE `sessions` ADD `agent_state_live` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP TABLE `session_terminal_candidates`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `activity_count`;--> statement-breakpoint
ALTER TABLE `session_observation_checkpoints` DROP COLUMN `checkpoint_json`;