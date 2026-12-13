PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_settings_audit_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`command` text NOT NULL,
	`outcome` text NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text,
	`on_behalf_of` text,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`redacted_paths` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `settings_audit_events_workspace_id_id_unique` UNIQUE(`workspace_id`,`id`),
	CONSTRAINT "settings_audit_events_outcome" CHECK(outcome IN ('applied', 'refused')),
	CONSTRAINT "settings_audit_events_actor_kind" CHECK(actor_kind IN ('user', 'agent', 'machine', 'system', 'platform')),
	CONSTRAINT "settings_audit_events_system_has_no_human" CHECK(actor_kind <> 'system' OR on_behalf_of IS NULL)
);
--> statement-breakpoint
INSERT INTO `__new_settings_audit_events`(`id`, `command`, `outcome`, `actor_kind`, `actor_id`, `on_behalf_of`, `detail_json`, `redacted_paths`, `created_at`, `workspace_id`) SELECT `id`, `command`, `outcome`, `actor_kind`, `actor_id`, `on_behalf_of`, `detail_json`, `redacted_paths`, `created_at`, `workspace_id` FROM `settings_audit_events`;--> statement-breakpoint
DROP TABLE `settings_audit_events`;--> statement-breakpoint
ALTER TABLE `__new_settings_audit_events` RENAME TO `settings_audit_events`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `settings_audit_events_command` ON `settings_audit_events` (`workspace_id`,`command`,`id`);--> statement-breakpoint
CREATE INDEX `settings_audit_events_person` ON `settings_audit_events` (`workspace_id`,`on_behalf_of`,`id`);--> statement-breakpoint
CREATE INDEX `settings_audit_events_result` ON `settings_audit_events` (`workspace_id`,`outcome`,`id`);--> statement-breakpoint
CREATE INDEX `settings_audit_events_created` ON `settings_audit_events` (`workspace_id`,`created_at`,`id`);