/**
 * THE SCHEMA WINDOW: WHICH TWO BUILDS MAY SHARE ONE DATABASE (POD-8484, hardening plan POD-8431).
 *
 * During a rolling deploy the old build (N) and the new one (N+1) run side by side on one
 * database for minutes, in every role, and a rollback starts N again on the database N+1
 * migrated. So two consecutive builds must be able to serve one database. Expand-only
 * migrations (`scripts/audit-expand-only-migrations.ts`) make that the normal case: N ignores
 * the tables and columns it does not know. What N cannot survive is a CONTRACT step (a drop, a
 * rename, a rewrite of rows N still reads or writes), and the database says so itself:
 *
 * - every build has a {@link SCHEMA_LEVEL}, an integer raised by the release whose code no
 *   longer needs what a later contract step removes or rewrites;
 * - the database has a SCHEMA FLOOR, the one row of `schema_floor` (an install table; no row
 *   reads as 0);
 * - a contract migration raises the floor to the level of the build it ships in, in its own
 *   SQL: a line {@link CONTRACT_MARK} and the statement {@link schemaFloorRaise} writes. The
 *   expand-only gate checks both.
 *
 * A booting build refuses a database whose floor is above its level, and a database that lacks
 * a migration it defines; it serves a database that carries migrations it does not know, and
 * logs them. Since a contract step ships at the level its build carries, and that level was
 * raised by an earlier release, the build just before the contract step can still start, and
 * the one before that refuses: exactly two builds share a database.
 *
 * A DATA MIGRATION (DML) that rewrites rows old code still writes is one of two things: a
 * contract step (option a: it raises the floor, so it ships a release after the code that
 * writes the new shape), or a backfill run as a job after the deploy (option b: the migration
 * only schedules the job, and says so with {@link BACKFILL_JOB_MARK}). The gate refuses DML on
 * an existing table without one of them. docs/agents/server-data.md, "The schema window", is the
 * rule for authors.
 *
 * The CLASS of each migration (expand, contract, backfill-job) is read from these marks and,
 * on Postgres, recorded in the ledger next to its name (`./pg/index.ts`), so a build that does
 * not define a migration can still say what it was.
 */

/**
 * This build's schema level. Raise it by one in the release whose code stops reading or writing
 * something a later contract migration will remove or rewrite; that later migration raises the
 * floor to the level its own build carries (see the header).
 */
export const SCHEMA_LEVEL = 1

/** The table that holds the database's floor: one row, `id` 1. */
export const SCHEMA_FLOOR_TABLE = 'schema_floor'

/** The line that marks a migration as a contract step. */
export const CONTRACT_MARK = '-- podium:contract'

/** The line that marks a migration that schedules a backfill job (option b). */
export const BACKFILL_JOB_MARK = '-- podium:backfill-job'

/** What a migration is, for the window: see the header. */
export type MigrationClass = 'expand' | 'contract' | 'backfill-job'

/** Whether `sql` holds `mark` as a line of its own (never inside a string or a statement). */
function hasMark(sql: string, mark: string): boolean {
  return sql.split('\n').some((line) => line.trim() === mark)
}

/** The class a migration's SQL declares; unmarked is `expand`. */
export function migrationClass(sql: string): MigrationClass {
  if (hasMark(sql, CONTRACT_MARK)) return 'contract'
  if (hasMark(sql, BACKFILL_JOB_MARK)) return 'backfill-job'
  return 'expand'
}

/**
 * THE STATEMENT A CONTRACT MIGRATION RAISES THE FLOOR WITH, the same text on both engines: it
 * creates the row when there is none and never lowers the floor. Write it after the
 * {@link CONTRACT_MARK} line, with the level of the build the migration ships in.
 */
export function schemaFloorRaise(level: number): string {
  if (!Number.isSafeInteger(level) || level < 1) {
    throw new Error(`a schema level is a positive integer, not ${level}`)
  }
  return (
    `INSERT INTO ${SCHEMA_FLOOR_TABLE} (id, floor) VALUES (1, ${level}) ` +
    `ON CONFLICT (id) DO UPDATE SET floor = excluded.floor WHERE ${SCHEMA_FLOOR_TABLE}.floor < excluded.floor;`
  )
}

/** The floor's one read; no row is floor 0. */
export const READ_SCHEMA_FLOOR = `SELECT floor FROM ${SCHEMA_FLOOR_TABLE} WHERE id = 1`

/** The refusal for a database whose floor is above this build's level. */
export function floorAboveBuildMessage(floor: number, level: number): string {
  return (
    `the database's schema floor is ${floor}, above this build's schema level ${level}: ` +
    `a contract migration removed or rewrote something this build still uses. ` +
    `Start a newer Podium server (a rollback reaches one release back, not further).`
  )
}
