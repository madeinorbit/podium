ALTER TABLE `conversations` ADD `report_epoch` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `machines` ADD `conversation_scan_diagnostics` text;--> statement-breakpoint
CREATE INDEX `idx_conversations_machine_epoch` ON `conversations` (`workspace_id`,`machine_id`,`report_epoch`);