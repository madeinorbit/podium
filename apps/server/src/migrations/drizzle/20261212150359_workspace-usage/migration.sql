CREATE TABLE `workspace_usage` (
	`workspace_id` text NOT NULL,
	`stored_blob_bytes` integer NOT NULL,
	`stored_row_bytes` integer NOT NULL,
	`accepted_upload_bytes` integer DEFAULT 0 NOT NULL,
	`measured_at` text NOT NULL,
	CONSTRAINT `workspace_usage_pk` PRIMARY KEY(`workspace_id`),
	CONSTRAINT "workspace_usage_nonnegative" CHECK(stored_blob_bytes >= 0 AND stored_row_bytes >= 0 AND accepted_upload_bytes >= 0)
);
