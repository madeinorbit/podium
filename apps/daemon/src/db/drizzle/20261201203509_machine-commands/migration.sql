CREATE TABLE `machine_command_marks` (
	`id` integer PRIMARY KEY,
	`epoch` integer NOT NULL,
	`mark` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `machine_commands` (
	`seq` integer PRIMARY KEY,
	`id` text NOT NULL,
	`epoch` integer NOT NULL,
	`kind` text NOT NULL,
	`partition_key` text NOT NULL,
	`body` text NOT NULL,
	`run_if` text,
	`state` text NOT NULL,
	`reason` text,
	`result` text,
	`cancel_requested` integer DEFAULT 0 NOT NULL,
	`received_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_commands_id` ON `machine_commands` (`id`);--> statement-breakpoint
CREATE INDEX `machine_commands_state` ON `machine_commands` (`state`);