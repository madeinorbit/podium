/**
 * WHERE A WORKSPACE'S FEED STANDS, WITHOUT A SOCKET (POD-7766, design 9).
 *
 * Three answers about a workspace's change log that the HTTP catch-up, the write receipt and
 * the live feed all give, and that must agree: the feed's identity `(feedId, epoch)` (ADR 2 D1),
 * the retention floor (D5), and whether a person's access moved after a cursor (POD-7552). They
 * lived in `FeedServing`, which holds sockets; the api process answers them with no socket at
 * all (`/sync/delta`, the write receipt), so they live here and `FeedServing` uses this unit too.
 *
 * TWO ANSWERS TO "DID ACCESS MOVE". A writing process holds the Authority that records the moves
 * (`Authority.recordAccessMoves`), and its recorded-through mark says how far the record is
 * complete; past the mark it cannot tell and answers as moved ({@link accessMovedAfter}). A
 * process that writes nothing (the Sync process) has no such mark in memory: it reads the
 * durable rows ({@link accessMoveVerdict}) and says `unknown` where they give no plain answer.
 */

import { createLogger } from '@podium/logger'
import type { Principal } from '@podium/protocol'
import type { AuthorityPort, FeedIdentityRegistry, FeedRetentionPort } from '@podium/sync'
import { humanOf } from '@podium/sync'

const log = createLogger('server:gateway')

/**
 * POD-7585 — how long a refusal waits for the recorded-through mark to reach
 * the head before it answers as moved: about one delivery pass, so a refusal
 * that lands while the pass of the last commit runs is still answered from the
 * log. Not a wait for every queued pass.
 */
export const ACCESS_MOVE_MARK_WAIT_MS = 250

/**
 * POD-7585 (POD-7552 review N1) — at most one warning per this many ms for the
 * refusals answered as moved because the recorded-through mark trailed the
 * head. Each such answer is counted ({@link FeedPosition.accessMovesTrailingAnswers}).
 */
export const ACCESS_MOVES_TRAILING_LOG_MS = 60_000

/** POD-7552 — the read half of the access-move log (`SyncRepository`). */
export interface FeedAccessMovesPort {
  /** Did the human's access move after `seq`, or did recording start after it? */
  accessMovedAfter(human: string, seq: number): Promise<boolean>
  /**
   * POD-7766 — the durable rows that answer the same question without a writer's mark, in one
   * statement: the human's last move, where recording started, and the recorded-through mark.
   * Absent: {@link FeedPosition.accessMoveVerdict} answers `unknown`.
   */
  readAccessMoveFacts?(human: string): Promise<AccessMoveFacts>
}

/** The durable access-move rows of one human (`sync_access_moves`), 0 where a row is absent. */
export interface AccessMoveFacts {
  /** The feed number of the human's last recorded move. */
  readonly lastMove: number
  /** Where recording started: a cursor below it cannot be told about. */
  readonly since: number
  /** Every change at or below it has had its moves recorded. */
  readonly through: number
}

/**
 * What the durable rows say about a cursor: `moved`, a recorded move after it; `not-moved`, the
 * record is complete through the head and holds no move after it; `unknown`, neither.
 */
export type AccessMoveVerdict = 'moved' | 'not-moved' | 'unknown'

export interface FeedPositionDeps {
  /** The head, and in a writing process how far its access moves are recorded. */
  readonly authority: Pick<AuthorityPort, 'cursor' | 'whenAccessMovesRecordedThrough'>
  /** Persisted `(feedId, epoch)` — ADR 2 D1. */
  readonly identity: FeedIdentityRegistry
  /** ADR 2 D5's floor, read live per frame. */
  readonly retention: FeedRetentionPort
  /**
   * POD-7552 — each human's last access move. Absent, a refused resume is
   * always `feedResyncRequired` and a reload never reports a move.
   */
  readonly accessMoves?: FeedAccessMovesPort
}

export class FeedPosition {
  /**
   * POD-7585 — refusals answered as moved because the recorded-through mark
   * trailed the head they were read at: a delivery pass still queued, or the
   * start-up replay not done. Telemetry and tests.
   */
  accessMovesTrailingAnswers = 0
  private trailingLoggedAt = Number.NEGATIVE_INFINITY
  private trailingSinceLog = 0

  constructor(private readonly deps: FeedPositionDeps) {}

  /** The registry frames are stamped from: the publisher's, so a frame and a reply agree. */
  get registry(): FeedIdentityRegistry {
    return this.deps.identity
  }

  /** The retention port, for the publisher's floor. */
  get retention(): FeedRetentionPort {
    return this.deps.retention
  }

