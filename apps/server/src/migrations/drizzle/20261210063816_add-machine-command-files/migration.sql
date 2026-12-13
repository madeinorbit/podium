CREATE TABLE `machine_command_files` (
	`command_id` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`storage_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_command_files_pk` PRIMARY KEY(`workspace_id`, `command_id`, `name`)
);
--> statement-breakpoint
CREATE INDEX `idx_machine_command_files_key` ON `machine_command_files` (`workspace_id`,`storage_key`);