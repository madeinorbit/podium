CREATE TABLE `message_spawn_budgets` (
	`issue_key` text NOT NULL,
	`day` text NOT NULL,
	`count` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `message_spawn_budgets_pk` PRIMARY KEY(`workspace_id`, `issue_key`, `day`)
);
--> statement-breakpoint
CREATE TABLE `session_message_hops` (
	`session_id` text NOT NULL,
	`hop` integer NOT NULL,
	`set_at` text NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `session_message_hops_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
ALTER TABLE `queued_messages` ADD `failure_reported_at` integer;