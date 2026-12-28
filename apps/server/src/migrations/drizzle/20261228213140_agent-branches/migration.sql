CREATE TABLE `agent_branches` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`branch` text NOT NULL,
	`repo_path` text,
	`worktree_path` text,
	`base_commit` text,
	`asks` integer DEFAULT 0 NOT NULL,
	`export_command` text,
	`ask_again` integer DEFAULT false NOT NULL,
	`saved_tip` text,
	`saved_commits` integer,
	`saved_basis` text,
	`uncommitted` integer,
	`import_command` text,
	`brought_tip` text,
	`brought_branch` text,
	`brought_machine_id` text,
	`problem` text,
	`told_key` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `agent_branches_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
ALTER TABLE `issues` ADD `subtask_sandbox` text;--> statement-breakpoint
CREATE INDEX `idx_agent_branches_issue` ON `agent_branches` (`workspace_id`,`issue_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `idx_agent_branches_machine` ON `agent_branches` (`workspace_id`,`machine_id`,`session_id`);