/**
 * THE LOG TAIL [POD-7288, POD-6954 design 4.2 "Client sync"].
 *
 * A saved change reaches every connected device, whichever process made it. Nobody sends a
 * change to "the process that holds device X": every process that holds sockets of a
 * workspace follows that workspace's log in the database itself. Which process holds which
 * device never matters, and nothing has to know it.
 *
 * ONE TAIL PER WORKSPACE PER PROCESS, AND ONLY WHILE IT HAS A SOCKET HERE. The serving edge
 * of a workspace ({@link FeedServing}) calls {@link FeedTail.follow} when its first socket
 * arrives and {@link FeedTail.unfollow} when its last one leaves. Following subscribes to
 * the workspace's wake-up (`WorkspaceWakeUps.subscribe`) and to this process's own commits;
 * unfollowing drops both and forgets the position. A process with no socket for a workspace
 * reads nothing of its log, whoever writes it. Nothing here owns a workspace: a process that
 * restarts costs its devices a reconnect and a catch-up by cursor, nothing else.
 *
 * THE POSITION is the last sequence this tail handed on. It starts at the log head when the
 * tail starts, as the broadcast it replaces did: the gap of a socket that resumes from an
 * older cursor is the client's HTTP catch-up (`feed-serving.ts`, `serveResume`).
 *
 * TWO WAYS A BATCH REACHES THE POSITION, ONE ORDER.
 *
 * - The read: on a wake-up, ONE statement reads the log rows after the position (at most a
 *   page; a full page reads again), the batch is prepared once and scoped for every
 *   principal with a socket here, in memory, by the Authority's one evaluation site
 *   (`scopeEach`). Not one read per socket, and not one per principal.
 * - The fast path: a batch this process committed is handed over by its delivery pass
 *   (`Authority.onCommitted`), with its preparation, and is taken without reading it back,
 *   but ONLY when its first seq is the position plus one. Otherwise it is dropped and the
 *   tail reads, which returns the same rows, since the batch is committed.
 *
 * WHY NOTHING IS DELIVERED TWICE OR OUT OF ORDER. Every batch, from either way, is taken
 * inside one pass, and one pass runs at a time (`kick`). A pass takes a batch only when its
 * first seq is the position plus one, hands it on, and moves the position to its last seq
 * before it takes the next. A read asks for the rows after the position and is checked the
 * same way; a handed batch at or below the position is dropped. So the seqs handed on are
 * strictly increasing and consecutive: each seq at most once, in order, and a seq is never
 * skipped silently. A hole (the log pruned rows the tail had not read, or a corrupt row) is
 * handed on as a rescope through the rows read, so every socket re-bootstraps instead of
 * certifying a range it never received. The publisher (`FeedPublisher`) frames each
 * connection from its own position as well, so a range it has already certified is never
 * framed again.
 *
 * WHY THE ROWS AFTER THE POSITION ARE COMPLETE. A workspace's seqs are assigned under its
 * write lock (ADR 14 D4: the `sync_feed` row on Postgres, the one connection on SQLite) and
 * commit in the order they are assigned. A writer holds the lock until its COMMIT is visible,
 * so the next writer assigns after it: a reader that sees seq N+1 committed also sees N. One
 * statement reads one snapshot, so the rows it returns after the position are a gap-free
 * prefix of the committed log. Report of POD-7288 gives the full READ COMMITTED argument.
 *
 * WHAT A PERMISSION CHANGE LOOKS LIKE HERE. Nothing special: the grant, membership or
 * ownership row that moved someone's access is itself a log row, and scoping its batch
 * recognises it by its visibility edge (`VisibilityAnchorPort.visibilityEdges`), whichever
 * process wrote it. The edge's audience gets the anchored re-admits and evictions, and the
 * policy decides every row of the batch against the access as it is when the batch is
 * prepared, read from the database by this process.
 *
 * A FAILED PASS keeps its position and tries again after {@link FEED_TAIL_RETRY_MS}: rows are
 * never dropped because their scoping failed.
 */

