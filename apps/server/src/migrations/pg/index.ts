/**
 * THE POSTGRES MIGRATION RUNNER [POD-6981, POD-6958 design 2.7].
 *
 * The Postgres chain (`./drizzle/`, bundled into `./manifest.generated.ts`) starts from
 * one baseline that already holds the whole schema, `workspace_id` included; the SQLite
 * chain's migrations are never replayed here. `./chain.ts` says how the baseline is
 * generated and when it freezes.
 *
 * DEPLOY STEP, NOT BOOT STEP. On hosted Postgres, migrating is a deploy step run before
 * new server processes start: `podium server migrate --database <url>`
 * ({@link pgMigrateCommand}), on the direct port with the migrator role. A server
 * booting on Postgres only reads the ledger ({@link checkPgLedger}). Tests and local
 * development may migrate at boot instead ({@link preparePgStoreSchema} with
 * `migrateAtBoot`). Self-hosted SQLite keeps migrating at boot, with its backup.
 *
 * THE SCHEMA WINDOW (POD-8484, `../schema-window.ts`). Old and new processes share the
 * database during a rolling deploy, and a rollback starts the previous build on a database
 * the next one migrated. So the boot check refuses a database that lacks a migration this
 * build defines, and one whose schema floor is above this build's `SCHEMA_LEVEL` (a contract
 * migration removed something this build uses); it SERVES a database that carries migrations
 * this build does not define, and logs them with the class the ledger recorded. The migrator
 * applies the same rule, so the previous build's deploy step passes on a rollback.
 *
 * LIVE TRAFFIC. The migration's DDL waits at most `lock_timeout` (5 s by default) for a lock
 * held by live traffic, and no statement runs longer than `statement_timeout`: a migration
 * queued behind a long reader would otherwise hold its ACCESS EXCLUSIVE request at the head
 * of the queue and stop every live write behind it. A lock timeout rolls the whole
 * transaction back and exits {@link MIGRATE_EXIT_LOCK_TIMEOUT}, which the deploy retries.
 *
 * THE LEDGER is drizzle's own Postgres ledger, `drizzle.__drizzle_migrations`, in the
 * shape drizzle-orm's migrator creates (so drizzle's tools can read it), plus one column of
 * Podium's, `class`: each migration's class (`expand`, `contract`, `backfill-job`), so the
 * deploy and a build that does not define a migration read what it was from the database.
 * Entries are matched by NAME, as on SQLite.
 *
 * ONE TRANSACTION, ONE MIGRATOR. Every pending migration applies in one transaction,
 * which first runs `LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE`. A second
 * migrator waits on that lock (the lock timeout starts after it), then reads the ledger the
 * first one committed and finds nothing to do. It is plain SQL: no advisory-lock function,
 * and it holds through a transaction pooler. EXCLUSIVE mode still admits plain reads, so a
 * booting server's ledger check never waits behind a migration; it sees the ledger as it
 * was and, if a migration is under way, refuses as behind.
 *
 * THE OUT-OF-ORDER GUARD is the SQLite runner's (`../ledger-guards.ts`): a pending migration
 * that sorts before the newest applied name is the late-lineage signature of POD-1621. On
 * Postgres the hazard behind it is mostly absent, because `ALTER TABLE` does not rebuild
 * a table, so the runner warns and applies it, unless the migration is marked as a
 * rewrite (its SQL has a line `-- podium:rewrite`, for one that recreates a table or
 * copies its rows): then it refuses, because the rewrite was written without what the
 * other lineage added. The SQLite runner's downgrade guard (refuse any applied migration the
 * build does not define) is the schema floor here.
 */

import { createHash } from 'node:crypto'
import { createLogger } from '@podium/logger'
import postgres from 'postgres'
import type { DrizzleMigration } from '../index'
import {
  folderMillis,
  knownMigrationNames,
  outOfOrderPending,
  unknownAppliedMigrations,
} from '../ledger-guards'
import {
  floorAboveBuildMessage,
  type MigrationClass,
  migrationClass,
  READ_SCHEMA_FLOOR,
  SCHEMA_FLOOR_TABLE,
  SCHEMA_LEVEL,
} from '../schema-window'
import { PG_MIGRATIONS } from './manifest.generated'

