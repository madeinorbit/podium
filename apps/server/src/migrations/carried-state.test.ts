/**
 * A STOPPED SESSION KEEPS ITS FLAG ACROSS A DIRECT UPGRADE (POD-9532), from the schemas 0.4.0 and
 * 0.3.1 shipped. 0.4.0 read the agent state from the runtime event checkpoint, then the observation
 * checkpoint, then the session row; 0.3.1 had the two checkpoints only. 0.5.0 reads the row only.
 */
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { carriedBefore } from './carried-state'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const AT = '2026-12-01T10:00:00.000Z'
const SINCE = '2026-12-01T09:00:00.000Z'
const READS_ROW_ONLY = '20261202022625_session-asks-user-row-only'

/** Migrations on main before 0.4.0's last one that landed after its tag: it ships without them. */
const AFTER_THE_TAG = new Set([
  '20261201194318_machine-setting-state',
  '20261201204125_machine-commands',
  READS_ROW_ONLY,
  '20261202180527_machine-reports',
  '20261202222348_session-title-locked',
  '20261203014636_machine-reports-parked-kind-order',
  '20261203032521_git-watch',
  '20261203040600_background-jobs',
])
const RELEASES = {
  '0.4.0': { last: '20261203084539_person-memory', scoped: true, rowState: true },
  '0.3.1': {
    last: '20261102142807_podium-events-kind-subject-id-index',
    scoped: false,
    rowState: false,
  },
} as const

const error = { class: 'rate_limit', retryable: true }
const need = { kind: 'permission', summary: 'Run the tests?' }
const errored = { phase: 'errored', since: SINCE, error }
const waiting = { phase: 'needs_user', since: SINCE, need }
const working = { phase: 'working', since: SINCE }
const failed = { state: 'error', since: SINCE, error }
const blocked = { state: 'blocked', since: SINCE, need }

interface Case {
  readonly row?: object
  readonly runtime?: object | string
  readonly observed?: object | string
  readonly archived?: true
  readonly final: object | null
  readonly asks: boolean
}
const CASES: Readonly<Record<string, Case>> = {
  'observed-error': { observed: errored, final: failed, asks: true },
  'observed-waiting': { observed: waiting, final: blocked, asks: true },
  'runtime-error': { runtime: errored, final: failed, asks: true },
  'runtime-before-observed': { runtime: working, observed: errored, final: null, asks: false },
  // A state of the row's own stays: a checkpoint may be out of date (POD-7682).
  'row-before-observed': { observed: errored, row: working, final: null, asks: false },
  'row-before-runtime': { runtime: working, row: waiting, final: blocked, asks: true },
  'row-alone': { row: waiting, final: blocked, asks: true },
  'unreadable-checkpoints': {
    runtime: 'null',
    observed: 'not json',
    row: errored,
    final: failed,
    asks: true,
  },
  archived: { observed: errored, archived: true, final: failed, asks: false },
  nothing: { final: null, asks: false },
}

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
  ).run(...(Object.values(row) as never[]))
}

const text = (value: object | string): string =>
  typeof value === 'string' ? value : JSON.stringify(value)

function released(version: keyof typeof RELEASES): SqlDatabase {
  const { last, scoped, rowState } = RELEASES[version]
  const cut = DRIZZLE_MIGRATIONS.findIndex((m) => m.name === last)
  expect(cut).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  runDrizzleMigrations(
    db,
    DRIZZLE_MIGRATIONS.slice(0, cut + 1).filter(
      (m) => version !== '0.4.0' || !AFTER_THE_TAG.has(m.name),
    ),
  )
  const workspace = scoped ? { workspace_id: 'local' } : {}
  const { id: owner } = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as {
    id: string
  }
  for (const [id, c] of Object.entries(CASES)) {
    insert(db, 'sessions', {
      ...workspace,
      id,
      owner_user_id: owner,
      agent_kind: 'codex',
      cwd: '/project',
      title: id,
      origin_kind: 'spawn',
      status: 'exited',
      durable_label: `podium-${id}`,
      created_at: AT,
      last_active_at: AT,
      machine_id: 'local',
      archived: c.archived ? 1 : 0,
      ...(rowState ? { agent_state_json: c.row ? text(c.row) : null } : {}),
    })
    if (c.runtime !== undefined)
      insert(db, 'runtime_event_checkpoints', {
        ...workspace,
        session_id: id,
        observer_generation: 1,
        cursor_json: '{}',
        turn_epoch: 1,
        updated_at: AT,
        turn_state_json: text(c.runtime),
      })
    if (c.observed !== undefined)
      insert(db, 'session_observation_checkpoints', {
        ...workspace,
        session_id: id,
        provider: 'codex',
        updated_at: AT,
        checkpoint_json:
          typeof c.observed === 'string' ? c.observed : JSON.stringify({ turnState: c.observed }),
      })
  }
  return db
}

