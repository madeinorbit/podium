CREATE TABLE `machine_report_heads` (
	`machine_id` text NOT NULL,
	`database_id` text,
	`epoch` integer DEFAULT 0 NOT NULL,
	`saved_through` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_report_heads_pk` PRIMARY KEY(`workspace_id`, `machine_id`)
);
--> statement-breakpoint
CREATE TABLE `machine_reports_parked` (
	`machine_id` text NOT NULL,
	`epoch` integer NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`error` text NOT NULL,
	`parked_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_reports_parked_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `epoch`, `seq`)
);
--> statement-breakpoint
CREATE INDEX `idx_machine_reports_parked_kind` ON `machine_reports_parked` (`workspace_id`,`kind`);