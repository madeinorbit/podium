CREATE TABLE `machine_pairing_codes` (
	`workspace_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`grant_json` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT `machine_pairing_codes_pk` PRIMARY KEY(`workspace_id`, `code_hash`)
);
--> statement-breakpoint
CREATE INDEX `idx_machine_pairing_codes_expiry` ON `machine_pairing_codes` (`workspace_id`,`expires_at`);