const log = createLogger('server:migrations:pg')

/** drizzle's Postgres ledger. */
export const PG_LEDGER_SCHEMA = 'drizzle'
export const PG_LEDGER_TABLE = '__drizzle_migrations'
const LEDGER = `"${PG_LEDGER_SCHEMA}"."${PG_LEDGER_TABLE}"`

/** drizzle-kit's separator between the statements of one migration. */
const STATEMENT_BREAKPOINT = '--> statement-breakpoint'

/** The line that marks a migration as a rewrite; see the header. */
export const REWRITE_MARK = '-- podium:rewrite'

/** How long a migration's statement waits for a lock live traffic holds, by default. */
export const DEFAULT_MIGRATE_LOCK_TIMEOUT_MS = 5_000
/** How long one statement of a migration may run, by default. */
export const DEFAULT_MIGRATE_STATEMENT_TIMEOUT_MS = 120_000

/** `podium server migrate`'s exit code for a lock timeout: nothing applied, try again. */
export const MIGRATE_EXIT_LOCK_TIMEOUT = 75

/** Postgres's `lock_not_available`, what a `lock_timeout` raises. */
const LOCK_NOT_AVAILABLE = '55P03'

/** The part of a postgres.js client the runner uses. */
type PgSql = postgres.Sql

/** This build's schema level, for a deploy that reads it from the image (`podium-hosted version`). */
export { PG_MIGRATIONS, SCHEMA_LEVEL }

/** True when `migration` is marked as a rewrite. */
export function isRewrite(migration: DrizzleMigration): boolean {
  return migration.sql.split('\n').some((line) => line.trim() === REWRITE_MARK)
}

/** Why a runner refused a database. */
export type PgMigrationRefusalReason =
  /** The database's schema floor is above this build's schema level. */
  | 'floor-above-build'
  /** The database lacks migrations this build has (boot check only). */
  | 'behind-build'
  /** A pending migration marked as a rewrite sorts before an applied one. */
  | 'out-of-order-rewrite'
  /**
   * A pending contract migration would raise the schema floor above the level of the build
   * that serves the database now (`--previous-level`): that build could not start again.
   */
  | 'breaks-window'

/** A refusal to migrate or to serve a database; nothing was changed. */
export class PgMigrationRefusal extends Error {
  constructor(
    readonly reason: PgMigrationRefusalReason,
    readonly migrations: readonly string[],
    message: string,
  ) {
    super(message)
    this.name = 'PgMigrationRefusal'
  }
}

/** A migration waited longer than its lock timeout; the transaction rolled back whole. */
export class PgMigrationLockTimeout extends Error {
  constructor(readonly lockTimeoutMs: number) {
    super(
      `a migration waited more than ${lockTimeoutMs} ms for a lock held by live traffic; ` +
        'nothing was applied. Run the migration again.',
    )
    this.name = 'PgMigrationLockTimeout'
  }
}

/** What applying `migrations` to a database with `applied` in its ledger would do. */
export interface PgMigrationPlan {
  /** Applied names this build does not define (a newer build's migrations). */
  readonly unknown: readonly string[]
  /** Migrations to apply, in name order. */
  readonly pending: readonly DrizzleMigration[]
  /** Pending names that sort before the newest applied one. */
  readonly outOfOrder: readonly string[]
  /** The out-of-order ones marked as rewrites, which refuse. */
  readonly outOfOrderRewrites: readonly string[]
}

/** The plan, from ledger names alone: the guards' pure half. */
export function planPgMigrations(
  applied: readonly string[],
  migrations: readonly DrizzleMigration[],
): PgMigrationPlan {
  const known = knownMigrationNames(migrations.map((m) => m.name))
  const done = new Set(applied)
  const pending = [...migrations]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((m) => !done.has(m.name))
  const outOfOrder = outOfOrderPending(
    applied,
    pending.map((m) => m.name),
  )
  const late = new Set(outOfOrder)
  return {
    unknown: unknownAppliedMigrations(applied, known),
    pending,
    outOfOrder,
    outOfOrderRewrites: pending.filter((m) => late.has(m.name) && isRewrite(m)).map((m) => m.name),
  }
}

