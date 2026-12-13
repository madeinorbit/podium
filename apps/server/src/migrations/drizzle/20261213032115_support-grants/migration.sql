ALTER TABLE `identity_membership` ADD `support_expires_at` integer;--> statement-breakpoint
ALTER TABLE `identity_membership` ADD `support_granted_by` text;--> statement-breakpoint
ALTER TABLE `identity_membership` ADD `support_reason` text;--> statement-breakpoint
ALTER TABLE `identity_membership` ADD `support_ended_at` integer;