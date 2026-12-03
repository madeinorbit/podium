ALTER TABLE `sessions` ADD `last_human_input_at` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `active` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `busy` integer DEFAULT 0 NOT NULL;