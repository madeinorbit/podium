CREATE TABLE `settings` (
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`key` text NOT NULL,
	`revision` integer NOT NULL,
	`value` text NOT NULL,
	`acted_on_revision` integer DEFAULT 0 NOT NULL,
	`outcome` text,
	`reason` text,
	`confirmed_revision` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `settings_pk` PRIMARY KEY(`scope`, `scope_id`, `key`)
);
