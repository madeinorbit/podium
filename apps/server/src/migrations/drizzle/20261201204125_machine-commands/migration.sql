CREATE TABLE `machine_command_heads` (
	`machine_id` text NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`last_seq` integer DEFAULT 0 NOT NULL,
	`offered` integer DEFAULT 0 NOT NULL,
	`received` integer DEFAULT 0 NOT NULL,
	`database_id` text,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_command_heads_pk` PRIMARY KEY(`workspace_id`, `machine_id`)
);
--> statement-breakpoint
CREATE TABLE `machine_commands` (
	`id` text NOT NULL,
	`machine_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`partition_key` text NOT NULL,
	`body_json` text NOT NULL,
	`on_behalf_of` text,
	`start_by` integer,
	`run_if_json` text,
	`state` text NOT NULL,
	`reason` text,
	`result_json` text,
	`cancel_requested` integer DEFAULT 0 NOT NULL,
	`after_seq` integer,
	`epoch` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`sent_at` integer,
	`ended_at` integer,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_commands_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `machine_nudges` (
	`machine_id` text NOT NULL,
	`topic` text NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_nudges_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `topic`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_machine_commands_seq` ON `machine_commands` (`workspace_id`,`machine_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_machine_commands_machine_state` ON `machine_commands` (`workspace_id`,`machine_id`,`state`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_machine_commands_state_start_by` ON `machine_commands` (`workspace_id`,`state`,`start_by`);--> statement-breakpoint
CREATE INDEX `idx_machine_commands_state_ended` ON `machine_commands` (`workspace_id`,`state`,`ended_at`);