/**
 * Tests only: a report store on a daemon database in `dir`, opened the way start-up opens it
 * (POD-7687). Every call opens a new connection, so a second call on the same `dir` is a reopen,
 * as after a daemon restart. The guard the open requires is held by this process in a directory
 * of its own; `releaseTestReportStores` closes every database opened here.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import {
  type DaemonDatabase,
  openDaemonDatabaseAtStart,
  openReportStore,
  openSessionRecordStore,
  type ReportStore,
  type SessionRecordStore,
} from '../db'

let guard: InstanceGuardHandle | undefined
const open = new Set<DaemonDatabase>()

/** The instance guard this process holds for its test databases. */
export function testInstanceGuard(): InstanceGuardHandle {
  guard ??= acquireStateRootLock({
    stateDir: mkdtempSync(join(tmpdir(), 'podium-report-store-guard-')),
    instanceUuid: randomUUID(),
  })
  return guard
}

export function testReportStore(dir: string): ReportStore {
  const db = openDaemonDatabaseAtStart({ dir, guard: testInstanceGuard() })
  open.add(db)
  return openReportStore(db)
}

/**
 * The session records (POD-7709) of a daemon database in `dir`, opened as {@link testReportStore}
 * opens it: a test that restarts a daemon in another process opens the same `dir` there.
 */
export function testSessionRecords(dir: string): SessionRecordStore {
  return openSessionRecordStore(testReportStore(dir).db)
}

/** Close the database behind `store`, as a daemon that stops does. */
export function closeTestReportStore(store: ReportStore): void {
  open.delete(store.db)
  store.db.close()
}

export function releaseTestReportStores(): void {
  for (const db of open) db.close()
  open.clear()
}
