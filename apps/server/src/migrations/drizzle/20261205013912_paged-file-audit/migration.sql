ALTER TABLE `issue_panel_artifacts` ADD `artifact_id` text;--> statement-breakpoint
CREATE INDEX `idx_conversation_incarnations_active` ON `conversation_segment_incarnations` (`workspace_id`,`machine_id`,`native_id`,`sequence`) WHERE "conversation_segment_incarnations"."retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_issue_panel_artifacts_file` ON `issue_panel_artifacts` (`workspace_id`,`issue_id`,`artifact_id`);--> statement-breakpoint
CREATE INDEX `idx_pending_uploads_file` ON `pending_uploads` (`workspace_id`,`claimed_issue_id`,`claimed_artifact_id`);--> statement-breakpoint
-- Project historical file references without decoding entire panels in the audit.
UPDATE issue_panel_artifacts SET artifact_id = CASE WHEN json_valid(value)
  THEN CASE WHEN json_type(value, '$.artifactId') = 'text' THEN json_extract(value, '$.artifactId') END END;
--> statement-breakpoint
-- Every SQLite value writer maintains the direct reference. Postgres's panel
-- write folds the same column into its captured INSERT/UPDATE.
CREATE TRIGGER issue_panel_artifacts_file_insert AFTER INSERT ON issue_panel_artifacts
WHEN NEW.artifact_id IS NOT (CASE WHEN json_valid(NEW.value) THEN CASE WHEN json_type(NEW.value, '$.artifactId') = 'text' THEN json_extract(NEW.value, '$.artifactId') END END)
BEGIN
  UPDATE issue_panel_artifacts SET artifact_id = CASE WHEN json_valid(NEW.value)
    THEN CASE WHEN json_type(NEW.value, '$.artifactId') = 'text' THEN json_extract(NEW.value, '$.artifactId') END END
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER issue_panel_artifacts_file_update AFTER UPDATE OF value ON issue_panel_artifacts
WHEN NEW.artifact_id IS NOT (CASE WHEN json_valid(NEW.value) THEN CASE WHEN json_type(NEW.value, '$.artifactId') = 'text' THEN json_extract(NEW.value, '$.artifactId') END END)
BEGIN
  UPDATE issue_panel_artifacts SET artifact_id = CASE WHEN json_valid(NEW.value)
    THEN CASE WHEN json_type(NEW.value, '$.artifactId') = 'text' THEN json_extract(NEW.value, '$.artifactId') END END
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id;
END;
--> statement-breakpoint
UPDATE sync_kind SET generation = generation + 1 WHERE kind = 'issuePanelArtifact';
--> statement-breakpoint
-- Stored-file discovery. Run ONCE for every existing workspace, including those
-- with no surviving file-reference rows. The job lists each storage root in
-- bounded pages and retires when empty; later writes create their own daily row.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.orphan-audit', '', 'worker', 0, 0, 0
FROM sync_feed WHERE true ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