import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { Principal } from '@podium/protocol'
import type {
  AuthorityPort,
  CommittedBatch,
  PreparedBatch,
  ScopedDelivery,
  SequencedChange,
} from '@podium/sync'
import type { WorkspaceWakeUps } from '../store/workspace-wake-up'

const log = createLogger('server:feed-tail')

/** The most log rows one read returns. A full page is followed by another read at once. */
export const FEED_TAIL_PAGE_ROWS = 1_000

/** How long a failed pass waits before it tries again from the same position. */
export const FEED_TAIL_RETRY_MS = 1_000

/** The reason a hole in the log is handed on as a rescope. */
export const FEED_TAIL_GAP_REASON = 'log-tail-gap'

export interface FeedTailDeps {
  readonly workspaceId: WorkspaceId
  /** "Tell me when the workspace has new log rows": the store's wake-up hub. */
  readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribe'>
  readonly authority: Pick<AuthorityPort, 'cursor' | 'committedAfter' | 'scopeEach' | 'onCommitted'>
  /** The principals with a socket of this workspace on this process, now. */
  principals(): readonly Principal[]
  /** One principal's slice of one batch. Called in seq order. */
  deliver(principal: Principal, delivery: ScopedDelivery): void
  /** Rows per read; {@link FEED_TAIL_PAGE_ROWS} by default. */
  readonly pageRows?: number
  /** Retry delay after a failed pass; {@link FEED_TAIL_RETRY_MS} by default. */
  readonly retryMs?: number
}

/** One period of following: from {@link FeedTail.follow} to {@link FeedTail.unfollow}. */
interface Following {
  /** The last seq handed on. Undefined until the first pass has read the head. */
  position: number | undefined
  /** A wake-up arrived: the next pass reads the log. */
  wanted: boolean
  /** Batches this process committed, oldest first, not yet taken or dropped. */
  readonly handed: CommittedBatch[]
  /** The pass running now, which loops while {@link again} is set. */
  active: Promise<void> | undefined
  again: boolean
  retry: ReturnType<typeof setTimeout> | undefined
  readonly stop: () => void
}

export class FeedTail {
  private following: Following | undefined
  /** Log reads issued since this tail was built. Tests count them. */
  reads = 0

  constructor(private readonly deps: FeedTailDeps) {}

  /** Whether this process follows the workspace's log now. */
  isFollowing(): boolean {
    return this.following !== undefined
  }

  /** The last seq handed on, while following and once known. Telemetry and tests. */
  position(): number | undefined {
    return this.following?.position
  }

