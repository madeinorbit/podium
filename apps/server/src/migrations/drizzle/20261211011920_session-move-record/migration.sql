CREATE TABLE `machine_moves` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`session_id` text NOT NULL,
	`source_machine_id` text NOT NULL,
	`target_machine_id` text NOT NULL,
	`step` text NOT NULL,
	`round` integer NOT NULL,
	`outcome` text,
	`reason` text,
	`requested_by` text NOT NULL,
	`accountable_member` text NOT NULL,
	`effect_id` text NOT NULL,
	`source_repo_path` text NOT NULL,
	`target_repo_path` text,
	`target_cwd` text,
	`source_abort` text,
	`target_abort` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `machine_moves_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `adopt_move_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_moves_open_session` ON `machine_moves` (`workspace_id`,`session_id`) WHERE "outcome" IS NULL;