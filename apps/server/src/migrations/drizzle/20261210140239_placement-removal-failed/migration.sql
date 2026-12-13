ALTER TABLE `credential_placements` ADD `removal_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `credential_placements` ADD `removal_reason` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_credential_placements` (
	`credential_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`kind` text NOT NULL,
	`home_id` text,
	`state` text DEFAULT 'present' NOT NULL,
	`created_at` text NOT NULL,
	`removed_at` text,
	`removal_seq` integer DEFAULT 0 NOT NULL,
	`removal_reason` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `credential_placements_pk` PRIMARY KEY(`workspace_id`, `credential_id`, `machine_id`, `kind`),
	CONSTRAINT `fk_credential_placements_credential_id_credentials_id_fk` FOREIGN KEY (`workspace_id`,`credential_id`) REFERENCES `credentials`(`workspace_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "credential_placements_kind" CHECK(kind IN ('home', 'propagated-file')),
	CONSTRAINT "credential_placements_state" CHECK(state IN ('present', 'removal-pending', 'removal-failed', 'removed'))
);
--> statement-breakpoint
INSERT INTO `__new_credential_placements`(`credential_id`, `machine_id`, `kind`, `home_id`, `state`, `created_at`, `removed_at`, `workspace_id`) SELECT `credential_id`, `machine_id`, `kind`, `home_id`, `state`, `created_at`, `removed_at`, `workspace_id` FROM `credential_placements`;--> statement-breakpoint
DROP TABLE `credential_placements`;--> statement-breakpoint
ALTER TABLE `__new_credential_placements` RENAME TO `credential_placements`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_credential_placements_pending` ON `credential_placements` (`workspace_id`,`machine_id`,`credential_id`,`kind`) WHERE "credential_placements"."state" = 'removal-pending';--> statement-breakpoint
-- POD-8075: a removal is a machine command now, created with its `removal-pending` row. A row
-- left pending by the retry-on-connect of earlier releases has no command: it shows as failed,
-- so its owner tries again (a new command) or dismisses it.
UPDATE `credential_placements` SET `state` = 'removal-failed', `removal_reason` = 'not-asked' WHERE `state` = 'removal-pending';
