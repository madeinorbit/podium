CREATE TABLE `chat_packs` (
	`session_id` text NOT NULL,
	`first_seq` integer NOT NULL,
	`last_seq` integer NOT NULL,
	`max_rev` integer NOT NULL,
	`file_key` text NOT NULL,
	`bytes` integer NOT NULL,
	`items` integer NOT NULL,
	`sha256` text NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `chat_packs_pk` PRIMARY KEY(`workspace_id`, `session_id`, `first_seq`)
);
--> statement-breakpoint
ALTER TABLE `chat_items` ADD `stored_at` integer DEFAULT 0 NOT NULL;