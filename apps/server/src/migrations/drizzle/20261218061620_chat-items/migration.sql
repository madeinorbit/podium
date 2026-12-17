CREATE TABLE `chat_items` (
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`item_key` text NOT NULL,
	`rev` integer NOT NULL,
	`role` text NOT NULL,
	`ts` text,
	`body` text NOT NULL,
	`body_bytes` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `chat_items_pk` PRIMARY KEY(`workspace_id`, `session_id`, `seq`)
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `has_transcript` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `chat_items_key` ON `chat_items` (`workspace_id`,`session_id`,`item_key`);--> statement-breakpoint
CREATE INDEX `idx_chat_items_rev` ON `chat_items` (`workspace_id`,`session_id`,`rev`);