/** Refuse what the plan forbids: a late rewrite. Warn about a late migration. */
function enforce(plan: PgMigrationPlan): void {
  if (plan.outOfOrderRewrites.length > 0) {
    throw new PgMigrationRefusal(
      'out-of-order-rewrite',
      plan.outOfOrderRewrites,
      `pending migration(s) ${plan.outOfOrderRewrites.join(', ')} are marked as rewrites and ` +
        'sort before migrations this database has already applied. A rewrite written without ' +
        'the other lineage can drop what it added [POD-1621]; regenerate it on top of the ' +
        'newer migrations under a later name.',
    )
  }
  if (plan.outOfOrder.length > 0) {
    log.warn(
      'out-of-order migrations sort BEFORE migrations this database has already applied and will be applied now. On Postgres ALTER TABLE does not rebuild, so this is usually harmless; a migration that recreates a table must carry the rewrite mark [POD-1621]',
      { migrations: plan.outOfOrder },
    )
  }
}

/**
 * The floor a contract migration raises the database to: the level in its
 * `schemaFloorRaise` statement, or `level` (the build it ships in, which the expand-only gate
 * requires) when the statement cannot be read.
 */
export function contractFloorOf(migration: DrizzleMigration, level: number): number {
  const raised = new RegExp(
    `INSERT INTO ${SCHEMA_FLOOR_TABLE} \\(id, floor\\) VALUES \\(1, (\\d+)\\)`,
  ).exec(migration.sql)
  return raised ? Number(raised[1]) : level
}

/** One pending migration and its class, as the deploy prints them. */
export interface PgPendingMigration {
  readonly name: string
  readonly class: MigrationClass
}

/** What the schema window says about applying `pending` (POD-8484, POD-8542). */
export interface PgWindowCheck {
  readonly pending: readonly PgPendingMigration[]
  /** The database's floor once `pending` is applied. */
  readonly floorAfter: number
  /** The contract migrations that raise the floor above `previousLevel`; empty when it holds. */
  readonly breaking: readonly string[]
}

/**
 * THE DEPLOY'S WINDOW CHECK, without a database: after `pending` is applied on a database at
 * `floor`, may the build that serves it now (`previousLevel`) still start? A contract
 * migration raises the floor; when the floor would pass `previousLevel`, neither the old
 * processes of a rolling deploy nor a rollback could run, so the migration must wait for a
 * release that first raised the level (`../schema-window.ts`).
 */
export function pgWindowCheck(
  pending: readonly DrizzleMigration[],
  floor: number,
  previousLevel: number,
  level: number = SCHEMA_LEVEL,
): PgWindowCheck {
  let floorAfter = floor
  const breaking: string[] = []
  for (const migration of pending) {
    if (migrationClass(migration.sql) !== 'contract') continue
    const raised = contractFloorOf(migration, level)
    floorAfter = Math.max(floorAfter, raised)
    if (raised > previousLevel) breaking.push(migration.name)
  }
  return {
    pending: pending.map((m) => ({ name: m.name, class: migrationClass(m.sql) })),
    floorAfter,
    breaking,
  }
}

/** Refuse a database whose schema floor is above `level`. */
function enforceFloor(floor: number, level: number): void {
  if (floor > level) {
    throw new PgMigrationRefusal('floor-above-build', [], floorAboveBuildMessage(floor, level))
  }
}

/** One ledger entry: its name and the class recorded with it (absent on older entries). */
export interface PgLedgerEntry {
  readonly name: string
  readonly class: MigrationClass | null
}

/**
 * Log the applied migrations this build does not define: a newer build migrated the database
 * and this one serves it under the floor (a rolling deploy's old process, or a rollback).
 */
