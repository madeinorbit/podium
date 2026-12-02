/**
 * THE ENGINE BINDING JOURNAL (1.5, spec §4.8), and the other small per-session records.
 *
 * One JSON record per namespace and session, in the daemon database's `session_records` table
 * (POD-7709; until then one file per session under the state folder). Synchronous on purpose —
 * it is written on the turn-open path, where the value it protects is the monotonic turn epoch.
 * A write is one upsert, all or nothing, whose commit does not wait for the disk: a kill of the
 * daemon process from the moment `write` returns keeps the record (see `db/session-records.ts`).
 *
 * No cache in memory: the table is the one copy, and a read by key is a few microseconds. A write
 * that failed therefore leaves the record as it was, in memory as on disk.
 *
 * ONE generic factory, not three copies: the entry SHAPE is each family's
 * knowledge (its `*JournalEntry`), while the namespace — the only per-family
 * value here — arrives from the family's own facts. Moved here from
 * `runtime/host.ts` so `session/` never imports the runtime wiring
 * (session → runtime → control → session was a cycle); `runtime/host.ts`
 * re-exports it for its existing callers.
 */

import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { SessionRecordStore } from '../db'

const engineLog = createLogger('daemon:engine-supervision')

export function createEngineJournal<TEntry extends { sessionId: SessionId }>(input: {
  namespace: string
  /** The daemon database's session records; tests may hand {@link inMemorySessionRecords}. */
  records: SessionRecordStore
}): {
  read(sessionId: SessionId): TEntry | undefined
  write(entry: TEntry): void
  clear(sessionId: SessionId): void
} {
  const { namespace, records } = input
  return {
    read(sessionId) {
      try {
        const body = records.read(namespace, sessionId)
        return body === undefined ? undefined : (JSON.parse(body) as TEntry)
      } catch (err) {
        // An unreadable record reads as absent, as a broken file did: the adopt is skipped.
        engineLog.warn('could not read a session record', { err, namespace, sessionId })
        return undefined
      }
    },
    write(entry) {
      try {
        records.write(namespace, entry.sessionId, JSON.stringify(entry))
      } catch (err) {
        // A journal we cannot write costs `adopt()` after a restart and
        // nothing else — the live session is unaffected. Losing the session
        // to an ENOSPC would be the worse trade.
        engineLog.warn('could not persist the engine binding journal', {
          err,
          namespace,
          sessionId: entry.sessionId,
        })
      }
    },
    clear(sessionId) {
      try {
        records.clear(namespace, sessionId)
      } catch (err) {
        // Best effort: a stale entry fails its adopt probe and is ignored anyway.
        engineLog.warn('could not remove a session record', { err, namespace, sessionId })
      }
    },
  }
}

/**
 * Session records kept in this process's memory only: for code built without the daemon
 * database (tests, and a host runtime started without one). Nothing survives the process.
 */
export function inMemorySessionRecords(): SessionRecordStore {
  const rows = new Map<string, string>()
  const key = (namespace: string, sessionId: string): string => `${namespace}\u0000${sessionId}`
  return {
    read: (namespace, sessionId) => rows.get(key(namespace, sessionId)),
    write: (namespace, sessionId, body) => void rows.set(key(namespace, sessionId), body),
    clear: (namespace, sessionId) => void rows.delete(key(namespace, sessionId)),
    writeAll: (records) => {
      for (const r of records) rows.set(key(r.namespace, r.sessionId), r.body)
    },
  }
}
