/**
 * The report store itself (POD-7687): any durable message in the shared send order, inside a
 * caller's transaction; counts that only a commit moves; and a write that fails because the disk
 * is full, simulated with SQLite's own page limit (`PRAGMA max_page_count`), which fails a write
 * with the same SQLITE_FULL a full disk gives.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkDaemonDatabaseIntegrity,
  type DaemonDatabase,
  isDiskFull,
  openDaemonDatabase,
  openReportStore,
  type ReportStore,
} from '.'
import { connectionOf } from './connection'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

let guard: InstanceGuardHandle | undefined
function heldGuard(): InstanceGuardHandle {
  guard ??= acquireStateRootLock({
    stateDir: mkdtempSync(join(tmpdir(), 'daemon-reports-state-')),
    instanceUuid: randomUUID(),
  })
  return guard
}

function open(dir: string): { db: DaemonDatabase; store: ReportStore } {
  const db = openDaemonDatabase({ dir, guard: heldGuard() })
  cleanups.push(() => db.close())
  return { db, store: openReportStore(db) }
}

const ids = (store: ReportStore, type?: string): string[] =>
  store.list(type).map((report) => report.deliveryId)

describe('enqueueDurable: any durable message for the server', () => {
  it('stores a message by its type and content in the shared order, and returns its id', () => {
    const dir = tempDir('daemon-reports-')
    const { store } = open(dir)
    store.insert({ deliveryId: 'event-1', type: 'runtimeEvent', body: '{"n":1}' })
    const id = store.enqueueDurable({ type: 'machineCommandResult', result: 'merged' })
    const own = store.enqueueDurable({ type: 'machineCommandResult', deliveryId: 'own-id' })
    store.insert({ deliveryId: 'event-2', type: 'runtimeEvent', body: '{"n":2}' })

    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(own).toBe('own-id')
    expect(ids(store)).toEqual(['event-1', id, 'own-id', 'event-2'])
    expect(ids(store, 'machineCommandResult')).toEqual([id, 'own-id'])
    expect(JSON.parse(store.get(id, 'machineCommandResult')!.body)).toEqual({
      type: 'machineCommandResult',
      result: 'merged',
      deliveryId: id,
    })
    expect(store.count('machineCommandResult')).toBe(2)
    // Durable: a new connection (a daemon restart) sees the same.
    expect(ids(open(dir).store)).toEqual(['event-1', id, 'own-id', 'event-2'])
  })

  it("is stored with a caller's result in one transaction, or not at all", () => {
    const { db, store } = open(tempDir('daemon-reports-'))
    const { sql } = connectionOf(db)
    sql.exec('CREATE TABLE results (id TEXT PRIMARY KEY)')
    let reportId = ''
    db.transaction(() => {
      sql.prepare('INSERT INTO results (id) VALUES (?)').run('kept')
      reportId = store.enqueueDurable({ type: 'machineCommandResult' })
    })
    expect(ids(store)).toEqual([reportId])

    expect(() =>
      db.transaction(() => {
        sql.prepare('INSERT INTO results (id) VALUES (?)').run('lost')
        store.enqueueDurable({ type: 'machineCommandResult' })
        throw new Error('the result could not be finished')
      }),
    ).toThrow(/could not be finished/)
    // Neither the result nor its report, and the count did not move.
    expect(sql.prepare('SELECT id FROM results ORDER BY id').all()).toEqual([{ id: 'kept' }])
    expect(ids(store)).toEqual([reportId])
    expect(store.count('machineCommandResult')).toBe(1)
  })
})

describe('the write path (POD-7687 item 4)', () => {
  it('an enqueue inserts one row, an acknowledge deletes one row, a value replaces one', () => {
    const { db, store } = open(tempDir('daemon-reports-'))
    const { sql } = connectionOf(db)
    const changes = (): number =>
      (sql.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    store.transaction(() => {
      for (let i = 0; i < 1_000; i += 1)
        store.insert({ deliveryId: `waiting-${i}`, type: 'runtimeEvent', body: `{"i":${i}}` })
    })
    const step = (write: () => unknown): number => {
      const before = changes()
      write()
      return changes() - before
    }
    expect(step(() => store.insert({ deliveryId: 'one', type: 'runtimeEvent', body: '{}' }))).toBe(
      1,
    )
    expect(step(() => store.remove('one', 'runtimeEvent'))).toBe(1)
    expect(step(() => store.remove('one', 'runtimeEvent'))).toBe(0)
    expect(step(() => store.count('runtimeEvent'))).toBe(0)
    store.insert({ deliveryId: 'v1', type: 'runtimeEvent', body: '{"v":1}', valueKey: 'k' })
    expect(
      step(() =>
        store.insert({ deliveryId: 'v2', type: 'runtimeEvent', body: '{"v":2}', valueKey: 'k' }),
      ),
    ).toBe(2)
    expect(store.count('runtimeEvent')).toBe(1_001)
  })
})

describe('the counts', () => {
  it('move only after a commit, and a reopen counts what is stored', () => {
    const dir = tempDir('daemon-reports-')
    const { store } = open(dir)
    store.transaction(() => {
      store.insert({ deliveryId: 'a', type: 'runtimeEvent', body: '{}' })
      // Not committed yet: the count still says what is on disk.
      expect(store.count('runtimeEvent')).toBe(0)
    })
    expect(store.count('runtimeEvent')).toBe(1)
    expect(() =>
      store.transaction(() => {
        store.insert({ deliveryId: 'b', type: 'runtimeEvent', body: '{}' })
        store.remove('a', 'runtimeEvent')
        throw new Error('rolled back')
      }),
    ).toThrow(/rolled back/)
    expect(store.count('runtimeEvent')).toBe(1)
    expect(ids(store)).toEqual(['a'])
    store.insert({ deliveryId: 'v1', type: 'runtimeEvent', body: '{"v":1}', valueKey: 'k' })
    store.insert({ deliveryId: 'v2', type: 'runtimeEvent', body: '{"v":2}', valueKey: 'k' })
    expect(store.count('runtimeEvent')).toBe(2)
    expect(open(dir).store.count('runtimeEvent')).toBe(2)
  })
})

describe('a full disk (POD-7687 item 3b)', () => {
  it('fails the write, keeps the store consistent and readable, logs why, and goes on when there is room', () => {
    const dir = tempDir('daemon-reports-')
    const { db, store } = open(dir)
    const { sql } = connectionOf(db)
    const records: LogRecord[] = []
    cleanups.push(
      addSink({
        name: 'reports-disk-full-test',
        minLevel: 'info',
        write(record) {
          if (record.ns === 'daemon:reports') records.push(record)
        },
      }),
    )
    for (let i = 0; i < 5; i += 1)
      store.insert({ deliveryId: `before-${i}`, type: 'runtimeEvent', body: `{"i":${i}}` })
    store.writeDeliveryRecord({ sessionId: 's', rowId: 'r', startedAt: '2026-12-01T00:00:00Z' })

    // The disk is full from here: no page may be added to the file.
    const { page_count } = sql.prepare('PRAGMA page_count').get() as { page_count: number }
    sql.exec(`PRAGMA max_page_count = ${page_count}`)
    const big = JSON.stringify({ pad: 'x'.repeat(16_384) })
    let stored = 0
    let failure: unknown
    for (let i = 0; i < 1_000 && failure === undefined; i += 1) {
      try {
        store.insert({ deliveryId: `full-${i}`, type: 'runtimeEvent', body: big })
        stored += 1
      } catch (error) {
        failure = error
      }
    }
    expect(failure).toBeDefined()
    expect(isDiskFull(failure)).toBe(true)
    // Logged once, with the cause, and not again for every failure in the same minute.
    expect(() =>
      store.insert({ deliveryId: 'still-full', type: 'runtimeEvent', body: big }),
    ).toThrow()
    const errors = records.filter((record) => record.level === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.msg).toMatch(/disk is full/)
    expect(errors[0]).toMatchObject({ diskFull: true, write: 'enqueue', failedWrites: 1 })
    // An acknowledgement and a delivery record need no new page, or fail the same clean way.
    expect(store.remove('before-0', 'runtimeEvent')?.deliveryId).toBe('before-0')

    // Consistent: what returned is stored, what threw is not, the count agrees, the file is sound.
    const expected = [
      ...Array.from({ length: 4 }, (_, i) => `before-${i + 1}`),
      ...Array.from({ length: stored }, (_, i) => `full-${i}`),
    ]
    expect(ids(store)).toEqual(expected)
    expect(store.count('runtimeEvent')).toBe(expected.length)
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
    const reopened = open(dir).store
    expect(ids(reopened)).toEqual(expected)
    expect(reopened.readDeliveryRecord('s', 'r')?.startedAt).toBe('2026-12-01T00:00:00Z')

    // Room again: the store goes on, and says so.
    sql.exec('PRAGMA max_page_count = 1073741823')
    store.insert({ deliveryId: 'after-room', type: 'runtimeEvent', body: big })
    expect(ids(store).at(-1)).toBe('after-room')
    expect(store.count('runtimeEvent')).toBe(expected.length + 1)
    expect(records.some((record) => /writes again/.test(record.msg))).toBe(true)
  })
})
