-- POD-9039: admit the suspension kind 'importing' (a workspace being imported from a package).
-- SQLite cannot change a CHECK in place, so the table is rebuilt with its rows. The settings
-- audit trigger names this table: it is dropped first (a rename re-checks every trigger of the
-- schema) and created again unchanged after the rebuild. Every existing row satisfies the wider
-- CHECK, and the build before this one never writes 'importing', so it runs on the rebuilt table
-- unchanged. The audit counts a rebuild as a contract step, hence the mark and the floor raise
-- to this build's level (1), as 20261214114210_cloud-machines did.
-- podium:contract
DROP TRIGGER settings_audit_events_retained_delete;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_workspace_suspensions` (
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`level` text NOT NULL,
	`reason` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` integer NOT NULL,
	CONSTRAINT `workspace_suspensions_pk` PRIMARY KEY(`workspace_id`, `kind`),
	CONSTRAINT "workspace_suspensions_kind" CHECK(kind IN ('billing', 'abuse', 'deletion', 'importing')),
	CONSTRAINT "workspace_suspensions_level" CHECK(level IN ('read_only', 'suspended', 'deleting'))
);
--> statement-breakpoint
INSERT INTO `__new_workspace_suspensions`(`workspace_id`, `kind`, `level`, `reason`, `set_by`, `set_at`) SELECT `workspace_id`, `kind`, `level`, `reason`, `set_by`, `set_at` FROM `workspace_suspensions`;--> statement-breakpoint
DROP TABLE `workspace_suspensions`;--> statement-breakpoint
ALTER TABLE `__new_workspace_suspensions` RENAME TO `workspace_suspensions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_workspace_suspensions_figures` ON `workspace_suspensions` (`kind`,`level`);--> statement-breakpoint
CREATE TRIGGER settings_audit_events_retained_delete
BEFORE DELETE ON settings_audit_events
WHEN OLD.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-400 days')
  AND NOT EXISTS (
    SELECT 1 FROM workspace_state AS state
    JOIN workspace_suspensions AS suspension USING (workspace_id)
    WHERE state.workspace_id = OLD.workspace_id AND state.purge_started_at IS NOT NULL
      AND suspension.kind = 'deletion' AND suspension.level = 'deleting'
  )
BEGIN
  SELECT RAISE(ABORT, 'settings audit events are retained');
END;
--> statement-breakpoint
INSERT INTO schema_floor (id, floor) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET floor = excluded.floor WHERE schema_floor.floor < excluded.floor;
