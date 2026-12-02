CREATE TABLE `git_ref_tips` (
	`machine_id` text NOT NULL,
	`repo_path` text NOT NULL,
	`ref` text NOT NULL,
	`tip` text NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `git_ref_tips_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `repo_path`, `ref`)
);
--> statement-breakpoint
CREATE TABLE `git_watch_lists` (
	`machine_id` text NOT NULL,
	`revision` integer NOT NULL,
	`refs` text NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `git_watch_lists_pk` PRIMARY KEY(`workspace_id`, `machine_id`)
);
