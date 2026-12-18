CREATE TABLE `chat_bodies` (
	`session_id` text NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	`media_type` text NOT NULL,
	`parts` integer NOT NULL,
	`stored_at` integer NOT NULL,
	`lost_reason` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `chat_bodies_pk` PRIMARY KEY(`workspace_id`, `session_id`, `sha256`)
);
