/**
 * A REQUEST'S WRITES OF A SESSION'S COLUMNS, IN A TEST (POD-8156).
 *
 * The row write a registration makes (`ApiServices.sessionColumns`), then the follower's install
 * of that row into the process's resident copy (`SessionFollower.catchUp`). A test that reads the
 * resident session right after the write reads it as the machine process does once its follower
 * has seen the change, without waiting for a wake-up.
 */

import type { IssueId, SessionId, WorkState } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import type { ColumnWriter } from '../modules/sessions/session-column-writes'

type ColumnsProcess = Pick<SessionRegistry, 'services' | 'sessionFollower'>

/** What an agent's offer carries; the write stamps it with the time it is made. */
export interface TestOffer {
  readonly sessionId: SessionId
  readonly message: string
  readonly actions: { label: string; prompt: string; input?: boolean }[]
  readonly artifacts?: string[]
}

export function sessionColumns(process: ColumnsProcess) {
  const columns = process.services.sessionColumns
  const installed = async <T>(sessionId: SessionId, result: T): Promise<T> => {
    await process.sessionFollower.catchUp(sessionId)
    return result
  }
  return {
    async setOffer(writer: ColumnWriter, { sessionId, message, actions, artifacts }: TestOffer) {
      const offer = {
        message,
        actions,
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
        createdAt: new Date().toISOString(),
      }
      return await installed(sessionId, await columns.setOffer(writer, sessionId, offer))
    },
    async clearOffer(writer: ColumnWriter, sessionId: SessionId) {
      return await installed(sessionId, await columns.clearOffer(writer, sessionId))
    },
    async dismissOffer(writer: ColumnWriter, sessionId: SessionId, createdAt: string) {
      return await installed(sessionId, await columns.dismissOffer(writer, sessionId, createdAt))
    },
    async setArchived(
      writer: ColumnWriter,
      { sessionId, archived }: { sessionId: SessionId; archived: boolean },
    ) {
      return await installed(sessionId, await columns.setArchived(writer, sessionId, archived))
    },
    async setWorkState(
      writer: ColumnWriter,
      { sessionId, workState }: { sessionId: SessionId; workState: WorkState | null },
    ) {
      return await installed(sessionId, await columns.setWorkState(writer, sessionId, workState))
    },
    async setConcertmaster(
      writer: ColumnWriter,
      { sessionId, concertmaster }: { sessionId: SessionId; concertmaster: boolean },
    ) {
      return await installed(
        sessionId,
        await columns.setConcertmaster(writer, sessionId, concertmaster),
      )
    },
    async setSessionIssueId(writer: ColumnWriter, sessionId: SessionId, issueId: IssueId | null) {
      return await installed(sessionId, await columns.setIssue(writer, sessionId, issueId))
    },
  }
}

/** A session's issue as its row holds it (a request-owned column): null when none or deleted. */
export async function rowIssueId(
  process: Pick<SessionRegistry, 'sessionStore'>,
  sessionId: SessionId,
): Promise<IssueId | null> {
  const row = await process.sessionStore.sessions.getSession(sessionId)
  return row && !row.deletedAt ? (row.issueId ?? null) : null
}