function logUnknown(unknown: readonly PgLedgerEntry[], floor: number, level: number): void {
  if (unknown.length === 0) return
  log.warn(
    "the database has applied migrations this build does not define: a newer build migrated it. Served, because its schema floor does not exceed this build's schema level",
    {
      migrations: unknown.map((entry) => `${entry.name} (${entry.class ?? 'unrecorded'})`),
      floor,
      level,
    },
  )
}

/** The ledger's entries in apply order, or `undefined` when the database has no ledger. */
async function readLedger(
  sql: PgSql | postgres.TransactionSql,
): Promise<PgLedgerEntry[] | undefined> {
  const [exists] = await sql.unsafe<{ ledger: string | null }[]>(
    `SELECT to_regclass('${LEDGER}')::text AS ledger`,
  )
  if (exists?.ledger === null || exists?.ledger === undefined) return undefined
  // Through the row's JSON: a ledger an older build created has no `class` column yet.
  const rows = await sql.unsafe<{ name: string; class: string | null }[]>(
    `SELECT name, to_jsonb(ledger) ->> 'class' AS class FROM ${LEDGER} AS ledger
      WHERE name IS NOT NULL ORDER BY id`,
  )
  return rows.map((row) => ({ name: row.name, class: ledgerClass(row.class) }))
}

function ledgerClass(value: string | null): MigrationClass | null {
  return value === 'expand' || value === 'contract' || value === 'backfill-job' ? value : null
}

/** The database's schema floor; 0 before the table exists or while it has no row. */
async function readFloor(sql: PgSql | postgres.TransactionSql): Promise<number> {
  const [exists] = await sql.unsafe<{ floor: string | null }[]>(
    `SELECT to_regclass('${SCHEMA_FLOOR_TABLE}')::text AS floor`,
  )
  if (exists?.floor === null || exists?.floor === undefined) return 0
  const [row] = await sql.unsafe<{ floor: string | number | null }[]>(READ_SCHEMA_FLOOR)
  return row?.floor === null || row?.floor === undefined ? 0 : Number(row.floor)
}

/** Postgres's answers to a CREATE … IF NOT EXISTS (or ADD COLUMN) that raced another one. */
const CREATE_RACE_CODES = new Set(['23505', '42P06', '42P07', '42701'])

/**
 * Create the ledger if it is missing, and its `class` column on a ledger an older build
 * created. Two migrators on a fresh database can both pass `IF NOT EXISTS` and collide in
 * the catalog; the loser retries and finds it there.
 */
