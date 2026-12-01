CREATE TABLE `delivery_records` (
	`session_id` text NOT NULL,
	`row_id` text NOT NULL,
	`stored_at` text,
	`started_at` text,
	`outcome` text,
	CONSTRAINT `delivery_records_pk` PRIMARY KEY(`session_id`, `row_id`)
);
--> statement-breakpoint
CREATE TABLE `reports` (
	`seq` integer PRIMARY KEY,
	`delivery_id` text NOT NULL,
	`type` text NOT NULL,
	`value_key` text,
	`body` text NOT NULL,
	`enqueued_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reports_delivery_id` ON `reports` (`delivery_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `reports_value_key` ON `reports` (`value_key`);--> statement-breakpoint
CREATE INDEX `reports_type` ON `reports` (`type`);