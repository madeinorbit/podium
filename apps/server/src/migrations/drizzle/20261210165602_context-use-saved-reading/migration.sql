CREATE TABLE `session_context_use` (
	`session_id` text NOT NULL,
	`used_tokens` integer,
	`capacity_tokens` integer,
	`percent` integer NOT NULL,
	`measured_at` text NOT NULL,
	`observed_at` text NOT NULL,
	`machine_id` text NOT NULL,
	`saved_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `session_context_use_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
