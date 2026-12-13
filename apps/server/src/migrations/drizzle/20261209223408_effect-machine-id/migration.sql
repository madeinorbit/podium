ALTER TABLE `effects` ADD `machine_id` text;--> statement-breakpoint
CREATE INDEX `idx_effects_machine` ON `effects` (`workspace_id`,`machine_id`,`created_at`) WHERE machine_id IS NOT NULL;