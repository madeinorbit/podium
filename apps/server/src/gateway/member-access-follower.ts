/**
 * A MEMBER'S ACCESS, FOLLOWED ON EVERY PROCESS THAT HOLDS THEIR SOCKETS [POD-7288].
 *
 * A disable, a removal or a new role commits on whichever process served it. That process
 * applies it to its own sockets at the commit (`UsersRepository.onAccessChange` →
 * `applyAccessChange` of `live/gateway/client-mux.ts`). The member's sockets on other processes learn it here: one
 * follower per workspace per process.
 *
 * - THE SIGNAL. The store publishes a `member-access` wake-up after every such commit, naming
 *   the workspace and the member (`WorkspaceWakeUps.publishMemberAccess`). A follower that
 *   holds a socket of that member reads the member's row again; one that holds none reads
 *   nothing. The signal is a hint: the row is the truth.
 * - THE GENERATION. Each connection remembers the member's authorization generation as read
 *   right after its admission ({@link MemberAccessFollower.admitted}), and every change applied
 *   to it moves it. A row whose generation moved past it is applied with `applyAccessChange`:
 *   no role (disabled, removed) closes the member's sockets here, a role rewrites their
 *   principal. A row that is gone, after one was seen, closes them too.
 * - THE POLL. A lost signal (a dropped listener connection, a failed notify) is healed by a
 *   poll at the wake-up poll's period that reads the generations and roles of every member
 *   this process holds a socket of in this workspace, in ONE statement. No socket, no read.
 *
 * THE ADMISSION READ ONLY RECORDS. The upgrade admitted the socket on the identity's
 * membership, and on a hosted workspace the member row is written from it by a catch-up that
 * may not have run yet: a missing row, or an older role, at admission is that lag and not a
 * change, so it is recorded (a missing row as {@link NO_ROW}) and nothing is applied. A change
 * that commits between the upgrade's read and the registration is the heartbeat's: every 15
 * seconds each socket's sign-in, membership and role are revalidated, and a socket whose role
 * or membership no longer holds is closed (`server.ts`, `principalForClient`).
 *
 * A SIGNAL ALSO RECHECKS THE MEMBER'S SIGN-INS. Sign-out-everywhere ends a member's device
 * sign-ins and sends the same signal, with no row change. For every member a signal names that
 * holds a socket here, after the row has been applied, {@link MemberAccessFollower.recheckSockets}
 * runs the heartbeat's check of their sockets at once: a socket whose sign-in ended closes now,
 * not at the next heartbeat. After the row, so a role change is checked against the new role.
 * Admission reads and the poll recheck nothing; the heartbeat covers those.
 *
 * A VISIBILITY SIGNAL RE-CHECKS ROOMS AND TOPICS (POD-7766, design 10). A commit that moved a
 * person's access (a share granted or withdrawn) is followed by a `visibility` signal from the
 * process that committed it, naming the person. A follower that holds a socket of that person
 * runs {@link MemberAccessFollowerDeps.revalidateVisibility} for them: their presence rooms and
 * topics are asked again, and those no longer theirs close as `revoked`. A lost signal is healed
 * by the same poll: it also reads, in ONE statement for every member held here, each one's last
 * recorded access move, and re-checks the members whose move rose since the last read. A member
 * read for the first time is re-checked when they have any recorded move: a move between their
 * first socket here and that read rose since nothing, and its signal may be the lost one. A
 * re-check that finds the same access changes nothing.
 *
 * Reads run one at a time. Members asked for while a read runs are read after it, so a signal
 * that arrives during a read is never answered by a read that started before it.
 */

import { createLogger } from '@podium/logger'
import type { UserId, UserRole, WorkspaceId } from '@podium/model'
import { runAtRoot } from '../publication-scope'
import type { MemberAccessChange } from '../store/users'
import { type WorkspaceWakeUps, wakeUpPollMsFromEnvironment } from '../store/workspace-wake-up'
/** What the follower reads of a connection: whose it is, and the generation it holds. */
export interface FollowedConnection {
  readonly principal: { readonly user: UserId }
  authzGeneration?: number
}

const log = createLogger('server:member-access')

/** The generation recorded for a connection whose member had no row when it was read. */
export const NO_ROW = -1

/** What the member's row says now: their generation and the role they may act with. */
export interface MemberAccessRow {
  readonly generation: number
  /** `null` when they cannot act (disabled, or no role). */
  readonly role: UserRole | null
}

