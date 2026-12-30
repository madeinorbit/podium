/**
 * THE FINAL VALUES' MIGRATION, ON BOTH CHAINS (POD-9451). One session per old phase gets the final
 * values its row says, whether a session asks the user follows them, and every workspace that has a
 * feed loads its sessions again. The last case times it over 10,000 sessions.
 */
import type { AgentRuntimeState } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'
import { PG_MIGRATIONS } from './pg/manifest.generated'
import { SCHEMA_LEVEL } from './schema-window'

/** The schema level of the build before this release: one below this build's. */
const LEVEL_BEFORE = SCHEMA_LEVEL - 1
const LAST_ACTIVE = '2026-12-01T10:00:00.000Z'
const SINCE = '2026-12-01T09:00:00.000Z'
const need = { kind: 'permission', summary: 'Run "the tests"?', ask: { toolName: 'Bash' } } as const
const error = { class: 'rate_limit', retryable: false, detail: 'Usage limit reached' } as const

const state = (
  phase: AgentRuntimeState['phase'],
  more: Partial<AgentRuntimeState> = {},
): AgentRuntimeState => ({ phase, since: SINCE, nativeSubagentCount: 0, ...more })

interface Case {
  readonly state: AgentRuntimeState | null
  readonly final: object | null
  readonly archived?: true
  readonly deleted?: true
  readonly offer?: true
  readonly asks: boolean
}

/** One per old phase, and the rows whose flag does not follow the state alone. */
const CASES: Readonly<Record<string, Case>> = {
  none: { state: null, final: null, asks: false },
  unknown: { state: state('unknown'), final: null, asks: false },
  working: { state: state('working'), final: null, asks: false },
  compacting: { state: state('compacting'), final: null, asks: false },
  ended: { state: state('ended'), final: null, asks: false },
  idle: { state: state('idle', { idle: { kind: 'done' } }), final: null, asks: false },
  question: { state: state('idle', { idle: { kind: 'question' } }), final: null, asks: false },
  approval: { state: state('idle', { idle: { kind: 'approval' } }), final: null, asks: false },
  needs_user: {
    state: state('needs_user', { need }),
    final: { state: 'blocked', since: SINCE, need },
    asks: true,
  },
  'needs_user-bare': {
    state: state('needs_user'),
    final: { state: 'blocked', since: SINCE },
    asks: true,
  },
  errored: {
    state: state('errored', { error }),
    final: { state: 'error', since: SINCE, error },
    asks: true,
  },
  archived: {
    state: state('errored', { error }),
    final: { state: 'error', since: SINCE, error },
    archived: true,
    asks: false,
  },
  deleted: {
    state: state('needs_user'),
    final: { state: 'blocked', since: SINCE },
    deleted: true,
    asks: false,
  },
  offered: { state: state('idle'), final: null, offer: true, asks: true },
}
// A generated workspace, including content in requests, errors and offers. The
// previous build has already sent one session record of about 2 KB per row.
const SIZE = 10_000
function sample(n: number) {
  const id = `s-${n}`
  const detail = `Session ${n}\n${'Check the generated example before proceeding. '.repeat(38)}`
  const offered = n % 10 === 0
  const agentState = offered
    ? state('idle', { idle: { kind: 'done' } })
    : n % 10 === 1
      ? state('errored', { error: { ...error, detail: detail.slice(0, 960) } })
      : state('needs_user', { need: { ...need, ask: { ...need.ask, detail } } })
  const offer = offered ? { message: detail, actions: [], createdAt: SINCE } : undefined
  return {
    id,
    seq: n + 1,
    row: { state: agentState, final: null, asks: true },
    payload: {
      sessionId: id,
      agentKind: 'codex',
      cwd: '/p',
      title: 't',
      origin: { kind: 'spawn' },
      status: 'exited',
      machineId: 'm',
      ownerUserId: 'u-owner',
      createdAt: SINCE,
      lastActiveAt: LAST_ACTIVE,
      agentState,
      offer,
    },
  }
}

function checkSample(engine: string, ms: number, stats: Record<string, unknown> | undefined) {
  process.stdout.write(
    `final values migration, ${engine}, ${SIZE} sessions: ${ms} ms ${JSON.stringify(stats)}\n`,
  )
  expect(stats).toMatchObject({ rows: SIZE, final: 9000, offers: 1000, changes: SIZE })
  expect(Number(stats?.bytes) / SIZE).toBeGreaterThan(1900)
  expect(ms).toBeLessThan(10_000)
}

