CREATE TABLE `report_values` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`body` text NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `report_values_pk` PRIMARY KEY(`kind`, `key`)
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_reports` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
	`delivery_id` text NOT NULL,
	`type` text NOT NULL,
	`value_key` text,
	`body` text NOT NULL,
	`enqueued_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_reports`(`seq`, `delivery_id`, `type`, `value_key`, `body`, `enqueued_at`) SELECT `seq`, `delivery_id`, `type`, `value_key`, `body`, `enqueued_at` FROM `reports`;--> statement-breakpoint
DROP TABLE `reports`;--> statement-breakpoint
ALTER TABLE `__new_reports` RENAME TO `reports`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `reports_delivery_id` ON `reports` (`delivery_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `reports_value_key` ON `reports` (`value_key`);--> statement-breakpoint
CREATE INDEX `reports_type` ON `reports` (`type`);