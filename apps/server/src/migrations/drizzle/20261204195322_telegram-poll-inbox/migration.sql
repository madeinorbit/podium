CREATE TABLE `telegram_inbox` (
	`workspace_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`update_id` integer NOT NULL,
	`chat_id` text NOT NULL,
	`update_json` text NOT NULL,
	`received_at` text NOT NULL,
	`handled_at` text,
	CONSTRAINT `telegram_inbox_pk` PRIMARY KEY(`workspace_id`, `bot_id`, `update_id`)
);
--> statement-breakpoint
CREATE TABLE `telegram_poll_state` (
	`workspace_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`next_offset` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `telegram_poll_state_pk` PRIMARY KEY(`workspace_id`)
);
--> statement-breakpoint
CREATE TABLE `telegram_replies` (
	`workspace_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`update_id` integer NOT NULL,
	`ordinal` integer NOT NULL,
	`method` text NOT NULL,
	`body_json` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	CONSTRAINT `telegram_replies_pk` PRIMARY KEY(`workspace_id`, `bot_id`, `update_id`, `ordinal`)
);
--> statement-breakpoint
CREATE TABLE `telegram_setups` (
	`workspace_id` text NOT NULL,
	`setup_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`user_id` text NOT NULL,
	`code` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	CONSTRAINT `telegram_setups_pk` PRIMARY KEY(`workspace_id`, `setup_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_telegram_inbox_chat` ON `telegram_inbox` (`workspace_id`,`bot_id`,`chat_id`,`handled_at`,`update_id`);--> statement-breakpoint
CREATE INDEX `idx_telegram_inbox_pairing` ON `telegram_inbox` (`workspace_id`,`bot_id`,`received_at`);--> statement-breakpoint
CREATE INDEX `idx_telegram_setups_user` ON `telegram_setups` (`workspace_id`,`user_id`);
--> statement-breakpoint
-- Existing bot tokens gain a cursor and a poll job without opening their sealed material.
-- The first held poll fills bot_id from the token. These are private tables, not records.
INSERT INTO `telegram_poll_state` (`workspace_id`, `bot_id`, `next_offset`)
SELECT `workspace_id`, '', 0 FROM `workspace_secrets`
WHERE `key` = 'notifications.telegramBotToken'
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO `jobs` (`workspace_id`, `kind`, `job_key`, `lane`, `due_at`, `created_at`, `updated_at`)
SELECT `workspace_id`, 'telegram.poll', '', 'worker', 0, 0, 0 FROM `telegram_poll_state`
WHERE true
ON CONFLICT DO NOTHING;
