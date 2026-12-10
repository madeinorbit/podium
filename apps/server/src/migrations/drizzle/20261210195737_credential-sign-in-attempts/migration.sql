CREATE TABLE `credential_sign_in_attempts` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`credential_id` text NOT NULL,
	`renews` integer NOT NULL,
	`user_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`credential_type` text NOT NULL,
	`harness` text NOT NULL,
	`label` text,
	`home_id` text,
	`home_created` integer,
	`session_id` text,
	`exit_code` integer,
	`state` text NOT NULL,
	`reason` text,
	`outcome_json` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT `credential_sign_in_attempts_pk` PRIMARY KEY(`workspace_id`, `id`),
	CONSTRAINT "credential_sign_in_attempts_state" CHECK(state IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report', 'succeeded', 'failed', 'expired', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE `native_login_attempts` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`harness` text NOT NULL,
	`machine_id` text NOT NULL,
	`session_id` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT `native_login_attempts_pk` PRIMARY KEY(`workspace_id`, `user_id`, `harness`),
	CONSTRAINT "native_login_attempts_state" CHECK(state IN ('running', 'refreshing', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `credential_sign_in_attempts_open` ON `credential_sign_in_attempts` (`workspace_id`,`credential_id`) WHERE "state" IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report');--> statement-breakpoint
CREATE INDEX `idx_credential_sign_in_attempts_session` ON `credential_sign_in_attempts` (`workspace_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `idx_credential_sign_in_attempts_home` ON `credential_sign_in_attempts` (`workspace_id`,`machine_id`,`home_id`);--> statement-breakpoint
CREATE INDEX `idx_native_login_attempts_session` ON `native_login_attempts` (`workspace_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `idx_native_login_attempts_machine` ON `native_login_attempts` (`workspace_id`,`machine_id`);