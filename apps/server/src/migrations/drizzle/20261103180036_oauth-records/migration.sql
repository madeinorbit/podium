CREATE TABLE `oauth_records` (
	`model` text NOT NULL,
	`key` text NOT NULL,
	`payload` text NOT NULL,
	`expires_at` integer,
	`grant_id` text,
	`uid` text,
	`consumed_at` integer,
	CONSTRAINT `oauth_records_pk` PRIMARY KEY(`model`, `key`)
);
--> statement-breakpoint
CREATE INDEX `idx_oauth_records_grant` ON `oauth_records` (`grant_id`);--> statement-breakpoint
CREATE INDEX `idx_oauth_records_uid` ON `oauth_records` (`model`,`uid`);--> statement-breakpoint
CREATE INDEX `idx_oauth_records_expires` ON `oauth_records` (`expires_at`);