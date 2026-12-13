/**
 * A REQUEST'S WRITES OF A SESSION'S COLUMNS, BY ROW, IN A COMMAND'S WRITER (POD-8156; design
 * POD-8105 2.5).
 *
 * Archive, work state, the Concertmaster mark, the issue and the offer: each is one
 * `SessionRows` statement committed through the caller's writer, so it joins the command's
 * transaction (a registration's unit of work, an issue write) and reaches the change log with
 * the command's provenance. No session object, no lease: any process serves them, an api
 * process included, and the machine process learns each change through its `SessionFollower`.
 *
 * An archive that finds the session running parks it in the same transaction
 * (`stop-rows.ts` `archiveSessionRows`). An attach records the session's human as a participant
 * of the issue in the same transaction (`IssueParticipant`).
 *
 * Database only: no import from `live/`, no `Session`.
 */

import { createLogger } from '@podium/logger'
import type { IssueId, SessionId, UserId, WorkState } from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import type { OfferRecord } from '../../store'
import type { IssueParticipant, SessionRows } from './session-rows'
import { type ArchiveRowsPorts, archiveSessionRows } from './stop-rows'

const log = createLogger('server:session-column-writes')

/** The writer a command hands its writes: its own, so they join its transaction. */
export type ColumnWriter = Pick<LedgerWriter, 'commit'>

export interface SessionColumnWritesDeps {
  readonly rows: SessionRows
  /** What an archive's park reads and writes (`stop-rows.ts`). */
  readonly park: Omit<ArchiveRowsPorts, 'sessionRows'>
  /** The issue's participant record of an attach (`IssueAttention.recordParticipation`). */
  readonly recordParticipation?: (
    writer: ColumnWriter,
    issueId: IssueId,
    user: UserId,
    via: IssueParticipant['via'],
  ) => Promise<void>
}

export class SessionColumnWrites {
  constructor(private readonly deps: SessionColumnWritesDeps) {}

  /** Archive (parking a running session) or unarchive. */
  async setArchived(
    writer: ColumnWriter,
    sessionId: SessionId,
    archived: boolean,
  ): Promise<{ readonly archived: boolean; readonly parked: boolean } | 'absent'> {
    return await archiveSessionRows(
      { ...this.deps.park, sessionRows: this.deps.rows },
      writer,
      sessionId,
      archived,
    )
  }

  async setWorkState(
    writer: ColumnWriter,
    sessionId: SessionId,
    workState: WorkState | null,
  ): Promise<void> {
    await writer.commit({
      write: async (scope) => await this.deps.rows.setWorkState(scope, sessionId, workState),
    })
  }

  async setConcertmaster(
    writer: ColumnWriter,
    sessionId: SessionId,
    concertmaster: boolean,
  ): Promise<void> {
    await writer.commit({
      write: async (scope) =>
        await this.deps.rows.setConcertmaster(scope, sessionId, concertmaster),
    })
  }

  /**
   * Attach the session to `issueId` (naming it, `SessionRows.setIssue`), or detach it (`null`).
   * An attach puts the task in its human's set (POD-6290): their start, or their agent's for a
   * session an agent spawned. A failed participant record is logged, never the attach's failure.
   */
  async setIssue(
    writer: ColumnWriter,
    sessionId: SessionId,
    issueId: IssueId | null,
  ): Promise<void> {
    const saved = (
      await writer.commit({
        write: async (scope) => await this.deps.rows.setIssue(scope, sessionId, issueId),
      })
    ).result
    if (saved === 'absent' || saved.issueId === null || saved.participant === undefined) return
    const { user, via } = saved.participant
    await this.deps
      .recordParticipation?.(writer, saved.issueId, user, via)
      .catch((error: unknown) =>
        log.warn('failed to record the start on the task', { error, sessionId }),
      )
  }

  async setOffer(writer: ColumnWriter, sessionId: SessionId, offer: OfferRecord): Promise<void> {
    await writer.commit({
      write: async (scope) => await this.deps.rows.setOffer(scope, sessionId, offer),
    })
  }

  async clearOffer(writer: ColumnWriter, sessionId: SessionId): Promise<void> {
    await writer.commit({
      write: async (scope) => await this.deps.rows.clearOffer(scope, sessionId),
    })
  }

  /** A person's dismissal of the offer made at `createdAt`; false when it is not standing. */
  async dismissOffer(
    writer: ColumnWriter,
    sessionId: SessionId,
    createdAt: string,
  ): Promise<boolean> {
    return (
      await writer.commit({
        write: async (scope) => await this.deps.rows.dismissOffer(scope, sessionId, createdAt),
      })
    ).result
  }
}
