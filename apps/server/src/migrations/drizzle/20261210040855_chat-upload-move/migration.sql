ALTER TABLE `pending_uploads` ADD `move` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_pending_uploads` (
	`id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`filename` text NOT NULL,
	`entry` text NOT NULL,
	`media_type` text NOT NULL,
	`size` integer NOT NULL,
	`created_at` integer NOT NULL,
	`claimed_issue_id` text,
	`claimed_artifact_id` text,
	`move` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `pending_uploads_pk` PRIMARY KEY(`workspace_id`, `id`),
	CONSTRAINT "pending_uploads_move" CHECK(move IS NULL OR move IN ('claiming', 'releasing')),
	CONSTRAINT "pending_uploads_claim_pair" CHECK((claimed_issue_id IS NULL) = (claimed_artifact_id IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_pending_uploads`(`id`, `owner_user_id`, `filename`, `entry`, `media_type`, `size`, `created_at`, `claimed_issue_id`, `claimed_artifact_id`, `workspace_id`) SELECT `id`, `owner_user_id`, `filename`, `entry`, `media_type`, `size`, `created_at`, `claimed_issue_id`, `claimed_artifact_id`, `workspace_id` FROM `pending_uploads`;--> statement-breakpoint
DROP TABLE `pending_uploads`;--> statement-breakpoint
ALTER TABLE `__new_pending_uploads` RENAME TO `pending_uploads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_pending_uploads_created` ON `pending_uploads` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_pending_uploads_claimed` ON `pending_uploads` (`workspace_id`,`claimed_issue_id`);--> statement-breakpoint
CREATE INDEX `idx_pending_uploads_file` ON `pending_uploads` (`workspace_id`,`claimed_issue_id`,`claimed_artifact_id`);