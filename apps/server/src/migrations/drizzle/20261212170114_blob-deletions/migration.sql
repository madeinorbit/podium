CREATE TABLE `blob_deletions` (
	`workspace_id` text NOT NULL,
	`key` text NOT NULL,
	`is_prefix` integer NOT NULL,
	`requested_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	CONSTRAINT `blob_deletions_pk` PRIMARY KEY(`workspace_id`, `key`, `is_prefix`)
);
--> statement-breakpoint
CREATE INDEX `idx_blob_deletions_due` ON `blob_deletions` (`workspace_id`,`due_at`,`key`,`is_prefix`);