async function ensureLedger(sql: PgSql): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${PG_LEDGER_SCHEMA}"`)
      await sql.unsafe(
        `CREATE TABLE IF NOT EXISTS ${LEDGER} (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint,
          name text,
          applied_at timestamp with time zone DEFAULT now(),
          class text
        )`,
      )
      // Asked first: ALTER TABLE takes its lock even when the column is there.
      const [column] = await sql.unsafe<{ present: boolean }[]>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = '${PG_LEDGER_SCHEMA}' AND table_name = '${PG_LEDGER_TABLE}'
            AND column_name = 'class') AS present`,
      )
      if (column?.present !== true) {
        await sql.unsafe(`ALTER TABLE ${LEDGER} ADD COLUMN IF NOT EXISTS class text`)
      }
      return
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (attempt >= 3 || typeof code !== 'string' || !CREATE_RACE_CODES.has(code)) throw error
    }
  }
}

/** One migration's statements; chunks that hold only comments are skipped. */
export function migrationStatements(sql: string): string[] {
  return sql
    .split(STATEMENT_BREAKPOINT)
    .map((chunk) => chunk.trim())
    .filter((chunk) =>
      chunk.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('--')),
    )
}

/** What a migration run may be told. */
export interface PgMigrateOptions {
  /** The schema level of the build that migrates; this build's by default. */
  readonly level?: number
  /** How long a statement waits for a lock; {@link DEFAULT_MIGRATE_LOCK_TIMEOUT_MS} by default. */
  readonly lockTimeoutMs?: number
  /** How long a statement may run; {@link DEFAULT_MIGRATE_STATEMENT_TIMEOUT_MS} by default. */
  readonly statementTimeoutMs?: number
  /**
   * The schema level of the build that serves the database now (a deploy's build N-1). When
   * set, a pending contract migration that raises the floor above it is refused before
   * anything is applied ({@link pgWindowCheck}). Unset, no window check runs.
   */
  readonly previousLevel?: number
  /** Told what will be applied, under the ledger lock and before the first statement. */
  readonly onPlan?: (check: PgWindowCheck) => void
}

function timeoutMs(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`the ${what} is a positive number of milliseconds, not ${value}`)
  }
  return value
}

/**
 * Apply every pending migration in one transaction under the ledger lock. Returns the
 * names applied in this run (empty when the database was current). Throws a
 * {@link PgMigrationRefusal}, without changing anything, when a guard refuses, and a
 * {@link PgMigrationLockTimeout} when a statement waited longer than the lock timeout.
 */
export async function migratePg(
  sql: PgSql,
  migrations: readonly DrizzleMigration[] = PG_MIGRATIONS,
  options: PgMigrateOptions = {},
): Promise<string[]> {
  const level = options.level ?? SCHEMA_LEVEL
  const lockTimeout = timeoutMs(
    options.lockTimeoutMs ?? DEFAULT_MIGRATE_LOCK_TIMEOUT_MS,
    'lock timeout',
  )
  const statementTimeout = timeoutMs(
    options.statementTimeoutMs ?? DEFAULT_MIGRATE_STATEMENT_TIMEOUT_MS,
    'statement timeout',
  )
  await ensureLedger(sql)
  let applied: string[]
  try {
    applied = await sql.begin(async (tx) => {
      // First, before reading the ledger: a second migrator waits here, and its read
      // below then sees what the first one committed. Only then the timeouts, which are
      // about live traffic, not about another migrator.
      await tx.unsafe(`LOCK TABLE ${LEDGER} IN EXCLUSIVE MODE`)
      await tx.unsafe(`SET LOCAL lock_timeout = ${lockTimeout}`)
      await tx.unsafe(`SET LOCAL statement_timeout = ${statementTimeout}`)
      const entries = (await readLedger(tx)) ?? []
      const plan = planPgMigrations(
        entries.map((entry) => entry.name),
        migrations,
      )
      const floor = await readFloor(tx)
      enforceFloor(floor, level)
      enforce(plan)
      const windowCheck = pgWindowCheck(plan.pending, floor, options.previousLevel ?? level, level)
      options.onPlan?.(windowCheck)
      if (options.previousLevel !== undefined && windowCheck.breaking.length > 0) {
        throw new PgMigrationRefusal(
          'breaks-window',
          windowCheck.breaking,
          `pending contract migration(s) ${windowCheck.breaking.join(', ')} would raise the schema ` +
            `floor to ${windowCheck.floorAfter}, above schema level ${options.previousLevel} of the build ` +
            'that serves this database now: it could not start again, so neither the rolling ' +
            'deploy nor a rollback would hold. Release a build that raises SCHEMA_LEVEL first; ' +
            'nothing was applied.',
        )
      }
      const unknown = new Set(plan.unknown)
      logUnknown(
        entries.filter((entry) => unknown.has(entry.name)),
        floor,
        level,
      )
      for (const migration of plan.pending) {
        for (const statement of migrationStatements(migration.sql)) await tx.unsafe(statement)
        await tx.unsafe(
          `INSERT INTO ${LEDGER} (hash, created_at, name, class) VALUES ($1, $2, $3, $4)`,
          [
            createHash('sha256').update(migration.sql).digest('hex'),
            folderMillis(migration.name),
            migration.name,
            migrationClass(migration.sql),
          ],
        )
      }
      return plan.pending.map((m) => m.name)
    })
  } catch (error) {
    if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
      throw new PgMigrationLockTimeout(lockTimeout)
    }
    throw error
  }
  // The planner's statistics after a schema change (POD-6958 design 2.8): autoanalyze
  // reaches a table only once enough of it has changed, and a migration that builds an
  // index or rewrites rows changes the plans at once. Outside the migration's
  // transaction, as ANALYZE must be for its statistics to outlive a rollback.
  if (applied.length > 0) await sql.unsafe('ANALYZE')
  return applied
}

/** What the boot check found on a database it serves. */
export interface PgLedgerCheck {
  /** Migrations the ledger holds. */
  readonly applied: number
  /** Applied migrations this build does not define, with their recorded class. */
  readonly unknown: readonly PgLedgerEntry[]
  /** The database's schema floor. */
  readonly floor: number
}

/**
 * THE BOOT CHECK: read the ledger and the schema floor, and refuse a database this build
 * cannot serve: one that lacks a migration the build defines, or whose floor is above the
 * build's level. A database that carries migrations the build does not define is served,
 * and they are logged. Changes nothing.
 */
export async function checkPgLedger(
  sql: PgSql,
  migrations: readonly DrizzleMigration[] = PG_MIGRATIONS,
  level: number = SCHEMA_LEVEL,
): Promise<PgLedgerCheck> {
  const entries = (await readLedger(sql)) ?? []
  const plan = planPgMigrations(
    entries.map((entry) => entry.name),
    migrations,
  )
  if (plan.pending.length > 0) {
    const names = plan.pending.map((m) => m.name)
    throw new PgMigrationRefusal(
      'behind-build',
      names,
      `the database is behind this build: ${names.length} migration(s) not applied ` +
        `(${names.join(', ')}). Run \`podium server migrate --database <url>\` before starting ` +
        'the server (a deploy step on hosted Postgres).',
    )
  }
  const floor = await readFloor(sql)
  enforceFloor(floor, level)
  const unknownNames = new Set(plan.unknown)
  const unknown = entries.filter((entry) => unknownNames.has(entry.name))
  logUnknown(unknown, floor, level)
  return { applied: entries.length, unknown, floor }
}

