CREATE TABLE `session_records` (
	`namespace` text NOT NULL,
	`session_id` text NOT NULL,
	`body` text NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `session_records_pk` PRIMARY KEY(`namespace`, `session_id`)
);
