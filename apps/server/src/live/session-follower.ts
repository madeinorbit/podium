/**
 * THE MACHINE PROCESS FOLLOWS ITS RESIDENT SESSIONS' ROWS (POD-8153; design POD-8105 2.7).
 *
 * A request writes a session's `request` and `both` columns (`session-columns.ts`) in any api
 * process, with no session object in memory. The machine process holds the running sessions
 * resident; their objects cache those columns, and session code may only show them, never
 * decide on them. This follower is the one component that installs them into the objects.
 *
 * - THE SIGNAL is the workspace's local refresh (`modules/local-refresh`): after any process
 *   commits a change-log row it publishes the workspace wake-up, and the feed reads the NAMES of
 *   the rows after its position, one statement per pass, shared with every other listener of
 *   the process. A lost wake-up is healed by the hub's poll (5 s). The follower adds no timer.
 * - WHAT IS SKIPPED: a change of a session that is not resident here (a parked session is its
 *   row), and a change this process's own session write committed (`SessionRepository
 *   .takeOwnChange`): its values are what the object installed. The change log does not keep
 *   which columns a change touched (`sync_capture.changed` is drained inside the transaction),
 *   so "the machine wrote its own columns" is known by the change being this process's own
 *   session write; the machine process is the only one that makes those writes.
 * - WHAT IS READ: the remaining sessions' rows, in ONE statement per pass, on the sessions'
 *   write turns (`SessionRepository.followRows`), and installed into the live object and the
 *   committed baseline. Reads run one at a time; sessions asked for while one runs are read
 *   after it.
 * - THE REACTIONS ({@link SESSION_COLUMN_REACTIONS}): a row that became a tombstone tears the
 *   resident copy down (`deleted`, POD-8066); a row that left this machine drops it; a moved
 *   column runs its reaction.
 *
 * THE ORDER AT LOAD. The feed's position is the change-log head, taken when its first listener
 * registers. The follower registers BEFORE the resident sessions are read from their rows
 * (`relay.ts` `hydrate`: `start`, then the feed has its position, then `loadFromStore`), so a commit
 * between the head read and the row read is told to the follower and read again: a duplicate,
 * which is harmless (an install of an equal value moves nothing). The other order would miss it.
 *
 * A MATERIALIZED SESSION. A parked session restored from its row (`residency.ts`) may have been
 * read before a rename committed and installed after the follower skipped that rename (the
 * session was not resident yet). So residency takes {@link SessionFollower.epoch} before its row
 * read and calls {@link SessionFollower.materialized} after the install: when the follower was
 * told of any session change in between, the session is read again. None in between: every
 * later change is told to the follower while the session is resident.
 *
 * THE RULE FOR HANDLERS: a nudge (a machine command's wake-up, a job's) never implies that this
 * follower has seen the transaction that caused it. A handler a nudge starts that needs a
 * request-owned value reads the row, or calls {@link SessionFollower.catchUp} for that session
 * first.
 */

import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { LocalRefreshChange, LocalRefreshFeed } from '../modules/local-refresh'
import type { FollowedSession } from '../modules/sessions/repository'
import { countLiveConstruction } from './live-census'
import {
  SESSION_COLUMN_REACTIONS,
  type SessionColumnReactionPorts,
} from './session-column-reactions'

const log = createLogger('server:session-follower')

/** What the follower needs of the session repository. */
export interface FollowedRepository {
  /** Whether a log row is a change this process's own session write committed. */
  takeOwnChange(seq: number): boolean
  /** Read and install the rows of these resident sessions (one statement). */
  followRows(sessionIds: readonly SessionId[]): Promise<FollowedSession[]>
}

export interface SessionFollowerDeps {
  readonly feed: Pick<LocalRefreshFeed, 'on'>
  /** Whether a session is resident in this process. */
  readonly resident: (sessionId: SessionId) => boolean
  /** Every resident session, for a feed that lost track (`all`). */
  readonly residentIds: () => Iterable<SessionId>
  readonly reactions: SessionColumnReactionPorts
}