/** A connection for one migration or check, quiet about IF NOT EXISTS notices. */
function connect(url: string): PgSql {
  return postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: 'podium-migrate' },
  })
}

/**
 * What a Postgres store runs at boot: the ledger check, or with `migrateAtBoot` (tests
 * and local development only) the migration itself. Returns the names applied, empty
 * for a check.
 */
export async function preparePgStoreSchema(
  url: string,
  options: {
    readonly migrateAtBoot?: boolean
    readonly migrations?: readonly DrizzleMigration[]
    readonly level?: number
  } = {},
): Promise<string[]> {
  const sql = connect(url)
  try {
    if (options.migrateAtBoot === true) {
      return await migratePg(
        sql,
        options.migrations,
        options.level === undefined ? {} : { level: options.level },
      )
    }
    await checkPgLedger(sql, options.migrations, options.level)
    return []
  } finally {
    await sql.end({ timeout: 5 })
  }
}

const USAGE =
  'usage: podium server migrate --database <postgres-url> [--check]\n' +
  '                             [--lock-timeout <time>] [--statement-timeout <time>]\n' +
  '                             [--previous-level <n>]\n' +
  '  Applies the pending Postgres migrations in one transaction (a deploy step on hosted).\n' +
  '  --check              apply nothing; exit 1 when this build cannot serve the database\n' +
  '                       (behind it, or a schema floor above its level).\n' +
  `  --lock-timeout       how long a statement waits for a lock live traffic holds\n` +
  `                       (default ${DEFAULT_MIGRATE_LOCK_TIMEOUT_MS / 1000}s); past it nothing is applied and the\n` +
  `                       exit code is ${MIGRATE_EXIT_LOCK_TIMEOUT}: run it again.\n` +
  `  --statement-timeout  how long one statement may run (default ${DEFAULT_MIGRATE_STATEMENT_TIMEOUT_MS / 1000}s).\n` +
  '  --previous-level     the schema level of the build serving the database now: print the\n' +
  '                       pending migrations, and refuse (exit 1, nothing applied) a contract\n' +
  '                       migration that would raise the schema floor above it.\n' +
  '  A time is milliseconds, or a number with ms, s or m (500ms, 5s, 2m).'