  /**
   * The persisted `(feedId, epoch)` this server is serving (ADR 2 D1).
   *
   * The wire-v2 CATCH-UP read is an HTTP query rather than a frame, and a cursor without feed
   * identity is the bare integer D1 forbids. The push path gets identity from every frame; this
   * is the one place the pull path obtains the same pair from the same registry.
   */
  async identity(): Promise<{ readonly feedId: string; readonly epoch: string }> {
    await this.deps.identity.resolve()
    return this.deps.identity.current()
  }

  /** ADR 2 D5's retention floor, read live: the lowest seq the log can still
   *  deliver, `head + 1` once it is fully pruned (POD-7593). The same value and
   *  the same source every published frame carries, so a catch-up reply cannot
   *  advertise a different floor than a delta. */
  async retentionFloor(): Promise<number> {
    return await this.deps.retention.minAvailableSeq()
  }

  /**
   * POD-7552 — did this principal's access move after `seq`, or can the server
   * not tell (the cursor predates the access-move log)? A refused resume or a
   * reload from such a cursor is a RESCOPE: the device's screens may show what
   * the viewer can no longer see, so they must not stay on screen through the
   * load. A principal with no human has no audience to be in (D14.3).
   *
   * POD-7585 — the passes that record moves run after their commits, so the
   * log is complete only through the Authority's recorded-through mark. While
   * that mark is below the head (`head`, the one the caller placed the device
   * at, read here when not given), a move may be committed and not yet
   * recorded, or lost with a process that exited. The refusal waits at most
   * {@link ACCESS_MOVE_MARK_WAIT_MS} for the mark, then cannot tell, and
   * answers as moved.
   */
  async accessMovedAfter(principal: Principal, seq: number, head?: number): Promise<boolean> {
    const port = this.deps.accessMoves
    const human = humanOf(principal)
    if (port === undefined || human === null) return false
    try {
      const authority = this.deps.authority
      const at = head ?? (await authority.cursor())
      // Fail closed: an Authority that cannot say how far its moves are
      // recorded is one whose log cannot be trusted complete.
      const through =
        authority.whenAccessMovesRecordedThrough === undefined
          ? null
          : await authority.whenAccessMovesRecordedThrough(at, ACCESS_MOVE_MARK_WAIT_MS)
      if (through === null || through < at) {
        this.answeredTrailing(seq, through, at)
        return true
      }
      return await port.accessMovedAfter(String(human), seq)
    } catch (error) {
      // Fail toward the rescope: a lost answer must not keep revoked screens.
      log.warn('reading the access-move log failed; answering as moved', { seq, error })
      return true
    }
  }

  /**
   * POD-7766 (design 8) — the same question answered from the durable rows alone, for a process
   * that records no moves and so holds no mark (the Sync process). One statement:
   *
   * - a move of this human recorded after `seq` is `moved`, whatever the mark says: a recorded
   *   move is a fact once written;
   * - else, recording started after `seq`: `unknown`;
   * - else, the durable recorded-through mark at or past `head`: `not-moved`;
   * - else `unknown`: a move may be committed and not yet recorded.
   *
   * A principal with no human is `not-moved`, as in {@link accessMovedAfter}. A failed read is
   * `unknown`.
   */
  async accessMoveVerdict(
    principal: Principal,
    seq: number,
    head: number,
  ): Promise<AccessMoveVerdict> {
    const port = this.deps.accessMoves
    const human = humanOf(principal)
    if (port === undefined || human === null) return 'not-moved'
    if (port.readAccessMoveFacts === undefined) return 'unknown'
    try {
      const facts = await port.readAccessMoveFacts(String(human))
      if (facts.lastMove > seq) return 'moved'
      if (facts.since > seq) return 'unknown'
      return facts.through >= head ? 'not-moved' : 'unknown'
    } catch (error) {
      log.warn('reading the access-move rows failed; the answer is unknown', { seq, error })
      return 'unknown'
    }
  }

  /** Count every trailing answer; warn at most once per {@link ACCESS_MOVES_TRAILING_LOG_MS}. */
  private answeredTrailing(seq: number, through: number | null, head: number): void {
    this.accessMovesTrailingAnswers += 1
    this.trailingSinceLog += 1
    const now = performance.now()
    if (now - this.trailingLoggedAt < ACCESS_MOVES_TRAILING_LOG_MS) return
    log.warn('access moves not yet recorded through the head; answering refusals as moved', {
      seq,
      recordedThrough: through,
      head,
      answers: this.trailingSinceLog,
    })
    this.trailingLoggedAt = now
    this.trailingSinceLog = 0
  }
}