export class SessionFollower {
  private repository: FollowedRepository | undefined
  private off: (() => void) | undefined
  /** Sessions to read at the next pass. */
  private wanted = new Set<SessionId>()
  private running: Promise<void> | undefined
  private epoch_ = 0
  private closed = false
  /** Row reads made, for tests. */
  reads = 0
  /** Sessions whose columns were installed, for tests. */
  installs = 0

  constructor(private readonly deps: SessionFollowerDeps) {
    countLiveConstruction('SessionFollower')
  }

  /**
   * Register on the feed. Call before the resident sessions are read from their rows (see THE
   * ORDER AT LOAD); changes told before {@link bind} wait for it.
   */
  start(): void {
    if (this.off !== undefined || this.closed) return
    this.off = this.deps.feed.on(['session'], (change) => this.told(change))
  }

  /** The repository the rows are installed through; a pass runs for what waited. */
  bind(repository: FollowedRepository): void {
    this.repository = repository
    this.schedule()
  }

  /** Moves each time the follower is told of session changes. See A MATERIALIZED SESSION. */
  epoch(): number {
    return this.epoch_
  }

  /** Sessions restored from rows read at `since` ({@link epoch}): read again if a pass began. */
  materialized(sessionIds: readonly SessionId[], since: number): void {
    if (since === this.epoch_ || sessionIds.length === 0) return
    for (const id of sessionIds) this.wanted.add(id)
    this.schedule()
  }

  /** Read and install this session's row now (see THE RULE FOR HANDLERS). */
  async catchUp(sessionId: SessionId): Promise<void> {
    this.wanted.add(sessionId)
    this.schedule()
    await this.settled()
  }

  /** Resolves once every read asked for so far has run. */
  async settled(): Promise<void> {
    while (!this.closed && (this.running !== undefined || this.pending())) {
      if (this.running !== undefined) await this.running
      else await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  close(): void {
    this.closed = true
    this.off?.()
    this.off = undefined
    this.wanted.clear()
  }

  private pending(): boolean {
    return this.repository !== undefined && this.wanted.size > 0
  }

  private told(change: LocalRefreshChange): void {
    if (this.closed) return
    this.epoch_++
    if ('all' in change) {
      for (const id of this.deps.residentIds()) this.wanted.add(id)
    } else if (change.refs !== undefined) {
      for (const ref of change.refs) {
        const id = ref.entityId as SessionId
        if (this.repository?.takeOwnChange(ref.seq) === true) continue
        if (this.deps.resident(id)) this.wanted.add(id)
      }
    } else {
      for (const id of change.ids)
        if (this.deps.resident(id as SessionId)) this.wanted.add(id as SessionId)
    }
    this.schedule()
  }

  private schedule(): void {
    if (this.running !== undefined || !this.pending() || this.closed) return
    const running = this.pass()
      .catch((err: unknown) => {
        // The rows are read again at the next change of these sessions.
        log.warn('resident session rows could not be followed', { err })
      })
      .finally(() => {
        this.running = undefined
        this.schedule()
      })
    this.running = running
  }

  private async pass(): Promise<void> {
    const repository = this.repository
    if (repository === undefined) return
    const ids = [...this.wanted]
    this.wanted = new Set()
    this.reads++
    const followed = await repository.followRows(ids)
    for (const entry of followed) {
      if (!entry.gone) this.installs++
      await this.react(entry)
    }
  }

  private async react(entry: FollowedSession): Promise<void> {
    if (entry.gone) {
      const reaction = entry.deleted
        ? SESSION_COLUMN_REACTIONS.deleted
        : SESSION_COLUMN_REACTIONS.gone
      await reaction(entry.session, this.deps.reactions)
      return
    }
    for (const column of entry.moved) {
      const reaction = SESSION_COLUMN_REACTIONS.columns[column]
      if (reaction === undefined) continue
      try {
        await reaction(entry.session, this.deps.reactions)
      } catch (err) {
        log.error('a session column reaction failed', {
          sessionId: entry.session.sessionId,
          column,
          err,
        })
      }
    }
  }
}
