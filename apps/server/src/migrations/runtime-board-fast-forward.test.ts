/**
 * THE ONE-TIME FAST-FORWARD OF A STUCK RUNTIME BOARD CURSOR (POD-7763).
 *
 * From 2026-11-30 the operator's `runtime.board.v1` cursor stood still on one
 * record it could not project, and retention, fenced on it, kept ~680k runtime
 * rows. The migration skips such a backlog once; a cursor that is merely old
 * (an idle install) or merely behind (a clean stop, a burst) keeps every event.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'
import {
  RUNTIME_BOARD_FAST_FORWARD_MIGRATION,
  runtimeBoardFastForwards,
} from './runtime-board-fast-forward'

type Db = ReturnType<typeof openDatabase>

const cut = DRIZZLE_MIGRATIONS.findIndex((m) => m.name === RUNTIME_BOARD_FAST_FORWARD_MIGRATION)
const WS = SELF_HOSTED_WORKSPACE_ID
const PROJECTOR = 'runtime.board.v1'
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()
const HOUR = 60 * 60 * 1000

/** `count` events of `kind`, ids ascending, stamped now (the age arm leaves them). */
function appendEvents(db: Db, kind: string, count: number): void {
  db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO podium_events (workspace_id, ts, kind, subject, payload)
     SELECT ?, ?, ?, 'session:s1', '{}' FROM n`,
  ).run(count, WS, new Date().toISOString(), kind)
}

const maxId = (db: Db): number =>
  (db.prepare('SELECT max(id) AS id FROM podium_events').get() as { id: number }).id

function setCursor(db: Db, lastEventId: number, updatedAt: string): void {
  db.prepare(
    `INSERT INTO runtime_event_projection_cursors (workspace_id, projector, last_event_id, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(WS, PROJECTOR, lastEventId, updatedAt)
}

const cursorOf = (db: Db) =>
  db
    .prepare(
      'SELECT last_event_id AS lastEventId, updated_at AS updatedAt FROM runtime_event_projection_cursors WHERE projector = ?',
    )
    .get(PROJECTOR) as { lastEventId: number; updatedAt: string }

/**
 * The live shape in small: runtime rows the projector passed, the cursor, then
 * `behind` runtime rows above it interleaved with other kinds, the cursor last
 * saved `staleFor` ms ago.
 */
function seed(db: Db, behind: number, staleFor: number): { cursor: number } {
  appendEvents(db, 'session.runtime', 500)
  const cursor = maxId(db)
  setCursor(db, cursor, ago(staleFor))
  for (let i = 0; i < 4; i += 1) {
    appendEvents(db, 'session.runtime', behind / 4)
    appendEvents(db, 'issue.updated', 100)
  }
  return { cursor }
}

function migrated(behind: number, staleFor: number): { db: Db; cursor: number; head: number } {
  const db = openDatabase(':memory:')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
  const { cursor } = seed(db, behind, staleFor)
  const head = (
    db.prepare("SELECT max(id) AS id FROM podium_events WHERE kind = 'session.runtime'").get() as {
      id: number
    }
  ).id
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
  return { db, cursor, head }
}

describe('the runtime board fast-forward migration (POD-7763)', () => {
  it('is in the chain', () => {
    expect(cut).toBeGreaterThan(0)
  })

  it('moves a stuck cursor to the newest runtime event and records what it skipped', () => {
    const { db, cursor, head } = migrated(12_000, 3 * 24 * HOUR)
    try {
      expect(cursorOf(db).lastEventId).toBe(head)
      expect(Date.parse(cursorOf(db).updatedAt)).toBeGreaterThan(Date.now() - HOUR)
      const [receipt, ...rest] = runtimeBoardFastForwards(db)
      expect(rest).toEqual([])
      expect(receipt).toMatchObject({
        workspaceId: WS,
        projector: PROJECTOR,
        cursorWas: cursor,
        fromId: cursor + 1,
        throughId: head,
        skipped: 12_000,
      })
    } finally {
      db.close()
    }
  })

  it('keeps every event of a healthy install that just restarted', () => {
    // Stopped a day ago with a batch not yet saved: old cursor, few rows above.
    const { db, cursor } = migrated(400, 24 * HOUR)
    try {
      expect(cursorOf(db).lastEventId).toBe(cursor)
      expect(runtimeBoardFastForwards(db)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('keeps a long backlog behind a cursor that is still moving', () => {
    const { db, cursor } = migrated(12_000, 5 * 60 * 1000)
    try {
      expect(cursorOf(db).lastEventId).toBe(cursor)
      expect(runtimeBoardFastForwards(db)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('leaves an install without a board cursor alone', () => {
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
      appendEvents(db, 'session.runtime', 12_000)
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
      expect(db.prepare('SELECT * FROM runtime_event_projection_cursors').all()).toEqual([])
      expect(runtimeBoardFastForwards(db)).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('retention after the fast-forward (POD-7763)', () => {
  const dirs: string[] = []
  let store: SessionStore | undefined
  afterEach(async () => {
    await store?.close()
    store = undefined
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** Seed a file below the cut, so the store's own open applies the migration. */
  async function bootOn(staleFor: number): Promise<SessionStore> {
    const dir = mkdtempSync(join(tmpdir(), 'board-fast-forward-'))
    dirs.push(dir)
    const path = join(dir, 'podium.db')
    const db = openDatabase(path)
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
    seed(db, 12_000, staleFor)
    db.close()
    store = await openTestStore(path)
    return store
  }

  /** The retention job's loop: one plan, bounded units until a short one. */
  async function prune(s: SessionStore, maxRows: number, batch: number): Promise<number[]> {
    const plan = await s.events.planEventPrune({ maxAgeDays: 3650, maxRows })
    const units: number[] = []
    for (;;) {
      const deleted = await s.events.pruneEventBatch(plan, batch)
      units.push(deleted)
      if (deleted < batch) return units
    }
  }

  const rows = (s: SessionStore, kind?: string): number => {
    const db = (s as unknown as { db: Db }).db
    return kind === undefined
      ? (db.prepare('SELECT count(*) AS n FROM podium_events').get() as { n: number }).n
      : (
          db.prepare('SELECT count(*) AS n FROM podium_events WHERE kind = ?').get(kind) as {
            n: number
          }
        ).n
  }

  it('drains the skipped backlog down to the cap in bounded units', async () => {
    const s = await bootOn(3 * 24 * HOUR)
    const total = rows(s)
    expect(total).toBe(500 + 12_000 + 400)
    const units = await prune(s, 1_000, 500)
    expect(Math.max(...units)).toBeLessThanOrEqual(500)
    expect(units.length).toBeGreaterThan(20)
    expect(rows(s)).toBe(1_000)
  })

  it('without the fast-forward the fence holds the runtime backlog', async () => {
    // The same backlog behind a cursor that moved five minutes ago: kept.
    const s = await bootOn(5 * 60 * 1000)
    await prune(s, 1_000, 500)
    expect(rows(s, 'session.runtime')).toBe(12_000)
  })
})
