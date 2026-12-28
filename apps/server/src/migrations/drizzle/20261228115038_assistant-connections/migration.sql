CREATE TABLE `assistant_connections` (
	`id` text NOT NULL,
	`member_id` text NOT NULL,
	`client_id` text NOT NULL,
	`client_name` text NOT NULL,
	`home_issue_id` text NOT NULL,
	`repos_json` text,
	`agent_profile_id` text,
	`created_at` text NOT NULL,
	`last_used_at` text,
	`revoked_at` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `assistant_connections_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_assistant_connections_live` ON `assistant_connections` (`workspace_id`,`member_id`,`client_id`) WHERE "assistant_connections"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_assistant_connections_member` ON `assistant_connections` (`workspace_id`,`member_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_assistant_connections_home` ON `assistant_connections` (`workspace_id`,`home_issue_id`) WHERE "assistant_connections"."revoked_at" IS NULL;