export interface MemberAccessFollowerDeps {
  readonly workspaceId: WorkspaceId
  readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribeMemberAccess'> &
    Partial<Pick<WorkspaceWakeUps, 'subscribeVisibility'>>
  /** This process's connections of this workspace. */
  readonly connections: () => Iterable<FollowedConnection>
  /** The rows of these members, in one statement; a member with no row is absent. */
  readonly readAccess: (ids: readonly UserId[]) => Promise<ReadonlyMap<UserId, MemberAccessRow>>
  /** What a committed change does to this process's connections (the client frame router). */
  readonly apply: (change: MemberAccessChange) => void
  /** The healing poll's period; `0` turns it off. Default: the wake-up poll's. */
  readonly pollMs?: number
  /**
   * POD-7766 — re-check the rooms and topics this member holds here. Absent (a process that holds
   * none, the Sync process), visibility signals are not followed.
   */
  readonly revalidateVisibility?: (memberId: UserId) => void | Promise<void>
  /**
   * POD-7766 — each member's last recorded access move, in one statement; a member with none is
   * absent. The heal poll of {@link revalidateVisibility}.
   */
  readonly readLastAccessMoves?: (ids: readonly UserId[]) => Promise<ReadonlyMap<string, number>>
}

export class MemberAccessFollower {
  /** Members to read at the next pass; `all` reads every member held here. */
  private wanted: Set<UserId> | 'all' | undefined
  /** Members a signal named since the last pass: their sockets' sign-ins are rechecked. */
  private signaled = new Set<UserId>()
  /** POD-7766 — members a visibility signal named since the last pass. */
  private visibilitySignaled = new Set<UserId>()
  /** POD-7766 — the poll asked for the members' last access moves. */
  private visibilityPoll = false
  /** POD-7766 — each held member's last access move, as the last poll read it. */
  private readonly lastMoves = new Map<UserId, number>()
  /**
   * Run the heartbeat's check of this member's sockets now (`WsHandle.recheckMember`). Set by the
   * socket server, which is made after the registry; unset, a signal rechecks nothing.
   */
  recheckSockets: ((memberId: UserId) => void) | undefined
  private scheduled = false
  private running: Promise<void> | undefined
  private unsubscribe: (() => void) | undefined
  private unsubscribeVisibility: (() => void) | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private closed = false
  /** Statements read, for tests. */
  reads = 0
  /** Members whose sockets a signal rechecked, for tests. */
  rechecks = 0
  /** POD-7766 — members whose rooms and topics were re-checked, for tests. */
  visibilityRechecks = 0

  constructor(private readonly deps: MemberAccessFollowerDeps) {}

