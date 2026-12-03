CREATE TABLE `session_parking_facts` (
	`session_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`revision` integer NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `session_parking_facts_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_session_parking_facts_machine` ON `session_parking_facts` (`workspace_id`,`machine_id`,`session_id`);