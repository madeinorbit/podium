ALTER TABLE `cloud_machines` ADD `requested_provider` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `start_order` integer;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `capacity_wait` text;--> statement-breakpoint
CREATE INDEX `idx_cloud_machines_start` ON `cloud_machines` (`workspace_id`,`start_order`);