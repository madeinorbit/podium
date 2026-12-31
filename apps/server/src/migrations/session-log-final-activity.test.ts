/**
 * THE LOGGED SESSION RECORDS CAN BE READ AGAIN, ON BOTH CHAINS (POD-9552). A device that catches up
 * from before the final values existed gets the change log's old records. Without the last activity
 * a client refuses the whole answer, so the migration writes it into each. The same for the task
 * records in a stage that was removed: they get the one the tasks got.
 */
import { FeedChange } from '@podium/protocol'
import { reportLifecycleProgress } from '@podium/runtime/lifecycle-channel'
import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { describe, expect, it, vi } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'
import { PG_MIGRATIONS } from './pg/manifest.generated'

vi.mock('@podium/runtime/lifecycle-channel', () => ({ reportLifecycleProgress: vi.fn() }))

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

  // SQLite does the session records in parts, so that no single statement keeps an update silent.
  describe('the parts of the session records', () => {
    const cut = cutOf(DRIZZLE_MIGRATIONS, 'session-log-final-activity')
    const parts = DRIZZLE_MIGRATIONS[cut]!.sql.split('--> statement-breakpoint')
    const RANGE = /rowid >= .*\n {2}AND rowid < .*\n {2}AND /
    /** The one statement the parts stand for. */
    const whole = parts[0]!.replace(RANGE, '')
    const open = () => {
      const db = openDatabase(':memory:')
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
      return db
    }
    const span = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, n) => from + n)

    it('are one statement but for their range, and read only that', () => {
      expect(parts).toHaveLength(16)
      for (const part of parts) {
        expect(part).toMatch(RANGE)
        expect(part.slice(part.indexOf('UPDATE')).replace(RANGE, '').trim()).toBe(
          whole.slice(whole.indexOf('UPDATE')).trim(),
        )
      }
      const db = open()
      try {
        for (const part of parts) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN ${part}`).all() as { detail: string }[]
          expect(plan[0]!.detail).toBe(
            'SEARCH changes USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)',
          )
        }
      } finally {
        db.close()
      }
    })

    it.each([
      { name: 'an empty log', seqs: [] },
      { name: 'one record', seqs: [7] },
      { name: 'fewer records than parts', seqs: [3, 4, 90] },
      { name: 'a log without gaps', seqs: span(1, 333) },
      { name: 'a log with gaps', seqs: [...span(5, 40), 77, ...span(1_000, 1_100), 2_000_000_000] },
    ])('write what the one statement writes: $name', ({ seqs }) => {
      const [split, single] = [open(), open()]
      const read = (db: typeof split) =>
        db.prepare('SELECT rowid AS id, * FROM changes ORDER BY rowid').all() as {
          entity: string
          payload: string | null
        }[]
      try {
        for (const db of [split, single]) {
          const log = db.prepare(
            "INSERT INTO changes (rowid, workspace_id, seq, entity, entity_id, op, payload, event_time) VALUES (?, 'ws-a', ?, ?, 's', ?, ?, 0)",
          )
          seqs.forEach((seq, n) => {
            const row = ROWS[(n * 7) % ROWS.length]!
            log.run(seq, seq, row.entity, row.op, row.before && JSON.stringify(row.before))
          })
        }
        runDrizzleMigrations(split, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
        single.exec(whole)
        const rows = read(split)
        expect(rows).toEqual(read(single))
        expect(rows).toHaveLength(seqs.length)
        expect(
          rows.every(
            (r) => r.entity !== 'session' || !r.payload || readable(JSON.parse(r.payload)),
          ),
        ).toBe(true)
      } finally {
        split.close()
        single.close()
      }
    })

    it('report to the supervisor before each', () => {
      const db = open()
      try {
        vi.mocked(reportLifecycleProgress).mockClear()
        runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
        // The parts, the ledger's row and the commit.
        expect(vi.mocked(reportLifecycleProgress).mock.calls.map(([stage]) => stage)).toEqual([
          ...span(1, 17).map((n) => `migration data ${n}`),
          'migration commit',
          'migrations committed',
        ])
      } finally {
        db.close()
      }
    })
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
