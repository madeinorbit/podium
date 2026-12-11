/**
 * THE UPDATE KEYS MOVE TO THE WORKSPACE (POD-8192).
 *
 * The update checkpoint (`updates.execution.v1`) and the last resolution of the fleet channel
 * (`machines.fleet-channel.v1`) were install keys of `meta`, one per database, so every
 * workspace of a hosted process read and overwrote the same rows. Each workspace's machines are
 * its own: the migration `workspace-update-keys` moves both rows to `workspace_meta` under the
 * one workspace of a self-hosted install, `local`, and deletes them from `meta`. Whether the
 * server can move (`machines.server-move.v1`) is the installation's and stays.
 *
 * The fixture is the real chain up to the migration with both keys, the install key that stays
 * and a key this build does not know in `meta`; then the migration runs through the real
 * migrator, and the store opened over the result reads the same fleet channel and targets.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { INSTALL_META_KEYS, WORKSPACE_META_KEYS } from '../store/workspace-manifest'
import { openTestStore } from '../test-support/open-test-store'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const MOVE = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_workspace-update-keys'))

const CHECKPOINT = JSON.stringify({
  format: 1,
  lastGrantAuthority: 3,
  targets: [
    [
      'edge',
      {
        version: '9.9.9',
        critical: false,
        artifacts: { headless: { delivery: 'feed', platforms: {} } },
      },
    ],
  ],
  withdrawnTargets: [],
  machines: [],
  grants: [],
  retiredGrants: [],
  rollouts: [],
})

const SEEDED: Record<string, string> = {
  'updates.execution.v1': CHECKPOINT,
  'machines.fleet-channel.v1': 'edge',
  'machines.server-move.v1': 'false',
  'some.future.key': 'kept',
}

type Row = Record<string, unknown>
const rowsOf = (db: SqlDatabase, query: string): Row[] => db.prepare(query).all() as Row[]

describe('the update keys move to the workspace', () => {
  let db: SqlDatabase
  let applied: readonly string[] = []

  beforeAll(() => {
    expect(MOVE, 'the migration is in the manifest').toBeGreaterThan(0)
    db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, MOVE))
    const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    for (const [key, value] of Object.entries(SEEDED)) put.run(key, value)
    applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, MOVE + 1))
  })
  afterAll(() => db.close())

  it('runs alone', () => {
    expect(applied).toEqual([DRIZZLE_MIGRATIONS[MOVE]?.name])
  })

  it("moves both rows to workspace_meta under 'local', with their values", () => {
    expect(
      rowsOf(
        db,
        "SELECT workspace_id, key, value FROM workspace_meta WHERE key IN ('updates.execution.v1', 'machines.fleet-channel.v1') ORDER BY key",
      ),
    ).toEqual([
      { workspace_id: 'local', key: 'machines.fleet-channel.v1', value: 'edge' },
      { workspace_id: 'local', key: 'updates.execution.v1', value: CHECKPOINT },
    ])
  })

  it('leaves the install key and the unknown key in meta, and neither update key', () => {
    const meta = new Map(
      rowsOf(db, 'SELECT key, value FROM meta').map((row) => [row.key, row.value]),
    )
    expect(meta.get('machines.server-move.v1')).toBe('false')
    expect(meta.get('some.future.key')).toBe('kept')
    expect(meta.has('updates.execution.v1')).toBe(false)
    expect(meta.has('machines.fleet-channel.v1')).toBe(false)
  })

  it('names the moved keys in the manifest as workspace keys, the server move as an install key', () => {
    const keys = (list: typeof INSTALL_META_KEYS) =>
      list.flatMap((p) => ('key' in p ? [p.key] : []))
    expect(keys(WORKSPACE_META_KEYS)).toEqual(
      expect.arrayContaining(['updates.execution.v1', 'machines.fleet-channel.v1']),
    )
    expect(keys(INSTALL_META_KEYS)).toContain('machines.server-move.v1')
    expect(keys(INSTALL_META_KEYS)).not.toContain('updates.execution.v1')
    expect(keys(INSTALL_META_KEYS)).not.toContain('machines.fleet-channel.v1')
  })
})

describe('the update keys move: what the machine records read', () => {
  it('reads the same fleet channel and targets after the move as before it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pod-8192-update-keys-'))
    try {
      const path = join(dir, 'podium.db')
      const db = openDatabase(path)
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, MOVE))
      const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      for (const [key, value] of Object.entries(SEEDED)) put.run(key, value)
      db.close()

      // The rest of the chain, the move included, runs at open.
      const store = await openTestStore(path)
      try {
        const context = await store.machines.recordContext.read()
        expect(context.fleetChannel).toBe('edge')
        expect([...context.targets]).toEqual([['edge', { version: '9.9.9' }]])
        expect(context.serverMoveAvailable).toBe(false)
        expect((await store.updateRecovery.read())?.lastGrantAuthority).toBe(3)
      } finally {
        await store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
