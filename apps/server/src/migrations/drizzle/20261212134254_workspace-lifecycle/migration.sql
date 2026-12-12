CREATE TABLE `workspace_lifecycle_events` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`at` integer NOT NULL,
	`event` text NOT NULL,
	`kind` text,
	`level` text,
	`by` text NOT NULL,
	`detail` text,
	CONSTRAINT `workspace_lifecycle_events_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `workspace_state` (
	`workspace_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`purge_started_at` integer,
	CONSTRAINT `workspace_state_pk` PRIMARY KEY(`workspace_id`)
);
--> statement-breakpoint
CREATE TABLE `workspace_suspensions` (
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`level` text NOT NULL,
	`reason` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` integer NOT NULL,
	CONSTRAINT `workspace_suspensions_pk` PRIMARY KEY(`workspace_id`, `kind`),
	CONSTRAINT "workspace_suspensions_kind" CHECK(kind IN ('billing', 'abuse', 'deletion')),
	CONSTRAINT "workspace_suspensions_level" CHECK(level IN ('read_only', 'suspended', 'deleting'))
);
--> statement-breakpoint
ALTER TABLE `sync_feed` ADD `suspended_level` text;
--> statement-breakpoint
-- Every workspace provisioned before this migration gets its state row (POD-8490): on a
-- self-hosted install the one workspace, local. Its feed was minted when it was provisioned.
INSERT INTO `workspace_state` (`workspace_id`, `created_at`)
SELECT `workspace_id`, `minted_at` FROM `sync_feed` WHERE true ON CONFLICT DO NOTHING;