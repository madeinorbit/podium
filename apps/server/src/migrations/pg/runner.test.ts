/**
 * THE POSTGRES MIGRATION RUNNER [POD-6981, POD-6958 design 2.7].
 *
 * The planner's rules run on every leg, without a database. The runner itself runs on
 * the `server-store-pg` lane, each case on an EMPTY database of its own
 * (`emptyPgTestDatabase`, not the run's template, which is already migrated): the real
 * chain on a fresh database, a re-run, the downgrade guard, two migrators at once, the
 * boot check, and the out-of-order and atomicity rules over small synthetic chains.
 */

import postgres from 'postgres'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureLogs } from '../../test-support/capture-logs'
import {
  clonePgTestDatabase,
  emptyPgTestDatabase,
  testStoreEngine,
} from '../../test-support/pg-test-database'
import type { DrizzleMigration } from '../index'
import { BACKFILL_JOB_MARK, CONTRACT_MARK, SCHEMA_LEVEL, schemaFloorRaise } from '../schema-window'
import {
  checkPgLedger,
  contractFloorOf,
  isRewrite,
  MIGRATE_EXIT_LOCK_TIMEOUT,
  migratePg,
  migrationStatements,
  PG_MIGRATIONS,
  PgMigrationLockTimeout,
  PgMigrationRefusal,
  parseDurationMs,
  pgMigrateCommand,
  pgWindowCheck,
  planPgMigrations,
  preparePgStoreSchema,
  REWRITE_MARK,
} from './index'

const migration = (name: string, sql: string): DrizzleMigration => ({ name, sql })
const A = migration('20270101000000_a', 'CREATE TABLE a (id bigint PRIMARY KEY);')
const B = migration('20270102000000_b', 'CREATE TABLE b (id bigint PRIMARY KEY);')
const C = migration('20270103000000_c', 'CREATE TABLE c (id bigint PRIMARY KEY);')

/** The schema window's table, as the real chain creates it (POD-8484). */
const FLOOR = migration(
  '20270100000000_schema-floor',
  'CREATE TABLE schema_floor (id bigint PRIMARY KEY CHECK (id = 1), floor bigint NOT NULL);',
)
/** The level of the build these tests play: this build's. */
const L = SCHEMA_LEVEL

