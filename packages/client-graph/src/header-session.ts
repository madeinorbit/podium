import type { SessionView } from '@podium/client-core/session-values'
import { hostSessionWord } from '@podium/client-core/values'
import { worksNow } from '@podium/model/browser'

export type WorkingSession = Pick<SessionView, 'sessionId' | 'title' | 'name' | 'displayRef' | 'agentKind'>

export const EMPTY_HOST_AGGREGATE = {
  count: 0, idleSplit: { idle: 0, parkable: 0, protected: 0 },
  phases: { working: 0, idle: 0, waiting: 0, other: 0 },
}
export type HeaderAggregate = typeof EMPTY_HOST_AGGREGATE

export function headerWorkingSession(row: SessionView | undefined): WorkingSession | null {
  if (!row || row.agentKind === 'shell' || !worksNow(row)) return null
  return { sessionId: row.sessionId, title: row.title, name: row.name,
    displayRef: row.displayRef, agentKind: row.agentKind }
}

export function headerHostSession(row: SessionView | undefined) {
  if (!row || !['live', 'starting'].includes(row.status)) return null
  return { cwd: row.cwd, machineId: row.machineId, archived: !!row.archived,
    status: row.status, word:hostSessionWord(row), resumable: !!row.resumable }
}

/** Rail location ignores activity phase; changing phase cannot rescan repos. */
export function headerDockSession(row: SessionView | undefined) {
  if (!row) return undefined
  return { sessionId: row.sessionId, issueId: row.issueId, cwd: row.cwd, machineId: row.machineId,
    archived: row.archived, activityAt: row.activityAt }
}
