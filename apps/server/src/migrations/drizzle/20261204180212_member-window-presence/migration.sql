CREATE TABLE `member_window_presence` (
	`workspace_id` text NOT NULL,
	`member_id` text NOT NULL,
	`leases_json` text NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT `member_window_presence_pk` PRIMARY KEY(`workspace_id`, `member_id`)
);