describe.skipIf(testStoreEngine() !== 'pg')('audit privileges on Postgres', () => {
  async function asApp(
    run: (app: postgres.Sql, owner: postgres.Sql) => Promise<void>,
    readOnly = false,
  ): Promise<void> {
    const { url } = await clonePgTestDatabase()
    const db = postgres(url, { max: 1, onnotice: () => {} })
    const owner = postgres(url, { max: 1, onnotice: () => {} })
    const role = `audit_app_${process.pid}`
    try {
      await db.unsafe(`CREATE ROLE ${role} NOLOGIN`)
      // The hosted app inherits these roles; a table-level REVOKE alone cannot
      // remove pg_write_all_data's implicit permission.
      await db.unsafe(`GRANT pg_read_all_data${readOnly ? '' : ', pg_write_all_data'} TO ${role}`)
      await db.unsafe(`SET ROLE ${role}`)
      await run(db, owner)
    } finally {
      await db.unsafe('RESET ROLE')
      await db.unsafe(`DROP ROLE IF EXISTS ${role}`)
      await db.end()
      await owner.end()
    }
  }

  const append = (db: postgres.Sql, workspace: string, command: string, age: number) => db`
    INSERT INTO public.settings_audit_events
      (workspace_id, command, outcome, actor_kind, created_at)
    VALUES (${workspace}, ${command}, 'applied', 'system',
      statement_timestamp() - ${age} * interval '1 day') RETURNING id`

  it('refuses direct audit deletion by the hosted app role', async () => {
    await asApp(async (app) => {
      await expect(
        app.unsafe('DELETE FROM public.settings_audit_events WHERE false'),
      ).rejects.toMatchObject({ code: '42501' })
    })
  })

  it('allows appends but refuses edits, updating upserts, truncation and disabling the guards', async () => {
    await asApp(async (app) => {
      const [row] = await append(app, 'ws_audit_a', 'members.original', 0)
      if (!row) throw new Error('audit insert returned no row')
      await app`INSERT INTO public.workspace_lifecycle_events (workspace_id, id, at, event, "by")
        VALUES ('ws_audit_a', 'event', 0, 'provisioned', 'operator:alice')`
      for (const statement of [
        "UPDATE public.settings_audit_events SET command = 'forged'",
        'DELETE FROM public.settings_audit_events',
        'TRUNCATE public.settings_audit_events',
        'UPDATE public.workspace_lifecycle_events SET "by" = \'forged\'',
        'DELETE FROM public.workspace_lifecycle_events',
        'TRUNCATE public.workspace_lifecycle_events',
        'ALTER TABLE public.settings_audit_events DISABLE TRIGGER ALL',
      ])
        await expect(app.unsafe(statement)).rejects.toMatchObject({ code: '42501' })
      await expect(app`INSERT INTO public.settings_audit_events
        (id, workspace_id, command, outcome, actor_kind, created_at)
        VALUES (${row.id}, 'ws_audit_a', 'forged', 'applied', 'system', statement_timestamp())
        ON CONFLICT (id) DO UPDATE SET command = excluded.command`).rejects.toMatchObject({
        code: '42501',
      })
      expect(await app`SELECT command FROM public.settings_audit_events`).toEqual([
        { command: 'members.original' },
      ])
      expect(await app`SELECT "by" FROM public.workspace_lifecycle_events`).toEqual([
        { by: 'operator:alice' },
      ])
    })
  })

  it('restricts retention to expired rows, oldest first, in one bounded workspace', async () => {
    await asApp(async (app) => {
      await append(app, 'ws_audit_a', 'members.oldest', 600)
      await append(app, 'ws_audit_a', 'members.old', 500)
      await append(app, 'ws_audit_a', 'members.recent', 0)
      await append(app, 'ws_audit_b', 'members.other', 600)
      // Neither a caller-selected cutoff nor a bad batch can turn retention
      // into an arbitrary delete. Failed statements are separate transactions.
      await expect(app`SELECT * FROM public.podium_prune_settings_audit_events(
        'ws_audit_a', statement_timestamp(), 1)`).rejects.toMatchObject({ code: '22023' })
      for (const limit of [0, -1, 5001]) {
        await expect(app`SELECT * FROM public.podium_prune_settings_audit_events(
          'ws_audit_a', statement_timestamp() - interval '400 days', ${limit})`).rejects.toMatchObject(
          { code: '22023' },
        )
      }
      const first = await app`SELECT * FROM public.podium_prune_settings_audit_events(
        'ws_audit_a', statement_timestamp() - interval '400 days', 1)`
      expect(first).toHaveLength(1)
      expect(await app`SELECT command FROM public.settings_audit_events ORDER BY id`).toEqual([
        { command: 'members.old' },
        { command: 'members.recent' },
        { command: 'members.other' },
      ])
      expect(
        await app`SELECT * FROM public.podium_prune_settings_audit_events(
        'ws_audit_a', statement_timestamp() - interval '400 days', 5000)`,
      ).toHaveLength(1)
      expect(
        await app`SELECT * FROM public.podium_prune_settings_audit_events(
        'ws_audit_a', statement_timestamp() - interval '400 days', 5000)`,
      ).toHaveLength(0)
    })
  })

  it('only purges the deleting workspace and retains lifecycle history', async () => {
    await asApp(async (app, owner) => {
      await append(app, 'ws_audit_a', 'members.purged', 0)
      await append(app, 'ws_audit_b', 'members.kept', 0)
      await expect(
        app`SELECT * FROM public.podium_purge_settings_audit_events('ws_audit_a')`,
      ).rejects.toMatchObject({ code: '42501' })
      await owner`INSERT INTO public.workspace_state (workspace_id, created_at, purge_started_at)
        VALUES ('ws_audit_a', 0, 1)`
      await owner`INSERT INTO public.workspace_suspensions
        (workspace_id, kind, level, reason, set_by, set_at)
        VALUES ('ws_audit_a', 'deletion', 'deleting', 'removed', 'operator:alice', 0)`
      await app`INSERT INTO public.workspace_lifecycle_events (workspace_id, id, at, event, "by")
        VALUES ('ws_audit_a', 'event', 0, 'purge started', 'operator:alice')`
      expect(
        await app`SELECT * FROM public.podium_purge_settings_audit_events('ws_audit_a')`,
      ).toHaveLength(1)
      expect(await app`SELECT command FROM public.settings_audit_events`).toEqual([
        { command: 'members.kept' },
      ])
      expect(await app`SELECT "by" FROM public.workspace_lifecycle_events`).toEqual([
        { by: 'operator:alice' },
      ])
    })
  })

  it('does not lend the deletion functions to the read-only sync role', async () => {
    await asApp(async (app) => {
      await expect(app`SELECT * FROM public.podium_prune_settings_audit_events(
        'ws_audit_a', statement_timestamp() - interval '400 days', 1)`).rejects.toMatchObject({
        code: '42501',
      })
      await expect(
        app`SELECT * FROM public.podium_purge_settings_audit_events('ws_audit_a')`,
      ).rejects.toMatchObject({ code: '42501' })
    }, true)
  })

  it('keeps retention working when a later migration role owns its function', async () => {
    await asApp(async (app, owner) => {
      const maintenance = `audit_maintenance_${process.pid}`
      const [original] = await owner`SELECT CURRENT_USER AS name`
      if (!original) throw new Error('missing migration owner')
      await owner.unsafe(`CREATE ROLE ${maintenance} NOLOGIN`)
      try {
        await owner.unsafe(`GRANT pg_read_all_data, pg_write_all_data TO ${maintenance}`)
        await owner`ALTER FUNCTION public.podium_prune_settings_audit_events(text, timestamptz, integer)
          OWNER TO ${owner(maintenance)}`
        await append(app, 'ws_audit_a', 'members.expired', 600)
        expect(
          await app`SELECT * FROM public.podium_prune_settings_audit_events(
          'ws_audit_a', statement_timestamp() - interval '400 days', 1)`,
        ).toHaveLength(1)
        await expect(
          app.unsafe('DELETE FROM public.settings_audit_events WHERE false'),
        ).rejects.toMatchObject({ code: '42501' })
      } finally {
        await owner`ALTER FUNCTION public.podium_prune_settings_audit_events(text, timestamptz, integer)
          OWNER TO ${owner(original.name)}`
        await owner.unsafe(`DROP ROLE ${maintenance}`)
      }
    })
  })
})
/** The next build's contract step: drops what build L no longer uses and raises the floor. */
const contractAt = (level: number) =>
  migration(
    '20270104000000_contract',
    `${CONTRACT_MARK}\n${schemaFloorRaise(level)}\n--> statement-breakpoint\nDROP TABLE c;`,
  )

