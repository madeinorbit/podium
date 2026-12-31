/**
 * THE LOGGED SESSION RECORDS CAN BE READ AGAIN, ON BOTH CHAINS (POD-9552). A device that catches up
 * from before the final values existed gets the change log's old records. Without the last activity
 * a client refuses the whole answer, so the migration writes it into each. The same for the task
 * records in a stage that was removed: they get the one the tasks got.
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
const task = (stage: string, more: object = {}) => ({ id: 'i', title: 't', stage, ...more })
const TASKS: readonly Logged[] = [
  { entity: 'issueProjection', op: 'upsert', before: task('shipping'), after: task('review') },
  {
    entity: 'issueProjection',
    op: 'upsert',
    before: task('done', { suggestedStage: 'verifying' }),
    after: task('done', { suggestedStage: 'review' }),
  },
  { entity: 'issueProjection', op: 'upsert', before: task('planning'), after: task('planning') },
  { entity: 'issueProjection', op: 'remove', before: null, after: null },
  { entity: 'issueGitState', op: 'upsert', before: task('shipping'), after: task('shipping') },
]
const CASES = [
  { name: 'session-log-final-activity', rows: ROWS },
  { name: 'task-log-removed-stage', rows: TASKS },
]
const readable = (value: unknown) =>
  FeedChange.safeParse({ seq: 1, entity: 'session', entityId: 's', op: 'upsert', value }).success

const cutOf = (chain: readonly { readonly name: string }[], name: string) => {
  const index = chain.findIndex((m) => m.name.endsWith(`_${name}`))
  if (index <= 0) throw new Error(`the migration ${name} is missing`)
  return index
}

describe('the migrations of logged records', () => {
  it('starts from records a client refuses and ends with ones it reads', () => {
    expect([old, bare, current].map(readable)).toEqual([false, false, true])
    expect(ROWS.slice(0, 3).map((row) => readable(row.after))).toEqual([true, true, true])
  })

  it.each(CASES)('$name rewrites the old SQLite records alone', ({ name, rows: logged }) => {
    const cut = cutOf(DRIZZLE_MIGRATIONS, name)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
      const log = db.prepare(
        "INSERT INTO changes (workspace_id, seq, entity, entity_id, op, payload, event_time) VALUES ('ws-a', ?, ?, 's', ?, ?, 0)",
      )
      logged.forEach((row, n) => {
        log.run(n + 1, row.entity, row.op, row.before && JSON.stringify(row.before))
      })
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
      const rows = db.prepare('SELECT payload FROM changes ORDER BY seq').all() as {
        payload: string | null
      }[]
      expect(rows.map((row) => row.payload && JSON.parse(row.payload))).toEqual(
        logged.map((row) => row.after),
      )
    } finally {
      db.close()
    }
  })

  describe.runIf(testStoreEngine() === 'pg')('on Postgres', () => {
    it.each(CASES)('$name rewrites the old records alone', async ({ name, rows: logged }) => {
      const cut = cutOf(PG_MIGRATIONS, name)
      const { url } = await emptyPgTestDatabase('test')
      const client = postgres(url, { max: 1, onnotice: () => {} })
      try {
        await migratePg(client, PG_MIGRATIONS.slice(0, cut))
        for (const [n, row] of logged.entries())
          await client`INSERT INTO changes (workspace_id, seq, entity, entity_id, op, payload, event_time)
            VALUES ('ws-a', ${n + 1}, ${row.entity}, 's', ${row.op},
              ${row.before === null ? null : client.json(row.before as never)}, 0)`
        expect(await migratePg(client, PG_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
        const rows = await client`SELECT payload FROM changes ORDER BY seq`
        expect(rows.map((row) => row.payload)).toEqual(logged.map((row) => row.after))
      } finally {
        await client.end({ timeout: 5 })
      }
    })
  })
})
