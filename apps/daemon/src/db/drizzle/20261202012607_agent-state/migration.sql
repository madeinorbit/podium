CREATE TABLE `session_agent_state` (
	`session_id` text PRIMARY KEY,
	`state` text NOT NULL,
	`updated_at` integer NOT NULL
);
