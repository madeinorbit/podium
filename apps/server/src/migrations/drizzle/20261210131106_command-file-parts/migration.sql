ALTER TABLE `machine_command_files` ADD `parts` integer;--> statement-breakpoint
ALTER TABLE `machine_command_files` ADD `chunk_bytes` integer;--> statement-breakpoint
ALTER TABLE `machine_command_files` ADD `generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `machine_command_files` ADD `part_digests` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `machine_commands` ADD `files_closed` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_machine_command_files` (
	`command_id` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text,
	`parts` integer,
	`chunk_bytes` integer,
	`generation` integer DEFAULT 0 NOT NULL,
	`part_digests` text DEFAULT '[]' NOT NULL,
	`storage_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_command_files_pk` PRIMARY KEY(`workspace_id`, `command_id`, `name`)
);
--> statement-breakpoint
INSERT INTO `__new_machine_command_files`(`command_id`, `name`, `size`, `sha256`, `storage_key`, `created_at`, `workspace_id`) SELECT `command_id`, `name`, `size`, `sha256`, `storage_key`, `created_at`, `workspace_id` FROM `machine_command_files`;--> statement-breakpoint
DROP TABLE `machine_command_files`;--> statement-breakpoint
ALTER TABLE `__new_machine_command_files` RENAME TO `machine_command_files`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_machine_command_files_key` ON `machine_command_files` (`workspace_id`,`storage_key`);