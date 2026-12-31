/** THE LAST MESSAGE A PERSON SENT TO A TASK, FILLED FROM THE STORED MESSAGES, ON BOTH CHAINS (POD-9612). */
import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'
import { PG_MIGRATIONS } from './pg/manifest.generated'

const day = (n: number) => `2026-12-0${n}T09:00:00.000Z`

/** Rows for the tables' required columns, each engine's own list. */
type Column = { name: string; type: string }
const filler = (type: string): unknown =>
  /int|numeric|real|double/i.test(type)
    ? 0
    : /timestamp/i.test(type)
      ? day(1)
      : /bool/i.test(type)
        ? false
        : /json/i.test(type)
          ? '{}'
          : 'x'
const filled = (required: readonly Column[], row: Record<string, unknown>) => ({
  ...Object.fromEntries(required.map((column) => [column.name, filler(column.type)])),
  ...row,
})

const message = (id: string, to: string, at: string, more: object = {}) => ({
  workspace_id: 'w',
  id,
  from_kind: 'operator',
  actor_kind: 'user',
  actor_id: 'me',
  to_kind: 'session',
  to_id: to,
  created_at: at,
  ...more,
})
const issue = (n: number) => ({
  workspace_id: 'w',
  id: `i${n}`,
  seq: n,
  stage: 'backlog',
  type: 'task',
  priority: 2,
})
const SEED: readonly (readonly [string, Record<string, unknown>])[] = [
  ['issues', issue(1)],
  ['issues', issue(2)],
  ['issues', issue(3)],
  ['sessions', { workspace_id: 'w', id: 's1', issue_id: 'i1' }],
  ['sessions', { workspace_id: 'w', id: 's2', issue_id: 'i2' }],
  ['sessions', { workspace_id: 'w', id: 'free', issue_id: null }],
  // My marker on the first task stays.
  ['issue_user_state', { workspace_id: 'w', user_id: 'me', issue_id: 'i1', read_at: day(1) }],
  ['messages', message('m1', 's1', day(2))],
  ['messages', message('m2', 's1', day(4))],
  ['messages', message('m3', 'free', day(9))],
  // An agent's and an assistant's sends do not count.
  ['messages', message('m4', 's2', day(5), { from_kind: 'agent', actor_kind: 'agent' })],
  ['messages', message('m5', 's2', day(6), { delegation_ref: 'connection' })],
  ['messages', message('m6', 'i3', day(3), { to_kind: 'issue' })],
  ['messages', message('m7', 's1', day(7), { actor_id: 'you' })],
]
const WANTED = [
  { user_id: 'me', issue_id: 'i1', read_at: day(1), last_sent_at: day(4) },
  { user_id: 'me', issue_id: 'i3', read_at: null, last_sent_at: day(3) },
  { user_id: 'you', issue_id: 'i1', read_at: null, last_sent_at: day(7) },
]
const cutOf = (chain: readonly { readonly name: string }[]) => {
  const index = chain.findIndex((m) => m.name.endsWith('_last-sent-at'))
  if (index <= 0) throw new Error('the last-sent migration is missing')
  return index
}

describe('the last-sent migration', () => {
  it('fills the time from my own messages on SQLite', () => {
    const cut = cutOf(DRIZZLE_MIGRATIONS)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
      db.exec('PRAGMA foreign_keys = OFF')
      for (const [table, row] of SEED) {
        const required = (
          db.prepare(`PRAGMA table_info(${table})`).all() as {
            name: string
            type: string
            notnull: number
            dflt_value: unknown
          }[]
        ).filter((column) => column.notnull && column.dflt_value === null)
        const full = filled(required, row)
        db.prepare(
          `INSERT INTO ${table} (${Object.keys(full).join(', ')}) VALUES (${Object.keys(full)
            .map(() => '?')
            .join(', ')})`,
        ).run(...(Object.values(full) as never[]))
      }
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
      expect(
        db
          .prepare(
            'SELECT user_id, issue_id, read_at, last_sent_at FROM issue_user_state ORDER BY user_id, issue_id',
          )
          .all(),
      ).toEqual(WANTED)
    } finally {
      db.close()
    }
  })

  it.runIf(testStoreEngine() === 'pg')('fills the same on Postgres', async () => {
    const cut = cutOf(PG_MIGRATIONS)
    const { url } = await emptyPgTestDatabase('test')
    const client = postgres(url, { max: 1, onnotice: () => {} })
    try {
      await migratePg(client, PG_MIGRATIONS.slice(0, cut))
      await client`SET session_replication_role = replica`
      for (const [table, row] of SEED) {
        const required = (await client`
          SELECT column_name AS name, data_type AS type FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ${table}
            AND is_nullable = 'NO' AND column_default IS NULL`) as unknown as Column[]
        await client`INSERT INTO ${client(table)} ${client(filled(required, row) as never)}`
      }
      expect(await migratePg(client, PG_MIGRATIONS.slice(0, cut + 1))).toHaveLength(1)
      const rows = await client`
        SELECT user_id, issue_id, read_at, last_sent_at FROM issue_user_state
        ORDER BY user_id, issue_id`
      const iso = (value: unknown) =>
        value === null ? null : new Date(value as string).toISOString()
      expect(
        rows.map((row) => ({
          ...row,
          read_at: iso(row.read_at),
          last_sent_at: iso(row.last_sent_at),
        })),
      ).toEqual(WANTED)
    } finally {
      await client.end({ timeout: 5 })
    }
  })
})
