/**
 * Counter deadline -> ordinary background job (POD-7831). The trigger is part of the count's
 * statement and transaction on both engines. It uses the queue's normal pending-due rule,
 * so a count committed during cleanup is never lost. Cleanup is install-wide and bounded.
 * One job per scope keeps its locks in the same order as the counter rows of a sign-in.
 * A due scan wakes the worker; no request needs a timer or a second scheduling statement.
 */
export const COUNTED_LIMIT_EXPIRY_KIND = 'limits.expire'

export function countedLimitExpirySql(dialect: 'sqlite' | 'pg'): string[] {
  const now =
    dialect === 'pg'
      ? '(floor(extract(epoch from statement_timestamp()) * 1000))::bigint'
      : "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
  const least = dialect === 'pg' ? 'LEAST' : 'MIN'
  const schedule = `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, revision, attempt, created_at, updated_at)
    VALUES ('', '${COUNTED_LIMIT_EXPIRY_KIND}', NEW.scope, 'worker', NEW.due, 1, 0, ${now}, ${now})
    ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
      due_at = CASE WHEN jobs.holder IS NOT NULL THEN jobs.due_at
        WHEN jobs.due_at IS NULL THEN excluded.due_at
        ELSE ${least}(jobs.due_at, excluded.due_at) END,
      pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at
        WHEN jobs.pending_due_at IS NULL THEN excluded.due_at
        ELSE ${least}(jobs.pending_due_at, excluded.due_at) END,
      revision = jobs.revision + 1,
      attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
      last_error = CASE WHEN jobs.parked_at IS NOT NULL THEN NULL ELSE jobs.last_error END,
      parked_at = NULL,
      updated_at = excluded.updated_at;`
  if (dialect === 'sqlite')
    return [
      `CREATE TRIGGER counted_limits_expiry_insert AFTER INSERT ON counted_limits
      WHEN NEW.due IS NOT NULL BEGIN ${schedule} END;`,
      `CREATE TRIGGER counted_limits_expiry_update AFTER UPDATE OF due ON counted_limits
      WHEN NEW.due IS NOT NULL AND NEW.due IS NOT OLD.due BEGIN ${schedule} END;`,
    ]
  return [
    `CREATE FUNCTION schedule_counted_limit_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.due IS NULL THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.due IS NOT DISTINCT FROM OLD.due THEN RETURN NEW; END IF;
        END IF;
        ${schedule}
        RETURN NEW;
      END;
    $$;`,
    `CREATE TRIGGER counted_limits_expiry AFTER INSERT OR UPDATE OF due ON counted_limits
      FOR EACH ROW EXECUTE FUNCTION schedule_counted_limit_expiry();`,
  ]
}