  /** Start following, if not already. Idempotent. */
  follow(): void {
    if (this.following !== undefined) return
    const unsubscribes: Array<() => void> = []
    const following: Following = {
      position: undefined,
      wanted: false,
      handed: [],
      active: undefined,
      again: false,
      retry: undefined,
      stop: () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
        if (following.retry !== undefined) clearTimeout(following.retry)
        following.retry = undefined
        following.handed.length = 0
      },
    }
    this.following = following
    unsubscribes.push(
      this.deps.authority.onCommitted(async (batch) => {
        if (this.following !== following) return
        following.handed.push(batch)
        await this.kick(following)
      }),
    )
    unsubscribes.push(
      this.deps.wakeUps.subscribe(this.deps.workspaceId, () => {
        if (this.following !== following) return
        following.wanted = true
        void this.kick(following)
      }),
    )
    // The first pass reads the head, so the position is known before the first wake-up.
    void this.kick(following)
  }

  /** Stop following and forget the position. Idempotent. */
  unfollow(): void {
    const following = this.following
    if (following === undefined) return
    this.following = undefined
    following.stop()
  }

  /** Resolves once the pass running now, and any it asked for, has finished. */
  async settled(): Promise<void> {
    while (this.following?.active !== undefined) await this.following.active
  }

  /**
   * Run a pass, or ask the running one to go round again. A request made while a pass runs
   * is served by that pass's next round, which starts after the request.
   */
  private kick(following: Following): Promise<void> {
    if (following.active !== undefined) {
      following.again = true
      return following.active
    }
    const run = (async () => {
      try {
        do {
          following.again = false
          await this.pass(following)
        } while (following.again && this.following === following)
      } finally {
        // In the same turn as the last check of `again`, so a later request starts a new run.
        following.active = undefined
      }
    })()
    following.active = run
    return run
  }

  private async pass(following: Following): Promise<void> {
    try {
      if (following.position === undefined) {
        const head = await this.deps.authority.cursor()
        if (this.following !== following) return
        following.position = head
      }
      while (this.following === following) {
        const position = following.position as number
        const handed = following.handed.shift()
        if (handed !== undefined) {
          const first = handed.changes[0]?.seq
          if (handed.throughSeq <= position) continue
          if (first === position + 1) {
            await this.hand(following, handed.changes, handed.throughSeq, handed.prepared)
          } else {
            // Rows between the position and this batch are not here yet: read them, which
            // returns this batch's rows too.
            following.wanted = true
          }
          continue
        }
        if (!following.wanted) return
        following.wanted = false
        if (!(await this.read(following, position))) return
      }
    } catch (err) {
      if (this.following !== following) return
      log.error('the log tail could not deliver; retrying from the same position', {
        workspaceId: this.deps.workspaceId,
        position: following.position,
        err,
      })
      following.wanted = true
      if (following.retry === undefined) {
        following.retry = setTimeout(() => {
          following.retry = undefined
          if (this.following === following) void this.kick(following)
        }, this.deps.retryMs ?? FEED_TAIL_RETRY_MS)
        following.retry.unref?.()
      }
    }
  }

  /** One read after `position`. True when the page was full and another read should follow. */
  private async read(following: Following, position: number): Promise<boolean> {
    const pageRows = this.deps.pageRows ?? FEED_TAIL_PAGE_ROWS
    this.reads += 1
    const page = await this.deps.authority.committedAfter(position, pageRows)
    if (this.following !== following || following.position !== position) return false
    if (page.firstSeq === undefined) return false
    if (page.firstSeq !== position + 1 || page.corrupt === true) {
      // A hole: rows after the position are gone (pruned before this tail read them) or
      // cannot be read. Certifying the range without them would be a silent gap.
      log.warn('the log tail found a hole after its position; every socket rescopes', {
        workspaceId: this.deps.workspaceId,
        position,
        firstSeq: page.firstSeq,
        throughSeq: page.throughSeq,
        corrupt: page.corrupt === true,
      })
      const rescope: ScopedDelivery = {
        kind: 'rescope',
        throughSeq: page.throughSeq,
        reason: FEED_TAIL_GAP_REASON,
      }
      this.handOn(following, page.throughSeq, this.deps.principals(), () => rescope)
    } else {
      await this.hand(following, page.changes, page.throughSeq)
    }
    if (page.rowsRead >= pageRows) following.wanted = true
    return true
  }

  /** Scope one batch for every principal here, once, and hand it on. */
  private async hand(
    following: Following,
    changes: readonly SequencedChange[],
    throughSeq: number,
    prepared?: PreparedBatch,
  ): Promise<void> {
    const principals = this.deps.principals()
    const deliveries = await this.deps.authority.scopeEach(
      principals,
      changes,
      throughSeq,
      prepared,
    )
    if (this.following !== following) return
    this.handOn(following, throughSeq, principals, (index) => deliveries[index])
  }

  /**
   * Hand each principal its slice and move the position. A principal that arrived while the
   * batch was scoped is not in it: its socket was placed at a head read before it arrived.
   */
  private handOn(
    following: Following,
    throughSeq: number,
    principals: readonly Principal[],
    deliveryOf: (index: number) => ScopedDelivery | undefined,
  ): void {
    for (const [index, principal] of principals.entries()) {
      const delivery = deliveryOf(index)
      if (delivery === undefined) continue
      try {
        this.deps.deliver(principal, delivery)
      } catch (err) {
        log.error('a log tail delivery threw', { workspaceId: this.deps.workspaceId, err })
      }
    }
    following.position = throughSeq
  }
}
