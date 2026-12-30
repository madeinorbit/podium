/**
 * THE LOGGED SESSION RECORDS CAN BE READ AGAIN, ON BOTH CHAINS (POD-9552). A device that catches up
 * from before the final values existed gets the change log's old records. Without the last activity
 * a client refuses the whole answer, so the migration writes it into each.
 */
import { FeedChange } from '@podium/protocol'
import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'
import { PG_MIGRATIONS } from './pg/manifest.generated'

const CREATED = '2026-12-01T09:00:00.000Z'
const ACTIVE = '2026-12-01T10:00:00.000Z'
const FINAL = '2026-12-02T10:00:00.000Z'

const session = (more: object) => ({
  sessionId: 's',
  agentKind: 'codex',
  title: 'Say "é 🦊"',
  cwd: '/p',
  status: 'exited',
  createdAt: CREATED,
  origin: { kind: 'spawn' },
  archived: false,
  machineId: 'm',
  ...more,
})

interface Logged {
  readonly entity: string
  readonly op: 'upsert' | 'remove'
  readonly before: object | null
  readonly after: object | null
}
const old = session({ lastActiveAt: ACTIVE })
const bare = session({})
const current = session({ finalActivityAt: FINAL })
const other = { issueId: 'i', lastActiveAt: ACTIVE }
const ROWS: readonly Logged[] = [
  { entity: 'session', op: 'upsert', before: old, after: { ...old, finalActivityAt: ACTIVE } },
  { entity: 'session', op: 'upsert', before: bare, after: { ...bare, finalActivityAt: CREATED } },
  { entity: 'session', op: 'upsert', before: current, after: current },
  { entity: 'session', op: 'remove', before: null, after: null },
  { entity: 'issueProjection', op: 'upsert', before: other, after: other },
]
const readable = (value: unknown) =>
  FeedChange.safeParse({ seq: 1, entity: 'session', entityId: 's', op: 'upsert', value }).success

const cutOf = (chain: readonly { readonly name: string }[]) => {
  const index = chain.findIndex((m) => m.name.endsWith('_session-log-final-activity'))
  if (index <= 0) throw new Error('the session log migration is missing')
  return index
}

describe('the session log migration', () => {
  it('starts from records a client refuses and ends with ones it reads', () => {
    expect([old, bare, current].map(readable)).toEqual([false, false, true])
    expect(ROWS.slice(0, 3).map((row) => readable(row.after))).toEqual([true, true, true])
  })

  it('writes the last activity into the old SQLite records alone', () => {
    const cut = cutOf(DRIZZLE_MIGRATIONS)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
      const log = db.prepare(
        "INSERT INTO changes (workspace_id, seq, entity, entity_id, op, payload, event_time) VALUES ('ws-a', ?, ?, 's', ?, ?, 0)",
      )
      ROWS.forEach((row, n) => {
        log.run(n + 1, row.entity, row.op, row.before && JSON.stringify(row.before))
      })
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
      const rows = db.prepare('SELECT payload FROM changes ORDER BY seq').all() as {
        payload: string | null
      }[]
      expect(rows.map((row) => row.payload && JSON.parse(row.payload))).toEqual(
        ROWS.map((row) => row.after),
      )
    } finally {
      db.close()
    }
  })

  it.runIf(testStoreEngine() === 'pg')(
    'writes the last activity into the old Postgres records alone',
    async () => {
      const cut = cutOf(PG_MIGRATIONS)
      const { url } = await emptyPgTestDatabase('test')
      const client = postgres(url, { max: 1, onnotice: () => {} })
      try {
        await migratePg(client, PG_MIGRATIONS.slice(0, cut))
        for (const [n, row] of ROWS.entries())
          await client`INSERT INTO changes (workspace_id, seq, entity, entity_id, op, payload, event_time)
            VALUES ('ws-a', ${n + 1}, ${row.entity}, 's', ${row.op},
              ${row.before === null ? null : client.json(row.before as never)}, 0)`
        expect(await migratePg(client, PG_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
        const rows = await client`SELECT payload FROM changes ORDER BY seq`
        expect(rows.map((row) => row.payload)).toEqual(ROWS.map((row) => row.after))
      } finally {
        await client.end({ timeout: 5 })
      }
    },
  )
})
