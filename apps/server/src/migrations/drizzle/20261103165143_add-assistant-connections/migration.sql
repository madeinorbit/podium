CREATE TABLE `assistant_connections` (
	`id` text PRIMARY KEY,
	`member_id` text NOT NULL,
	`client_id` text NOT NULL,
	`client_name` text NOT NULL,
	`home_issue_id` text NOT NULL,
	`repos_json` text,
	`agent_profile_id` text,
	`created_at` text NOT NULL,
	`last_used_at` text,
	`revoked_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_connections_active_member_client` ON `assistant_connections` (`member_id`,`client_id`) WHERE "assistant_connections"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_assistant_connections_member` ON `assistant_connections` (`member_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_assistant_connections_home_issue` ON `assistant_connections` (`home_issue_id`);