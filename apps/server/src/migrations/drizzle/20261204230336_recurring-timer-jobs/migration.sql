CREATE INDEX `identity_invitation_workspace_expires_idx` ON `identity_invitation` (`workspace_id`,`expires_at`);
--> statement-breakpoint
-- reactions: none, because only internal background job rows are seeded.
-- Existing timer reasons. Portable SQL also appended to the unfrozen Postgres baseline.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'credentials.expiry', id, 'worker', 0, 0, 0 FROM credentials
WHERE expires_at IS NOT NULL AND status <> 'revoked'
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.pending-upload-expiry', '', 'worker', MIN(created_at) + 86400000, 0, 0
FROM pending_uploads WHERE true GROUP BY workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.artifact-upload-expiry', '', 'worker', MIN(created_at) + 86400000, 0, 0
FROM artifact_uploads WHERE true GROUP BY workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'files.orphan-audit', '', 'worker', 0, 0, 0 FROM (
  SELECT workspace_id FROM pending_uploads UNION SELECT workspace_id FROM artifact_uploads
  UNION SELECT workspace_id FROM issue_panel_artifacts
  UNION SELECT workspace_id FROM conversation_segments WHERE mirrored_bytes > 0
  UNION SELECT workspace_id FROM conversation_segment_incarnations WHERE mirrored_bytes > 0
) AS stored_files WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT invitation.workspace_id, 'identity.invitation-expiry', '', 'worker', 0, 0, 0
FROM identity_invitation AS invitation JOIN sync_feed AS feed ON feed.workspace_id = invitation.workspace_id
WHERE true GROUP BY invitation.workspace_id
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT '', 'identity.code-expiry', '', 'worker', 0, 0, 0 WHERE EXISTS (SELECT 1 FROM identity_one_time_code)
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
