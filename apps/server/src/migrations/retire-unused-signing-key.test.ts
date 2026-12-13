import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'
import { PG_MIGRATIONS } from './pg/manifest.generated'

const KEY = 'liveGrants.signingKeys'
const KEEP = [
  { key: 'identity.signingSecret', value: 'keep-identity', updated_at: '2026-12-01T00:00:00.000Z' },
  { key: 'sessionTools.tokenKey', value: 'keep-tools', updated_at: '2026-12-02T00:00:00.000Z' },
]

function removal() {
  const index = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_retire-unused-signing-key'))
  const migration = DRIZZLE_MIGRATIONS[index]
  if (index <= 0 || !migration) throw new Error('signing key removal migration missing')
  return { index, migration }
}

describe('SQLite install signing key retirement', () => {
  it.each([
    true,
    false,
  ])('removes only the unused key, present=%s, once across upgrades', (present) => {
    const { index, migration } = removal()
    const chain = DRIZZLE_MIGRATIONS.slice(0, index + 1)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, chain.slice(0, index))
      const insert = db.prepare(
        'INSERT INTO server_secrets (key, value, updated_at) VALUES (?, ?, ?)',
      )
      for (const row of KEEP) insert.run(row.key, row.value, row.updated_at)
      if (present) insert.run(KEY, 'obsolete-private-key', '2026-12-03T00:00:00.000Z')

      expect(runDrizzleMigrations(db, chain)).toEqual([migration.name])
      expect(
        db.prepare('SELECT key, value, updated_at FROM server_secrets ORDER BY key').all(),
      ).toEqual(KEEP)
      expect(runDrizzleMigrations(db, chain)).toEqual([])
      expect(db.prepare('SELECT value FROM server_secrets WHERE key = ?').get(KEY)).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe.skipIf(testStoreEngine() !== 'pg')('Postgres signing key retirement', () => {
  // The shipped Postgres chain is an unfrozen, fresh baseline: no hosted database has
  // an old key. Apply the portable cleanup as a tail to prove its upgrade semantics too.
  it.each([
    true,
    false,
  ])('removes only the unused key, present=%s, once across upgrades', async (present) => {
    const { migration } = removal()
    const { url } = await emptyPgTestDatabase('test')
    const client = postgres(url, { max: 1, onnotice: () => {} })
    try {
      await migratePg(client)
      for (const row of KEEP) {
        await client`INSERT INTO server_secrets (key, value, updated_at)
          VALUES (${row.key}, ${row.value}, ${row.updated_at})`
      }
      if (present) {
        await client`INSERT INTO server_secrets (key, value, updated_at)
          VALUES (${KEY}, 'obsolete-private-key', '2026-12-03T00:00:00.000Z')`
      }
      const chain = [...PG_MIGRATIONS, migration]
      expect(await migratePg(client, chain)).toEqual([migration.name])
      const rows = await client<{ key: string; value: string; updated_at: Date }[]>`
        SELECT key, value, updated_at FROM server_secrets ORDER BY key`
      expect(rows.map((row) => ({ ...row, updated_at: row.updated_at.toISOString() }))).toEqual(
        KEEP,
      )
      expect(await migratePg(client, chain)).toEqual([])
      expect(await client`SELECT value FROM server_secrets WHERE key = ${KEY}`).toHaveLength(0)
    } finally {
      await client.end({ timeout: 5 })
    }
  })
})
