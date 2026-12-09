CREATE TABLE `machine_links` (
	`machine_id` text NOT NULL,
	`holder` text NOT NULL,
	`address` text NOT NULL,
	`attached_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_links_pk` PRIMARY KEY(`workspace_id`, `machine_id`)
);
