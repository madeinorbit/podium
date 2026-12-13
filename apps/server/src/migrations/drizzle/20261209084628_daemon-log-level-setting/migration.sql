ALTER TABLE `machines` ADD `log_level_json` text;--> statement-breakpoint
ALTER TABLE `machines` ADD `log_level_revision` integer DEFAULT 0 NOT NULL;