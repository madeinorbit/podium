CREATE INDEX `idx_jobs_lifecycle_due` ON `jobs` (`kind`,`due_at`) WHERE parked_at IS NULL AND due_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_workspace_state_blobs_due` ON `workspace_state` (`deleted_at`) WHERE deleted_at IS NOT NULL AND blobs_removed_at IS NULL;--> statement-breakpoint
CREATE INDEX `idx_workspace_suspensions_figures` ON `workspace_suspensions` (`kind`,`level`);