/** A duration flag's value in milliseconds; `undefined` when it is not one. */
export function parseDurationMs(text: string | undefined): number | undefined {
  const match = /^(\d+)(ms|s|m)?$/.exec(text?.trim() ?? '')
  if (match === null) return undefined
  const value = Number(match[1]) * (match[2] === 's' ? 1000 : match[2] === 'm' ? 60_000 : 1)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Output sinks of {@link pgMigrateCommand}. */
export interface PgMigrateIo {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

/**
 * `podium server migrate --database <url> [--check] [--lock-timeout <t>]
 * [--statement-timeout <t>] [--previous-level <n>]`. Returns the exit code: 0 done, 1 refused or failed, 2 usage,
 * {@link MIGRATE_EXIT_LOCK_TIMEOUT} a lock timeout (nothing applied; retry). Never prints
 * the URL, which carries the password. `level` is for tests: a build at another level.
 */
export async function pgMigrateCommand(
  argv: readonly string[],
  io: PgMigrateIo = { out: console.log, err: console.error },
  migrations: readonly DrizzleMigration[] = PG_MIGRATIONS,
  level: number = SCHEMA_LEVEL,
): Promise<number> {
  let url: string | undefined
  let check = false
  let previousLevel: number | undefined
  const durations: { lockTimeoutMs?: number; statementTimeoutMs?: number } = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? arg.split(/=(.*)/s) : [arg]
    if (flag === '--check' && inline === undefined) check = true
    else if (flag === '--database') url = inline ?? argv[++i]
    else if (flag === '--lock-timeout' || flag === '--statement-timeout') {
      const value = parseDurationMs(inline ?? argv[++i])
      if (value === undefined) {
        io.err(`podium server migrate: ${flag} needs a time such as 5s or 500ms\n${USAGE}`)
        return 2
      }
      if (flag === '--lock-timeout') durations.lockTimeoutMs = value
      else durations.statementTimeoutMs = value
    } else if (flag === '--previous-level') {
      const text = inline ?? argv[++i]
      const value = /^\d+$/.test(text?.trim() ?? '') ? Number(text) : Number.NaN
      if (!Number.isSafeInteger(value)) {
        io.err(`podium server migrate: --previous-level needs a whole number\n${USAGE}`)
        return 2
      }
      previousLevel = value
    } else if (arg === '--help' || arg === '-h') {
      io.out(USAGE)
      return 0
    } else {
      io.err(`podium server migrate: unknown argument '${arg}'\n${USAGE}`)
      return 2
    }
  }
  if (url === undefined || !/^postgres(?:ql)?:\/\//i.test(url)) {
    io.err(`podium server migrate: --database needs a postgres:// URL\n${USAGE}`)
    return 2
  }
  const sql = connect(url)
  try {
    if (check) {
      const found = await checkPgLedger(sql, migrations, level)
      io.out(
        `the database is current: ${found.applied} migration(s) applied` +
          (found.unknown.length === 0
            ? '.'
            : `, ${found.unknown.length} of them from a newer build (schema floor ${found.floor}, this build's level ${level}).`),
      )
      return 0
    }
    const applied = await migratePg(sql, migrations, {
      level,
      ...durations,
      ...(previousLevel === undefined
        ? {}
        : {
            previousLevel,
            onPlan: (window: PgWindowCheck) =>
              io.out(
                window.pending.length === 0
                  ? `nothing pending; schema floor ${window.floorAfter}, previous build's level ${previousLevel}.`
                  : `pending ${window.pending.length} migration(s): ${window.pending
                      .map((m) => `${m.name} (${m.class})`)
                      .join(', ')}; schema floor after: ${window.floorAfter}, ` +
                      `previous build's level ${previousLevel}.`,
              ),
          }),
    })
    io.out(
      applied.length === 0
        ? 'the database is current: nothing to apply.'
        : `applied ${applied.length} migration(s): ${applied.join(', ')}`,
    )
    return 0
  } catch (error) {
    io.err(`podium server migrate: ${(error as Error).message}`)
    return error instanceof PgMigrationLockTimeout ? MIGRATE_EXIT_LOCK_TIMEOUT : 1
  } finally {
    await sql.end({ timeout: 5 })
  }
}