describe('the plan', () => {
  it('applies what the ledger lacks, in name order', () => {
    const plan = planPgMigrations(['20270101000000_a'], [C, A, B])
    expect(plan.pending.map((m) => m.name)).toEqual([B.name, C.name])
    expect(plan.unknown).toEqual([])
    expect(plan.outOfOrder).toEqual([])
  })

  it('names an applied migration the build does not define', () => {
    expect(planPgMigrations([A.name, 'from_a_newer_build'], [A]).unknown).toEqual([
      'from_a_newer_build',
    ])
  })

  it('names a late migration, and a late rewrite separately', () => {
    const lateRewrite = migration(B.name, `${REWRITE_MARK}\nCREATE TABLE b2 AS SELECT * FROM a;`)
    expect(planPgMigrations([A.name, C.name], [A, B, C])).toMatchObject({
      outOfOrder: [B.name],
      outOfOrderRewrites: [],
    })
    expect(planPgMigrations([A.name, C.name], [A, lateRewrite, C])).toMatchObject({
      outOfOrder: [B.name],
      outOfOrderRewrites: [B.name],
    })
  })

  it('reads a migrate time flag in ms, s or m, and nothing else', () => {
    expect(parseDurationMs('500ms')).toBe(500)
    expect(parseDurationMs('5s')).toBe(5_000)
    expect(parseDurationMs('2m')).toBe(120_000)
    expect(parseDurationMs('250')).toBe(250)
    for (const bad of [undefined, '', '0', '-1s', '1.5s', '5h', 's']) {
      expect(parseDurationMs(bad)).toBeUndefined()
    }
  })

  it('reads the rewrite mark only as a line of its own', () => {
    expect(isRewrite(migration('x', `${REWRITE_MARK}\nSELECT 1;`))).toBe(true)
    expect(isRewrite(migration('x', `SELECT '${REWRITE_MARK}';`))).toBe(false)
  })

  it('splits statements at the breakpoints and skips comment-only chunks', () => {
    expect(
      migrationStatements(
        'CREATE TABLE x (id int);--> statement-breakpoint\n-- nothing here\n--> statement-breakpoint\nSELECT 1;',
      ),
    ).toEqual(['CREATE TABLE x (id int);', 'SELECT 1;'])
  })

  it('reads the floor a contract step raises to from its own statement (POD-8542)', () => {
    expect(contractFloorOf(contractAt(L + 3), L)).toBe(L + 3)
    // Unreadable: the level of the build it ships in, as the expand-only gate requires.
    expect(contractFloorOf(migration('x', `${CONTRACT_MARK}\nDROP TABLE c;`), L + 1)).toBe(L + 1)
  })

  it('the window check passes expand steps and a contract step the previous build survives', () => {
    expect(pgWindowCheck([A, B], 0, L, L + 1)).toEqual({
      pending: [
        { name: A.name, class: 'expand' },
        { name: B.name, class: 'expand' },
      ],
      floorAfter: 0,
      breaking: [],
    })
    // The previous build already carries level L+1: a step raising the floor to L+1 holds.
    expect(pgWindowCheck([A, contractAt(L + 1)], 0, L + 1, L + 1)).toMatchObject({
      floorAfter: L + 1,
      breaking: [],
    })
  })

  it('the window check names a contract step that raises the floor above the previous build', () => {
    expect(pgWindowCheck([A, contractAt(L + 1)], L, L, L + 1)).toMatchObject({
      floorAfter: L + 1,
      breaking: [contractAt(L + 1).name],
    })
    // An unknown previous level reads as 0: every contract step is refused, expand steps pass.
    expect(pgWindowCheck([contractAt(L)], 0, 0, L).breaking).toEqual([contractAt(L).name])
    expect(pgWindowCheck([A], 0, 0, L).breaking).toEqual([])
  })

  it('carries the baseline first, named after the SQLite migration it covers', () => {
    expect(PG_MIGRATIONS[0]?.name).toMatch(/^\d{14}_baseline$/)
  })
})

