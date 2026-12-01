CREATE TABLE `machine_setting_state` (
	`machine_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`key` text NOT NULL,
	`sent_revision` integer DEFAULT 0 NOT NULL,
	`observed_revision` integer DEFAULT 0 NOT NULL,
	`outcome` text,
	`reason` text,
	`observed_at` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_setting_state_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `scope`, `scope_id`, `key`)
);
