CREATE TABLE `machine_report_values` (
	`machine_id` text NOT NULL,
	`kind` text NOT NULL,
	`value_key` text NOT NULL,
	`epoch` integer NOT NULL,
	`seq` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_report_values_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `kind`, `value_key`)
);
