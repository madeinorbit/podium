CREATE TABLE `sandbox_saves` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`machine_id` text NOT NULL,
	`kind` text NOT NULL,
	`session_id` text,
	`repo_path` text,
	`worktree_path` text,
	`branch` text,
	`mark` text NOT NULL,
	`facts_json` text NOT NULL,
	`size_bytes` integer,
	`saved_at` integer NOT NULL,
	`present` integer DEFAULT true NOT NULL,
	`problem` text,
	CONSTRAINT `sandbox_saves_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `work_saved` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `saved_at` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `save_problem` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `unused_since` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `delete_at` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `delete_unsaved` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `return_json` text;--> statement-breakpoint
CREATE INDEX `idx_issues_machine` ON `issues` (`workspace_id`,`machine_id`,`seq`) WHERE "issues"."machine_id" IS NOT NULL AND "issues"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_sandbox_saves_machine` ON `sandbox_saves` (`workspace_id`,`machine_id`,`id`);--> statement-breakpoint
CREATE INDEX `idx_sandbox_saves_session` ON `sandbox_saves` (`workspace_id`,`session_id`);