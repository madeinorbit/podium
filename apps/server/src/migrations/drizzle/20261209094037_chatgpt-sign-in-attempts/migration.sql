CREATE TABLE `chatgpt_sign_in_attempts` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`label` text,
	`state_hash` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`returning_json` text,
	`sealed_ciphertext` blob,
	`sealed_nonce` blob,
	`sealed_key_id` text,
	`phase` text NOT NULL,
	`claimed_at` integer,
	`outcome_json` text,
	`listener_machine_id` text,
	`listener_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`delete_at` integer NOT NULL,
	CONSTRAINT `chatgpt_sign_in_attempts_pk` PRIMARY KEY(`workspace_id`, `id`),
	CONSTRAINT "chatgpt_sign_in_attempts_phase" CHECK(phase IN ('waiting', 'completing', 'done'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chatgpt_sign_in_attempts_state_hash` ON `chatgpt_sign_in_attempts` (`workspace_id`,`state_hash`);--> statement-breakpoint
CREATE INDEX `idx_chatgpt_sign_in_attempts_delete` ON `chatgpt_sign_in_attempts` (`workspace_id`,`delete_at`);