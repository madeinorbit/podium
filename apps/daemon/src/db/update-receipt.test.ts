/**
 * THE DAEMON'S MIGRATIONS ARE IN THE UPDATE'S RECEIPT (POD-9188). The supervisor that decides
 * about a rollback is another process, and an older version: it reads the receipt file only, and
 * must refuse to put back a daemon that cannot open this database.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import {
  MACHINE_UPDATE_GRANT_ENV,
  readAppliedUpdateMigrations,
} from '@podium/runtime/machine-update'
import { readDaemonAppliedMigrations } from '@podium/runtime/migration-ledger'
import { rollbackDecision } from '@podium/runtime/parent-supervisor'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabasePath, openDaemonDatabase, openDaemonDatabaseAtStart } from '.'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'

const GRANT = 'grant/with a separator'
const NEXT = {
  name: '29990101000000_next',
  sql: 'CREATE TABLE `next` (`id` text PRIMARY KEY);\n',
}
const cleanups: (() => void)[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function machine(): { state: string; runtime: string; guard: InstanceGuardHandle } {
  const state = mkdtempSync(join(tmpdir(), 'daemon-receipt-'))
  cleanups.push(() => rmSync(state, { recursive: true, force: true }))
  vi.stubEnv('PODIUM_STATE_DIR', state)
  vi.stubEnv(MACHINE_UPDATE_GRANT_ENV, GRANT)
  const guard = acquireStateRootLock({
    stateDir: mkdtempSync(join(state, 'guard-')),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return { state, runtime: join(state, 'runtime'), guard }
}

const ids = (runtime: string) => readAppliedUpdateMigrations(runtime, GRANT).map((m) => m.id)
const decision = (runtime: string) =>
  rollbackDecision({
    crashLoop: true,
    oldBundlePresent: true,
    appliedMigrations: readAppliedUpdateMigrations(runtime, GRANT),
  }).action

describe("the daemon's migrations in the update receipt", () => {
  it('refuses the rollback after a migration, and allows it when there was none', () => {
    const { runtime, guard } = machine()
    openDaemonDatabase({ dir: runtime, guard }).close()
    openDaemonDatabaseAtStart({ dir: runtime, guard }).close()
    expect(decision(runtime)).toBe('rollback')
    openDaemonDatabaseAtStart({
      dir: runtime,
      guard,
      migrations: [...DAEMON_MIGRATIONS, NEXT],
    }).close()
    expect(ids(runtime)).toEqual([NEXT.name])
    expect(decision(runtime)).toBe('unavailable')
  })

  it('still refuses it when the daemon was killed between its COMMIT and the receipt', () => {
    const { runtime, state } = machine()
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=@podium/source',
        join(import.meta.dirname, 'fixtures', 'killed-after-migrating.ts'),
        runtime,
        join(state, 'child-guard'),
        randomUUID(),
      ],
      { env: process.env, encoding: 'utf8' },
    )
    expect(child.signal, child.stderr).toBe('SIGKILL')
    const names = DAEMON_MIGRATIONS.map((m) => m.name).sort()
    expect(readDaemonAppliedMigrations(daemonDatabasePath(runtime))?.sort()).toEqual(names)
    expect(ids(runtime).sort()).toEqual(names)
    expect(decision(runtime)).toBe('unavailable')
  })

  it('allows the rollback when the migration failed: nothing was applied', () => {
    const { runtime, guard } = machine()
    openDaemonDatabase({ dir: runtime, guard }).close()
    expect(() =>
      openDaemonDatabaseAtStart({
        dir: runtime,
        guard,
        migrations: [...DAEMON_MIGRATIONS, { ...NEXT, sql: 'CREATE NONSENSE;' }],
      }),
    ).toThrow()
    expect(decision(runtime)).toBe('rollback')
  })

  it('migrates nothing when the intent cannot be written', () => {
    const { runtime, guard } = machine()
    openDaemonDatabase({ dir: runtime, guard }).close()
    const before = readDaemonAppliedMigrations(daemonDatabasePath(runtime))
    // A file where the receipts' directory belongs.
    writeFileSync(join(runtime, 'machine-update-migrations'), '')
    expect(() =>
      openDaemonDatabaseAtStart({ dir: runtime, guard, migrations: [...DAEMON_MIGRATIONS, NEXT] }),
    ).toThrow()
    expect(readDaemonAppliedMigrations(daemonDatabasePath(runtime))).toEqual(before)
  })

  it('writes no receipt outside an update', () => {
    const { runtime, guard } = machine()
    vi.stubEnv(MACHINE_UPDATE_GRANT_ENV, undefined)
    openDaemonDatabaseAtStart({ dir: runtime, guard }).close()
    expect(ids(runtime)).toEqual([])
  })
})
