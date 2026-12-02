/**
 * THE POSTURE A SESSION WAS STARTED ON, KEPT ON ITS MACHINE (POD-6858,
 * harness-session-posture.md §4.2).
 *
 * The server states a session's posture once, in the spawn frame. The daemon
 * resolves it (absent means `DEFAULT_SESSION_POSTURE`) and records it here, one
 * session record in the daemon database (POD-7709; a file per session before). A launch with no
 * frame in hand — a headless reattach, a client terminal attached to an
 * engine — runs on the recorded terms, so a resume or wake while the server
 * is unreachable keeps the posture the session started with.
 *
 * The vendor engine families need none of this: they journal the session's
 * spec, posture included, and adopt from it.
 */

import type { SessionId } from '@podium/model'
import {
  DEFAULT_SESSION_POSTURE,
  type SessionPosture,
  SessionPostureSchema,
} from '@podium/protocol'
import type { SessionRecordStore } from './db'
import { createEngineJournal, inMemorySessionRecords } from './session/journal'

interface SessionPostureEntry {
  sessionId: SessionId
  posture: SessionPosture
}

/** The records' namespace in the daemon database's session records. */
export const SESSION_POSTURE_NAMESPACE = 'session-posture'

let journal: ReturnType<typeof createEngineJournal<SessionPostureEntry>> | undefined

/**
 * Keep the records in `records`: the daemon database's session records, handed over once at
 * daemon start (`host-runtime.ts`), before any session is launched. Until then, and in a process
 * that never calls this (tests), the records live in this process's memory only.
 */
export function useSessionPostureRecords(records: SessionRecordStore): void {
  journal = createEngineJournal<SessionPostureEntry>({
    namespace: SESSION_POSTURE_NAMESPACE,
    records,
  })
}

function store() {
  journal ??= createEngineJournal<SessionPostureEntry>({
    namespace: SESSION_POSTURE_NAMESPACE,
    records: inMemorySessionRecords(),
  })
  return journal
}

/** The posture a spawn frame states, resolved: absent is the default. */
export function spawnPosture(msg: { posture?: SessionPosture | undefined }): SessionPosture {
  return msg.posture ?? DEFAULT_SESSION_POSTURE
}

/** Record the posture a session runs on. A write that fails is logged by the
 *  journal and costs only a later frameless launch its recorded terms. */
export function recordSessionPosture(sessionId: SessionId, posture: SessionPosture): void {
  store().write({ sessionId, posture })
}

/** The posture a session was recorded with, or the default when there is no
 *  readable record (a session from before this record existed). */
export function storedSessionPosture(sessionId: SessionId): SessionPosture {
  const parsed = SessionPostureSchema.safeParse(store().read(sessionId)?.posture)
  return parsed.success ? parsed.data : DEFAULT_SESSION_POSTURE
}

/** Drop a retired session's record. */
export function forgetSessionPosture(sessionId: SessionId): void {
  store().clear(sessionId)
}