  start(): void {
    if (this.unsubscribe !== undefined || this.closed) return
    this.unsubscribe = this.deps.wakeUps.subscribeMemberAccess(
      this.deps.workspaceId,
      (memberId) => {
        if (memberId !== undefined) this.signaled.add(memberId)
        this.check(memberId)
      },
    )
    if (this.deps.revalidateVisibility !== undefined && this.deps.wakeUps.subscribeVisibility) {
      this.unsubscribeVisibility = this.deps.wakeUps.subscribeVisibility(
        this.deps.workspaceId,
        (memberId) => {
          if (memberId === undefined) this.visibilityPoll = true
          else this.visibilitySignaled.add(memberId)
          this.schedule()
        },
      )
    }
    const pollMs = this.deps.pollMs ?? wakeUpPollMsFromEnvironment()
    if (pollMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.deps.readLastAccessMoves !== undefined) this.visibilityPoll = true
        this.check()
      }, pollMs)
      this.pollTimer.unref?.()
    }
  }

  /**
   * Stop the healing poll; signals still wake the follower. For statement-count fixtures,
   * whose counted window must not catch a periodic read (`quietBackgroundWork`).
   */
  stopPolling(): void {
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }

  /** A connection was registered: read its member's row, and remember the generation. */
  admitted(conn: FollowedConnection): void {
    this.check(conn.principal.user)
  }

  /** Read `memberId`'s row, or with no member every member held here (coalesced per tick). */
  check(memberId?: UserId): void {
    if (this.closed) return
    if (memberId === undefined) this.wanted = 'all'
    else if (this.wanted === undefined) this.wanted = new Set([memberId])
    else if (this.wanted !== 'all') this.wanted.add(memberId)
    this.schedule()
  }

  /** Resolves once every requested read has run, including a failed heartbeat's access refresh. */
  async settled(): Promise<void> {
    while (!this.closed && (this.scheduled || this.running !== undefined)) {
      if (this.running !== undefined) await this.running
      else await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.stopPolling()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.unsubscribeVisibility?.()
    this.unsubscribeVisibility = undefined
    this.wanted = undefined
    this.signaled.clear()
    this.visibilitySignaled.clear()
    await this.running
  }

  private schedule(): void {
    if (this.scheduled || this.running !== undefined) return
    this.scheduled = true
    setImmediate(() => {
      this.scheduled = false
      if (this.closed) return
      const visibility = this.takeVisibility()
      if (this.wanted === undefined && visibility === undefined) return
      const wanted = this.wanted
      const signaled = this.signaled
      this.wanted = undefined
      this.signaled = new Set()
      const running = runAtRoot(async () => {
        if (wanted !== undefined) await this.pass(wanted, signaled)
        if (visibility !== undefined) await this.visibilityPass(visibility)
      })
        .catch((err: unknown) => {
          // The rows are read again at the next signal or poll; nothing is lost but time.
          log.warn('member access could not be read', { workspaceId: this.deps.workspaceId, err })
        })
        .finally(() => {
          this.running = undefined
          if (this.wanted !== undefined || this.visibilityPoll || this.visibilitySignaled.size > 0)
            this.schedule()
        })
      this.running = running
    })
  }

  /** The visibility work asked for since the last pass: the signalled members, and the poll. */
  private takeVisibility(): { signaled: Set<UserId>; poll: boolean } | undefined {
    if (!this.visibilityPoll && this.visibilitySignaled.size === 0) return undefined
    const taken = { signaled: this.visibilitySignaled, poll: this.visibilityPoll }
    this.visibilitySignaled = new Set()
    this.visibilityPoll = false
    return taken
  }

  /**
   * POD-7766 — re-check the rooms and topics of the members a visibility signal named, and with
   * the poll, of every member whose last access move rose since the last read (ONE statement for
   * all members held here). A member read for the first time is re-checked when they have a move:
   * the read cannot tell a move from before their first socket here from one after it.
   */
  private async visibilityPass(work: { signaled: Set<UserId>; poll: boolean }): Promise<void> {
    const revalidate = this.deps.revalidateVisibility
    if (revalidate === undefined) return
    const held = new Set<UserId>()
    for (const conn of this.deps.connections()) held.add(conn.principal.user)
    for (const member of [...this.lastMoves.keys()]) {
      if (!held.has(member)) this.lastMoves.delete(member)
    }
    const due = new Set([...work.signaled].filter((member) => held.has(member)))
    const read = this.deps.readLastAccessMoves
    if (work.poll && read !== undefined && held.size > 0) {
      this.reads++
      const moves = await read([...held])
      if (this.closed) return
      for (const member of held) {
        const last = moves.get(member) ?? 0
        const before = this.lastMoves.get(member)
        if (last > (before ?? 0)) due.add(member)
        this.lastMoves.set(member, last)
      }
    }
    for (const member of due) {
      this.visibilityRechecks++
      await revalidate(member)
    }
  }

  private async pass(wanted: Set<UserId> | 'all', signaled: ReadonlySet<UserId>): Promise<void> {
    const held = new Set<UserId>()
    for (const conn of this.deps.connections()) held.add(conn.principal.user)
    const members = [...held].filter((member) => wanted === 'all' || wanted.has(member))
    if (members.length === 0 || this.closed) return
    this.reads++
    const rows = await this.deps.readAccess(members)
    if (this.closed) return
    for (const member of members) {
      const row = rows.get(member)
      // Read after the await: a connection that closed meanwhile is not touched, and one
      // admitted meanwhile asked for its own read.
      const conns = [...this.deps.connections()].filter((conn) => conn.principal.user === member)
      const change = this.changeFor(member, row, conns)
      if (change !== undefined) this.deps.apply(change)
      if (signaled.has(member) && conns.length > 0 && this.recheckSockets !== undefined) {
        this.rechecks++
        this.recheckSockets(member)
      }
    }
  }

  /**
   * What the row asks of this member's connections here, or nothing. A connection read for the
   * first time records the row's generation. One that holds an older generation than the row's
   * makes a change: the row's role, or a close when it has none; a row gone after one was seen
   * closes too. A connection that holds the row's generation, or a later one, is left alone.
   */
  private changeFor(
    member: UserId,
    row: MemberAccessRow | undefined,
    conns: readonly FollowedConnection[],
  ): MemberAccessChange | undefined {
    const observed = row?.generation ?? NO_ROW
    let moved = false
    for (const conn of conns) {
      const held = conn.authzGeneration
      if (held === undefined) conn.authzGeneration = observed
      else if (row === undefined ? held !== NO_ROW : observed > held) moved = true
    }
    if (!moved) return undefined
    if (row === undefined || row.role === null) {
      return {
        memberId: member,
        // No row is no generation: whatever a connection holds is older than its removal.
        generation: row?.generation ?? Number.MAX_SAFE_INTEGER,
        reason: row === undefined ? 'removed' : 'disabled',
        effect: 'revoked',
        role: null,
      }
    }
    return {
      memberId: member,
      generation: row.generation,
      reason: 'role',
      effect: 'rescoped',
      role: row.role,
    }
  }
}
