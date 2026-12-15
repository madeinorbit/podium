-- SQLite has no app roles; the engine holds immutable facts and admits only
-- expired settings events or events of a workspace whose purge has started.
CREATE TRIGGER settings_audit_events_immutable_update
BEFORE UPDATE ON settings_audit_events BEGIN
  SELECT RAISE(ABORT, 'settings audit events are immutable');
END;
--> statement-breakpoint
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
CREATE TRIGGER workspace_lifecycle_events_immutable_update
BEFORE UPDATE ON workspace_lifecycle_events BEGIN
  SELECT RAISE(ABORT, 'workspace lifecycle events are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER workspace_lifecycle_events_immutable_delete
BEFORE DELETE ON workspace_lifecycle_events BEGIN
  SELECT RAISE(ABORT, 'workspace lifecycle events are immutable');
END;
