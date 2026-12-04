CREATE TABLE `session_tool_tokens` (
	`session_id` text NOT NULL,
	`salt` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `session_tool_tokens_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_session_tool_tokens_hash` ON `session_tool_tokens` (`workspace_id`,`token_hash`);