/** What a case ends as. 0.3.1 kept no state in the row, so there the checkpoints alone count. */
const wanted = (version: keyof typeof RELEASES, id: string, c: Case) =>
  RELEASES[version].rowState ? { final: c.final, asks: c.asks } : (WITHOUT_ROW[id] ?? c)
const WITHOUT_ROW: Readonly<Record<string, { final: object | null; asks: boolean }>> = {
  'row-before-observed': { final: failed, asks: true },
  'row-before-runtime': { final: null, asks: false },
  'row-alone': { final: null, asks: false },
  'unreadable-checkpoints': { final: null, asks: false },
}

const ledger = (db: SqlDatabase) =>
  db.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }

describe.each(['0.4.0', '0.3.1'] as const)('a direct upgrade from %s', (version) => {
  it('keeps the state its sessions showed, and their flag', () => {
    const db = released(version)
    try {
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)).toContain(READS_ROW_ONLY)
      const rows = db
        .prepare(
          'SELECT id, final_state_json AS final, asks_user AS asks FROM sessions ORDER BY id',
        )
        .all() as { id: string; final: string | null; asks: number }[]
      expect(
        rows.map((r) => ({
          id: r.id,
          final: r.final === null ? null : JSON.parse(r.final),
          asks: r.asks === 1,
        })),
      ).toEqual(
        Object.entries(CASES)
          .map(([id, c]) => {
            const { final, asks } = wanted(version, id, c)
            return { id, final, asks }
          })
          .sort((a, b) => (a.id < b.id ? -1 : 1)),
      )
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('takes the saved state back with a chain that fails', () => {
    const db = released(version)
    try {
      const states = () => db.prepare('SELECT * FROM sessions ORDER BY id').all()
      const before = { states: states(), ledger: ledger(db) }
      expect(() =>
        runDrizzleMigrations(db, [
          ...DRIZZLE_MIGRATIONS,
          { name: '20991231000000_fails', sql: 'INSERT INTO no_such_table VALUES (1)' },
        ]),
      ).toThrow()
      expect({ states: states(), ledger: ledger(db) }).toEqual(before)
    } finally {
      db.close()
    }
  })
})

it('changes nothing on a database that already applied the migration', () => {
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, -1))
    const user = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as {
      id: string
    }
    insert(db, 'sessions', {
      workspace_id: 'local',
      id: 's',
      owner_user_id: user.id,
      agent_kind: 'codex',
      cwd: '/p',
      title: 's',
      origin_kind: 'spawn',
      status: 'exited',
      durable_label: 's',
      created_at: AT,
      last_active_at: AT,
      machine_id: 'local',
    })
    insert(db, 'runtime_event_checkpoints', {
      workspace_id: 'local',
      session_id: 's',
      observer_generation: 1,
      cursor_json: '{}',
      turn_epoch: 1,
      updated_at: AT,
      turn_state_json: JSON.stringify(errored),
    })
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    expect(
      db.prepare('SELECT agent_state_json AS state, asks_user AS asks FROM sessions').get(),
    ).toEqual({
      state: null,
      asks: 0,
    })
  } finally {
    db.close()
  }
})

it('names a migration that exists, and nothing for any other', () => {
  const carrying = DRIZZLE_MIGRATIONS.filter((m) => carriedBefore(m.name).length > 0)
  expect(carrying.map((m) => m.name)).toEqual([READS_ROW_ONLY])
})
