ALTER TABLE `held_sessions` ADD `purpose` text;--> statement-breakpoint
ALTER TABLE `held_sessions` ADD `ever_typed` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `held_sessions` ADD `parking` text;