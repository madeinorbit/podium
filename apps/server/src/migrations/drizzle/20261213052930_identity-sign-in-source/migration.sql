ALTER TABLE `identity_session` ADD `authenticated_at` integer;--> statement-breakpoint
ALTER TABLE `identity_session` ADD `source_sign_in_id` text REFERENCES identity_session(id) ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX `identity_session_source_idx` ON `identity_session` (`source_sign_in_id`);