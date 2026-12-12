CREATE TABLE `counted_limits` (
	`scope` text NOT NULL,
	`key` text NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL,
	`locked_until` integer NOT NULL,
	`due` integer,
	CONSTRAINT `counted_limits_pk` PRIMARY KEY(`scope`, `key`)
);
--> statement-breakpoint
CREATE TABLE `rate_limit` (
	`id` text PRIMARY KEY,
	`key` text NOT NULL UNIQUE,
	`count` integer NOT NULL,
	`last_request` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `counted_limits_due_idx` ON `counted_limits` (`due`);--> statement-breakpoint
CREATE INDEX `counted_limits_scope_due_idx` ON `counted_limits` (`scope`,`due`);
--> statement-breakpoint
CREATE TRIGGER counted_limits_expiry_insert AFTER INSERT ON counted_limits
      WHEN NEW.due IS NOT NULL BEGIN INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, revision, attempt, created_at, updated_at)
    VALUES ('', 'limits.expire', NEW.scope, 'worker', NEW.due, 1, 0, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
      due_at = CASE WHEN jobs.holder IS NOT NULL THEN jobs.due_at
        WHEN jobs.due_at IS NULL THEN excluded.due_at
        ELSE MIN(jobs.due_at, excluded.due_at) END,
      pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at
        WHEN jobs.pending_due_at IS NULL THEN excluded.due_at
        ELSE MIN(jobs.pending_due_at, excluded.due_at) END,
      revision = jobs.revision + 1,
      attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
      last_error = CASE WHEN jobs.parked_at IS NOT NULL THEN NULL ELSE jobs.last_error END,
      parked_at = NULL,
      updated_at = excluded.updated_at; END;
--> statement-breakpoint
CREATE TRIGGER counted_limits_expiry_update AFTER UPDATE OF due ON counted_limits
      WHEN NEW.due IS NOT NULL AND NEW.due IS NOT OLD.due BEGIN INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, revision, attempt, created_at, updated_at)
    VALUES ('', 'limits.expire', NEW.scope, 'worker', NEW.due, 1, 0, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
      due_at = CASE WHEN jobs.holder IS NOT NULL THEN jobs.due_at
        WHEN jobs.due_at IS NULL THEN excluded.due_at
        ELSE MIN(jobs.due_at, excluded.due_at) END,
      pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at
        WHEN jobs.pending_due_at IS NULL THEN excluded.due_at
        ELSE MIN(jobs.pending_due_at, excluded.due_at) END,
      revision = jobs.revision + 1,
      attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
      last_error = CASE WHEN jobs.parked_at IS NOT NULL THEN NULL ELSE jobs.last_error END,
      parked_at = NULL,
      updated_at = excluded.updated_at; END;
