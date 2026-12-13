CREATE TABLE `machine_quota_readings` (
	`workspace_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`body` text NOT NULL,
	`reported_at` text NOT NULL,
	CONSTRAINT `machine_quota_readings_pk` PRIMARY KEY(`workspace_id`, `machine_id`)
);