const IDS = Object.keys(CASES).sort()

const WANT = IDS.map((id) => ({
  id,
  activity: LAST_ACTIVE,
  turn: LAST_ACTIVE,
  final: CASES[id]!.final,
  prompt: false,
  asks: CASES[id]!.asks,
}))
/** `ws-new` had no session generation yet; `ws-none` has no feed. */
const GENERATIONS = [
  { workspace_id: 'ws-a', kind: 'issueProjection', generation: 4 },
  { workspace_id: 'ws-a', kind: 'session', generation: 8 },
  { workspace_id: 'ws-new', kind: 'session', generation: 1 },
]
const FEEDS = ['ws-a', 'ws-new']

const named = (chain: readonly { readonly name: string }[]) => {
  const index = chain.findIndex((m) => m.name.endsWith('_session-final-values'))
  if (index <= 0) throw new Error('the final values migration is missing')
  return index
}

describe('the final values migration', () => {
  const sqlite = () => {
    const cut = named(DRIZZLE_MIGRATIONS)
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
    db.prepare(
      "INSERT INTO users (workspace_id, id, display_name, role, created_at) VALUES ('ws-a', 'u-owner', 'Owner', 'admin', ?)",
    ).run(SINCE)
    const insert = db.prepare(
      `INSERT INTO sessions (workspace_id, id, agent_kind, cwd, title, origin_kind, status, durable_label,
         created_at, last_active_at, machine_id, owner_user_id, agent_state_json, archived, deleted_at)
       VALUES ('ws-a', ?, 'codex', '/p', 't', 'spawn', 'exited', ?, ?, ?, 'm', 'u-owner', ?, ?, ?)`,
    )
    return {
      db,
      plant: (id: string, c: Case) =>
        insert.run(
          id,
          `l-${id}`,
          SINCE,
          LAST_ACTIVE,
          c.state && JSON.stringify(c.state),
          c.archived ? 1 : 0,
          c.deleted ? LAST_ACTIVE : null,
        ),
      migrate: () => runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1)),
    }
  }

  it('fills SQLite rows from what they hold and raises the session generation (6)', () => {
    const { db, plant, migrate } = sqlite()
    try {
      for (const [id, c] of Object.entries(CASES)) {
        plant(id, c)
        if (c.offer)
          db.prepare(
            "INSERT INTO offers (workspace_id, session_id, message, actions, created_at) VALUES ('ws-a', ?, 'Ready', '[]', ?)",
          ).run(id, SINCE)
      }
      db.exec('DELETE FROM sync_kind')
      db.exec('DELETE FROM sync_feed')
      for (const ws of FEEDS)
        db.prepare(
          'INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) VALUES (?, ?, 1, 0, 0, 0)',
        ).run(ws, `feed-${ws}`)
      const kind = db.prepare(
        'INSERT INTO sync_kind (workspace_id, kind, generation) VALUES (?, ?, ?)',
      )
      kind.run('ws-a', 'session', 7)
      kind.run('ws-a', 'issueProjection', 4)

      expect(migrate()).toHaveLength(1)

      const rows = db
        .prepare(
          `SELECT id, final_activity_at AS activity, final_turn_finished_at AS turn,
             final_state_json AS final, starts_with_prompt AS prompt, asks_user AS asks
           FROM sessions ORDER BY id`,
        )
        .all() as { final: string | null; prompt: number; asks: number }[]
      expect(
        rows.map((row) => ({
          ...row,
          final: row.final === null ? null : JSON.parse(row.final),
          prompt: row.prompt === 1,
          asks: row.asks === 1,
        })),
      ).toEqual(WANT)
      expect(
        db
          .prepare(
            'SELECT workspace_id, kind, generation FROM sync_kind ORDER BY workspace_id, kind',
          )
          .all(),
      ).toEqual(GENERATIONS)
    } finally {
      db.close()
    }
  })

  // During a roll, and after a rollback, the build before this release runs on the migrated
  // database: it stores the running state and time in their old columns and knows no final value.
  // Its flag of who asks the user stays where it was until the next release fills the rows again.
  it('leaves a SQLite database the build before it still writes and reads (POD-9453)', () => {
    const { db, plant } = sqlite()
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
      plant('old-build', { state: state('working'), final: null, asks: false })
      db.prepare(
        "UPDATE sessions SET status = 'hibernated', agent_state_json = ?, last_active_at = ? WHERE workspace_id = 'ws-a' AND id = 'old-build'",
      ).run(JSON.stringify(state('needs_user', { need })), SINCE)
      expect(
        db
          .prepare(
            'SELECT status, last_active_at AS at, agent_state_json AS state, final_state_json AS final, asks_user AS asks FROM sessions',
          )
          .get(),
      ).toEqual({
        status: 'hibernated',
        at: SINCE,
        state: JSON.stringify(state('needs_user', { need })),
        final: null,
        asks: 0,
      })
      expect(db.prepare('SELECT floor FROM schema_floor').get()).toEqual({ floor: LEVEL_BEFORE })
    } finally {
      db.close()
    }
  })

  it('takes a moment for 10,000 sessions on SQLite (7)', () => {
    const { db, plant, migrate } = sqlite()
    try {
      const offer = db.prepare(
        "INSERT INTO offers (workspace_id, session_id, message, actions, created_at) VALUES ('ws-a', ?, ?, '[]', ?)",
      )
      const log = db.prepare(
        "INSERT INTO changes (workspace_id, seq, entity, entity_id, op, payload, event_time) VALUES ('ws-a', ?, 'session', ?, 'upsert', ?, ?)",
      )
      db.exec('BEGIN')
      db.prepare(
        "INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) VALUES ('ws-a', 'feed-a', 1, 0, ?, 0)",
      ).run(SIZE)
      for (let n = 0; n < SIZE; n++) {
        const { id, seq, row, payload } = sample(n)
        plant(id, row)
        if (payload.offer) offer.run(id, payload.offer.message, SINCE)
        log.run(seq, id, JSON.stringify(payload), Date.parse(LAST_ACTIVE))
      }
      db.exec('COMMIT')
      const from = performance.now()
      migrate()
      const ms = Math.round(performance.now() - from)
      const stats = db
        .prepare(`SELECT count(*) AS rows, count(final_state_json) AS final,
        (SELECT count(*) FROM offers) AS offers, (SELECT count(*) FROM changes) AS changes,
        (SELECT sum(length(CAST(payload AS BLOB))) FROM changes) AS bytes
        FROM sessions WHERE asks_user = 1 AND final_activity_at = last_active_at`)
        .get()
      checkSample('SQLite', ms, stats as Record<string, unknown>)
    } finally {
      db.close()
    }
  })

  describe.runIf(testStoreEngine() === 'pg')('on Postgres', () => {
    const withPg = async (
      work: (rig: {
        client: postgres.Sql
        plant: (rows: readonly (readonly [string, Case])[]) => Promise<void>
        migrate: () => Promise<readonly string[]>
      }) => Promise<void>,
    ) => {
      const cut = named(PG_MIGRATIONS)
      const { url } = await emptyPgTestDatabase('test')
      const client = postgres(url, { max: 1, onnotice: () => {} })
      try {
        await migratePg(client, PG_MIGRATIONS.slice(0, cut))
        await client`INSERT INTO users (workspace_id, id, display_name, role, created_at)
          VALUES ('ws-a', 'u-owner', 'Owner', 'admin', ${SINCE})`
        await work({
          client,
          plant: async (rows) => {
            await client`INSERT INTO sessions ${client(
              rows.map(([id, c]) => ({
                workspace_id: 'ws-a',
                id,
                agent_kind: 'codex',
                cwd: '/p',
                title: 't',
                origin_kind: 'spawn',
                status: 'exited',
                durable_label: `l-${id}`,
                created_at: SINCE,
                last_active_at: LAST_ACTIVE,
                machine_id: 'm',
                owner_user_id: 'u-owner',
                agent_state_json: c.state === null ? null : client.json(c.state as never),
                archived: c.archived === true,
                deleted_at: c.deleted ? LAST_ACTIVE : null,
              })),
            )}`
          },
          migrate: () => migratePg(client, PG_MIGRATIONS.slice(0, cut + 1)),
        })
      } finally {
        await client.end({ timeout: 5 })
      }
    }

    it('fills the rows from what they hold and raises the session generation (6)', async () => {
      await withPg(async ({ client, plant, migrate }) => {
        await plant(Object.entries(CASES))
        await client`INSERT INTO offers (workspace_id, session_id, message, actions, created_at)
          VALUES ('ws-a', 'offered', 'Ready', '[]', ${SINCE})`
        await client`DELETE FROM sync_kind`
        await client`DELETE FROM sync_feed`
        for (const ws of FEEDS)
          await client`INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq)
            VALUES (${ws}, ${`feed-${ws}`}, 1, 0, 0, 0)`
        await client`INSERT INTO sync_kind (workspace_id, kind, generation)
          VALUES ('ws-a', 'session', 7), ('ws-a', 'issueProjection', 4)`

        expect(await migrate()).toHaveLength(1)

        const rows = await client<
          { activity: Date; turn: Date; final: object | null }[]
        >`SELECT id, final_activity_at AS activity, final_turn_finished_at AS turn,
            final_state_json AS final, starts_with_prompt AS prompt, asks_user AS asks
          FROM sessions ORDER BY id COLLATE "C"`
        expect(
          rows.map((row) => ({
            ...row,
            activity: row.activity.toISOString(),
            turn: row.turn.toISOString(),
          })),
        ).toEqual(WANT)
        const generations = await client<{ generation: unknown }[]>`
          SELECT workspace_id, kind, generation FROM sync_kind ORDER BY workspace_id, kind`
        expect(generations.map((row) => ({ ...row, generation: Number(row.generation) }))).toEqual(
          GENERATIONS,
        )
      })
    })

    it('leaves a database the build before it still writes and reads (POD-9453)', async () => {
      await withPg(async ({ client, plant }) => {
        await migratePg(client, PG_MIGRATIONS)
        await plant([['old-build', { state: state('working'), final: null, asks: false }]])
        // On Postgres that build's own statement sets the flag, by its rule.
        await client`UPDATE sessions SET status = 'hibernated', last_active_at = ${SINCE},
            agent_state_json = ${client.json(state('needs_user', { need }) as never)}, asks_user = true
          WHERE workspace_id = 'ws-a' AND id = 'old-build'`
        const [row] = await client`SELECT status, agent_state_json AS state,
            final_state_json AS final, asks_user AS asks FROM sessions`
        expect(row).toEqual({
          status: 'hibernated',
          state: state('needs_user', { need }),
          final: null,
          asks: true,
        })
        const [floor] = await client`SELECT floor FROM schema_floor`
        expect(Number(floor?.floor)).toBe(LEVEL_BEFORE)
      })
    })

    it('takes a moment for 10,000 sessions (7)', async () => {
      await withPg(async ({ client, plant, migrate }) => {
        await client`INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq)
          VALUES ('ws-a', 'feed-a', 1, 0, ${SIZE}, 0)`
        for (let start = 0; start < SIZE; start += 500) {
          const batch = Array.from({ length: 500 }, (_, n) => sample(start + n))
          await plant(batch.map(({ id, row }) => [id, row]))
          await client`INSERT INTO offers ${client(
            batch.flatMap(({ id, payload }) =>
              payload.offer
                ? [
                    {
                      workspace_id: 'ws-a',
                      session_id: id,
                      message: payload.offer.message,
                      actions: client.json([]),
                      created_at: SINCE,
                    },
                  ]
                : [],
            ),
          )}`
          await client`INSERT INTO changes ${client(
            batch.map(({ id, seq, payload }) => ({
              workspace_id: 'ws-a',
              seq,
              entity: 'session',
              entity_id: id,
              op: 'upsert',
              payload: client.json(payload as never),
              event_time: Date.parse(LAST_ACTIVE),
            })),
          )}`
        }
        const from = performance.now()
        await migrate()
        const ms = Math.round(performance.now() - from)
        const [stats] =
          await client`SELECT count(*)::int AS rows, count(final_state_json)::int AS final,
          (SELECT count(*)::int FROM offers) AS offers, (SELECT count(*)::int FROM changes) AS changes,
          (SELECT sum(octet_length(payload::text))::int FROM changes) AS bytes
          FROM sessions WHERE asks_user AND final_activity_at = last_active_at`
        checkSample('Postgres', ms, stats)
      })
    })
  })
})