describe.skipIf(testStoreEngine() !== 'pg')('the runner on Postgres', () => {
  const open: postgres.Sql[] = []

  async function fresh(): Promise<{ url: string; sql: postgres.Sql }> {
    const { url } = await emptyPgTestDatabase('test')
    const sql = connect(url)
    return { url, sql }
  }

  function connect(url: string): postgres.Sql {
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    open.push(sql)
    return sql
  }

  async function ledger(sql: postgres.Sql): Promise<string[]> {
    const rows = await sql.unsafe<{ name: string }[]>(
      'SELECT name FROM drizzle.__drizzle_migrations ORDER BY id',
    )
    return rows.map((row) => row.name)
  }

  async function tables(sql: postgres.Sql): Promise<string[]> {
    const rows = await sql.unsafe<{ name: string }[]>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    )
    return rows.map((row) => row.name)
  }

  async function schema(sql: postgres.Sql) {
    return {
      columns: await sql.unsafe(`
        SELECT c.relname, a.attname, a.attnum, format_type(a.atttypid, a.atttypmod) AS type,
          a.attnotnull, a.attidentity, a.attgenerated, co.collname,
          pg_get_expr(d.adbin, d.adrelid) AS default_expression
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        LEFT JOIN pg_collation co ON co.oid = a.attcollation
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum
      `),
      constraints: await sql.unsafe(`
        SELECT c.relname, k.conname, k.contype, k.condeferrable, k.condeferred, k.convalidated,
          pg_get_constraintdef(k.oid) AS definition
        FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' ORDER BY c.relname, k.conname
      `),
      indexes: await sql.unsafe(`
        SELECT tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' ORDER BY tablename, indexname
      `),
      sequences: await sql.unsafe(`
        SELECT sequencename, data_type, start_value, min_value, max_value,
          increment_by, cycle, cache_size
        FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename
      `),
    }
  }

  afterEach(async () => {
    for (const sql of open.splice(0)) await sql.end({ timeout: 5 })
  })

  it('migrates a fresh database to the whole schema, and a second run is a no-op', async () => {
    const { sql } = await fresh()
    expect(await migratePg(sql)).toEqual(PG_MIGRATIONS.map((m) => m.name))
    expect(await ledger(sql)).toEqual(PG_MIGRATIONS.map((m) => m.name))
    const built = await tables(sql)
    expect(built).toEqual(
      expect.arrayContaining(['issues', 'sessions', 'sync_feed', 'sync_capture']),
    )
    // The fail-closed capture guard's foreign key is deferred, as on SQLite (design 2.5).
    const [guard] = await sql.unsafe<{ deferrable: boolean; deferred: boolean }[]>(
      `SELECT condeferrable AS deferrable, condeferred AS deferred FROM pg_constraint
        WHERE conname = 'fk_sync_capture_undrained_sync_capture_guard_id_fk'`,
    )
    expect(guard).toEqual({ deferrable: true, deferred: true })
    // A run that applied something analyses the database afterwards (design 2.8): a table
    // never analysed or vacuumed has reltuples -1; an analysed empty one has 0.
    const [analysed] = await sql.unsafe<{ reltuples: number }[]>(
      "SELECT reltuples::float8 AS reltuples FROM pg_class WHERE relname = 'issues' AND relkind = 'r'",
    )
    expect(Number(analysed?.reltuples)).toBe(0)

    expect(await migratePg(sql)).toEqual([])
    expect(await ledger(sql)).toEqual(PG_MIGRATIONS.map((m) => m.name))
    expect(await tables(sql)).toEqual(built)
  })

  it('upgrades the first hosted baseline to the same schema as a fresh bootstrap (POD-8855)', async () => {
    const baseline = PG_MIGRATIONS[0]
    if (!baseline) throw new Error('the Postgres baseline is missing')
    expect(baseline.name).toBe('20261213052930_baseline')
    const { sql: upgraded } = await fresh()
    expect(await migratePg(upgraded, [baseline])).toEqual([baseline.name])
    expect(await ledger(upgraded)).toEqual([baseline.name])

    const insertMachine = (id: string, kind: string, tokenHash: string, publicKey: string | null) =>
      upgraded`
        INSERT INTO machines (workspace_id, id, name, hostname, credential_kind,
          token_hash, public_key, created_at, last_seen_at)
        VALUES ('migration-workspace', ${id}, 'Migration fixture', 'host.example.test',
          ${kind}, ${tokenHash}, ${publicKey}, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')
      `
    await insertMachine('paired-bearer', 'bearer-hash', 'existing-hash', null)
    await insertMachine('paired-key', 'ed25519', '', `ed25519:${'A'.repeat(43)}`)
    const existing = await upgraded.unsafe('SELECT * FROM machines ORDER BY id')

    const plan = planPgMigrations(await ledger(upgraded), PG_MIGRATIONS)
    expect(plan.unknown).toEqual([])
    expect(plan.pending.slice(0, 2).map((m) => m.name)).toEqual([
      '20261214072637_machine-moves-ended-index',
      '20261214114210_cloud-machines',
    ])
    // Both repairs are expand steps that the production build at level 1 survives.
    expect(pgWindowCheck(plan.pending.slice(0, 2), 0, 1, SCHEMA_LEVEL)).toMatchObject({
      floorAfter: 0,
      breaking: [],
      pending: [{ class: 'expand' }, { class: 'expand' }],
    })
    expect(await migratePg(upgraded)).toEqual(PG_MIGRATIONS.slice(1).map((m) => m.name))
    expect(await ledger(upgraded)).toEqual(PG_MIGRATIONS.map((m) => m.name))
    expect(await upgraded.unsafe('SELECT * FROM machines ORDER BY id')).toEqual(existing)

    const { sql: bootstrapped } = await fresh()
    expect(await migratePg(bootstrapped)).toEqual(PG_MIGRATIONS.map((m) => m.name))
    expect(await schema(upgraded)).toEqual(await schema(bootstrapped))

    await insertMachine('awaiting-enrollment', 'pending', '', null)
    await expect(
      insertMachine('invalid-pending', 'pending', 'unexpected-token', null),
    ).rejects.toThrow('machines_credential_material')
    await upgraded.unsafe(`
      INSERT INTO cloud_machines (workspace_id, machine_id, runtime_ref, size,
        power_desired, power_observed, generation, observed_at, created_by_user_id, created_at)
      VALUES ('migration-workspace', 'awaiting-enrollment', 'runtime-fixture', 'small',
        'running', 'pending', 1, '2026-12-13T00:00:00Z', 'fixture-user', '2026-12-13T00:00:00Z')
    `)
    await expect(
      upgraded.unsafe(`
      INSERT INTO cloud_machines SELECT workspace_id, 'paired-bearer', runtime_ref, size,
        power_desired, power_observed, generation, operation_ref, operation_kind, observed_at,
        failure_code, failure_reason, sleep_after_minutes, created_by_user_id, created_at
      FROM cloud_machines
    `),
    ).rejects.toThrow('idx_cloud_machines_runtime_ref')
    await expect(
      upgraded.unsafe(`
      INSERT INTO cloud_machines SELECT 'other-workspace', machine_id, runtime_ref, size,
        power_desired, power_observed, generation, operation_ref, operation_kind, observed_at,
        failure_code, failure_reason, sleep_after_minutes, created_by_user_id, created_at
      FROM cloud_machines
    `),
    ).rejects.toThrow('fk_cloud_machines_machine_id_machines_id_fk')
    expect(await migratePg(upgraded)).toEqual([])
  })

  describe('the schema window (POD-8484)', () => {
    it('a build at level L starts on a database with an expand migration it does not know, and logs it', async () => {
      const { url, sql } = await fresh()
      // The next build migrated: one expand-only migration more than this build defines.
      await migratePg(sql, [FLOOR, A, B], { level: L + 1 })
      const logs = captureLogs()
      try {
        expect(await checkPgLedger(sql, [FLOOR, A], L)).toEqual({
          applied: 3,
          unknown: [{ name: B.name, class: 'expand' }],
          floor: 0,
        })
        // The boot entry serves it too, and so does this build's deploy step (a rollback).
        expect(await preparePgStoreSchema(url, { migrations: [FLOOR, A], level: L })).toEqual([])
        expect(await migratePg(sql, [FLOOR, A], { level: L })).toEqual([])
        const warned = logs.records.filter((record) =>
          String(record.msg).includes('migrations this build does not define'),
        )
        expect(warned.length).toBeGreaterThanOrEqual(2)
        expect(JSON.stringify(warned[0])).toContain(`${B.name} (expand)`)
      } finally {
        logs.restore()
      }
      expect(await ledger(sql)).toEqual([FLOOR.name, A.name, B.name])
    })

    it('the same build refuses a database whose floor is L+1, at boot and at its deploy step', async () => {
      const { url, sql } = await fresh()
      // Build L+1 ships a contract step at its own level: the floor rises to L+1.
      expect(await migratePg(sql, [FLOOR, A, B, C, contractAt(L + 1)], { level: L + 1 })).toEqual([
        FLOOR.name,
        A.name,
        B.name,
        C.name,
        contractAt(L + 1).name,
      ])
      const refusedCheck = checkPgLedger(sql, [FLOOR, A, B, C], L)
      await expect(refusedCheck).rejects.toBeInstanceOf(PgMigrationRefusal)
      await expect(refusedCheck).rejects.toMatchObject({ reason: 'floor-above-build' })
      await expect(refusedCheck).rejects.toThrow(
        new RegExp(`schema floor is ${L + 1}, above this build's schema level ${L}`),
      )
      await expect(
        preparePgStoreSchema(url, { migrations: [FLOOR, A, B, C], level: L }),
      ).rejects.toMatchObject({ reason: 'floor-above-build' })
      await expect(migratePg(sql, [FLOOR, A, B, C], { level: L })).rejects.toMatchObject({
        reason: 'floor-above-build',
      })
      // Build L+1 itself serves it.
      expect((await checkPgLedger(sql, [FLOOR, A, B, C, contractAt(L + 1)], L + 1)).floor).toBe(
        L + 1,
      )
    })

    it('the deploy step with --previous-level prints the plan and refuses a step that breaks the window, applying nothing (POD-8542)', async () => {
      const { url, sql } = await fresh()
      await migratePg(sql, [FLOOR, A, C], { level: L })
      const lines: string[] = []
      const io = {
        out: (line: string) => lines.push(line),
        err: (line: string) => lines.push(line),
      }
      const next = [FLOOR, A, C, B, contractAt(L + 1)]
      // Build L+1's contract step, while build L still serves the database: refused.
      expect(
        await pgMigrateCommand(['--database', url, '--previous-level', String(L)], io, next, L + 1),
      ).toBe(1)
      expect(await ledger(sql)).toEqual([FLOOR.name, A.name, C.name])
      expect(await tables(sql)).toEqual(['a', 'c', 'schema_floor'])
      expect(lines[0]).toBe(
        `pending 2 migration(s): ${B.name} (expand), ${contractAt(L + 1).name} (contract); ` +
          `schema floor after: ${L + 1}, previous build's level ${L}.`,
      )
      expect(lines[1]).toMatch(/breaks?|would raise the schema floor/)
      expect(lines[1]).toContain(contractAt(L + 1).name)
      // Once the previous build carries level L+1 the same step applies.
      lines.length = 0
      expect(
        await pgMigrateCommand([`--database=${url}`, `--previous-level=${L + 1}`], io, next, L + 1),
      ).toBe(0)
      expect(await ledger(sql)).toEqual([
        FLOOR.name,
        A.name,
        C.name,
        B.name,
        contractAt(L + 1).name,
      ])
      expect(lines.at(-1)).toBe(`applied 2 migration(s): ${B.name}, ${contractAt(L + 1).name}`)
      expect(await pgMigrateCommand(['--database', url, '--previous-level', 'x'], io, next)).toBe(2)
    })

    it('a floor never goes down: a later contract step at a lower level leaves it', async () => {
      const { sql } = await fresh()
      await migratePg(sql, [FLOOR, A, C, contractAt(L + 1)], { level: L + 1 })
      const lower = migration('20270105000000_lower', `${CONTRACT_MARK}\n${schemaFloorRaise(L)}`)
      await migratePg(sql, [FLOOR, A, C, contractAt(L + 1), lower], { level: L + 1 })
      const [row] = await sql.unsafe<{ floor: string }[]>('SELECT floor FROM schema_floor')
      expect(Number(row?.floor)).toBe(L + 1)
    })

    it('records each applied migration with its class in the ledger', async () => {
      const { sql } = await fresh()
      const backfill = migration(
        '20270105000000_backfill',
        `${BACKFILL_JOB_MARK}\nCREATE TABLE jobs_probe (id bigint);`,
      )
      await migratePg(sql, [FLOOR, A, C, contractAt(L), backfill], { level: L })
      const rows = await sql.unsafe<{ name: string; class: string }[]>(
        'SELECT name, class FROM drizzle.__drizzle_migrations ORDER BY id',
      )
      expect(rows.map((row) => [row.name, row.class])).toEqual([
        [FLOOR.name, 'expand'],
        [A.name, 'expand'],
        [C.name, 'expand'],
        [contractAt(L).name, 'contract'],
        [backfill.name, 'backfill-job'],
      ])
    })

    it('adds the class column to a ledger an older build created, and reads its rows as unrecorded', async () => {
      const { sql } = await fresh()
      await sql.unsafe('CREATE SCHEMA drizzle')
      await sql.unsafe(
        `CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL,
          created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())`,
      )
      await sql.unsafe('CREATE TABLE a (id bigint PRIMARY KEY)')
      await sql.unsafe(
        `INSERT INTO drizzle.__drizzle_migrations (hash, created_at, name) VALUES ('', 0, '${A.name}')`,
      )
      // Read before any migrate of this build: the older ledger has no class column.
      expect((await checkPgLedger(sql, [], L)).unknown).toEqual([{ name: A.name, class: null }])
      expect(await migratePg(sql, [A, B], { level: L })).toEqual([B.name])
      const rows = await sql.unsafe<{ name: string; class: string | null }[]>(
        'SELECT name, class FROM drizzle.__drizzle_migrations ORDER BY id',
      )
      expect(rows.map((row) => [row.name, row.class])).toEqual([
        [A.name, null],
        [B.name, 'expand'],
      ])
    })

    it('a migration blocked by a lock live traffic holds exits with the lock-timeout code within the timeout, applying nothing', async () => {
      const { url, sql } = await fresh()
      await migratePg(sql, [A])
      // Live traffic: a transaction that read table a and has not ended holds ACCESS SHARE,
      // which the ALTER TABLE's ACCESS EXCLUSIVE waits for.
      const live = connect(url)
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let reading: () => void = () => {}
      const read = new Promise<void>((resolve) => {
        reading = resolve
      })
      const traffic = live.begin(async (tx) => {
        await tx.unsafe('SELECT count(*) FROM a')
        reading()
        await held
      })
      await read
      const alter = migration('20270104000000_alter', 'ALTER TABLE a ADD COLUMN note text;')
      const lines: string[] = []
      const io = {
        out: (line: string) => lines.push(line),
        err: (line: string) => lines.push(line),
      }
      const started = performance.now()
      const code = await pgMigrateCommand(['--database', url, '--lock-timeout', '500ms'], io, [
        A,
        alter,
      ])
      const elapsed = performance.now() - started
      release()
      await traffic
      expect(code).toBe(MIGRATE_EXIT_LOCK_TIMEOUT)
      expect(elapsed).toBeLessThan(5_000)
      expect(lines.join('\n')).toMatch(/waited more than 500 ms for a lock held by live traffic/)
      // Nothing applied: the column is absent and the ledger is as it was.
      expect(await ledger(sql)).toEqual([A.name])
      const [column] = await sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'a' AND column_name = 'note'",
      )
      expect(column?.n).toBe(0)
      // The thrown error, for a caller of the function.
      const again = live.begin(async (tx) => {
        await tx.unsafe('SELECT count(*) FROM a')
        await expect(migratePg(sql, [A, alter], { lockTimeoutMs: 200 })).rejects.toBeInstanceOf(
          PgMigrationLockTimeout,
        )
      })
      await again
      // With the lock gone it applies.
      expect(await migratePg(sql, [A, alter])).toEqual([alter.name])
    })
  })

  it('uses the migration statement timeout even when the hosted write budget is shorter', async () => {
    const { url, sql } = await fresh()
    const longer = migration(
      '20270104000000_long',
      "CREATE TABLE settings_seen AS SELECT current_setting('statement_timeout') AS value FROM pg_sleep(0.1)",
    )
    const lines: string[] = []
    const record = (line: string) => lines.push(line)
    vi.stubEnv('PODIUM_WRITE_BUDGET_MS', '20')
    try {
      const code = await pgMigrateCommand(
        ['--database', url, '--statement-timeout', '2s'],
        {
          out: record,
          err: record,
        },
        [longer],
      )
      expect(code, lines.join('\n')).toBe(0)
      const [seen] = await sql.unsafe('SELECT value FROM settings_seen')
      expect(seen?.value).toBe('2s')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('serialises two migrators on one fresh database without an error', async () => {
    const { url } = await fresh()
    const first = connect(url)
    const second = connect(url)
    const runs = await Promise.all([migratePg(first), migratePg(second)])
    // One of them applied the chain; the other waited on the ledger lock, then found it done.
    expect(runs.map((names) => names.length).sort()).toEqual([0, PG_MIGRATIONS.length])
    expect(await ledger(first)).toEqual(PG_MIGRATIONS.map((m) => m.name))
  })

  it('serialises two migrators on a migrated database with something pending', async () => {
    const { url, sql } = await fresh()
    await migratePg(sql, [A])
    const runs = await Promise.all([
      migratePg(connect(url), [A, B, C]),
      migratePg(connect(url), [A, B, C]),
    ])
    expect(runs.map((names) => names.join(',')).sort()).toEqual(['', `${B.name},${C.name}`])
    expect(await ledger(sql)).toEqual([A.name, B.name, C.name])
  })

  it('checks the ledger at boot: refuses a database behind the build, serves a current one', async () => {
    const { url, sql } = await fresh()
    // No ledger at all: a database nobody migrated.
    await expect(checkPgLedger(sql, [A])).rejects.toMatchObject({
      reason: 'behind-build',
      migrations: [A.name],
    })
    await migratePg(sql, [A])
    await expect(checkPgLedger(sql, [A, B])).rejects.toThrow(
      /behind this build: 1 migration\(s\) not applied \(20270102000000_b\)/,
    )
    expect(await checkPgLedger(sql, [A])).toEqual({ applied: 1, unknown: [], floor: 0 })
    // The boot entry checks by default and migrates only when asked.
    await expect(preparePgStoreSchema(url, { migrations: [A, B] })).rejects.toMatchObject({
      reason: 'behind-build',
    })
    expect(await tables(sql)).toEqual(['a'])
    expect(await preparePgStoreSchema(url, { migrations: [A, B], migrateAtBoot: true })).toEqual([
      B.name,
    ])
    expect(await preparePgStoreSchema(url, { migrations: [A, B] })).toEqual([])
  })

  it('warns and applies a late migration, refuses a late rewrite', async () => {
    const { sql } = await fresh()
    await migratePg(sql, [A, C])
    const rewrite = migration(B.name, `${REWRITE_MARK}\nCREATE TABLE b AS SELECT * FROM a;`)
    await expect(migratePg(sql, [A, rewrite, C])).rejects.toMatchObject({
      reason: 'out-of-order-rewrite',
      migrations: [B.name],
    })
    expect(await tables(sql)).toEqual(['a', 'c'])
    expect(await migratePg(sql, [A, B, C])).toEqual([B.name])
    expect(await ledger(sql)).toEqual([A.name, C.name, B.name])
  })

  it('applies a batch atomically: one failing statement leaves the database as it was', async () => {
    const { sql } = await fresh()
    await migratePg(sql, [A])
    const broken = migration(
      C.name,
      'CREATE TABLE c (id bigint PRIMARY KEY);--> statement-breakpoint\nINSERT INTO missing VALUES (1);',
    )
    await expect(migratePg(sql, [A, B, broken])).rejects.toThrow(/missing/)
    expect(await tables(sql)).toEqual(['a'])
    expect(await ledger(sql)).toEqual([A.name])
  })

  it('runs as `podium server migrate`, which never prints the URL', async () => {
    const { url } = await fresh()
    const lines: string[] = []
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) }
    expect(await pgMigrateCommand(['--database', url, '--check'], io, [A])).toBe(1)
    expect(await pgMigrateCommand([`--database=${url}`], io, [A])).toBe(0)
    expect(await pgMigrateCommand(['--database', url], io, [A])).toBe(0)
    expect(await pgMigrateCommand(['--database', url, '--check'], io, [A])).toBe(0)
    expect(lines).toEqual([
      expect.stringMatching(/^podium server migrate: the database is behind this build/),
      `applied 1 migration(s): ${A.name}`,
      'the database is current: nothing to apply.',
      'the database is current: 1 migration(s) applied.',
    ])
    expect(lines.join('\n')).not.toContain(new URL(url).password)
  })
})
