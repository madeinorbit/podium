ALTER TABLE `cloud_machines` ADD `made_for_issue_id` text;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `purpose` text DEFAULT 'machine' NOT NULL;--> statement-breakpoint
ALTER TABLE `cloud_machines` ADD `provider` text;--> statement-breakpoint
ALTER TABLE `issues` ADD `cloud_place_json` text;