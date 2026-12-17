/**
 * THE DRIVE VERDICTS OF THIS PROCESS (POD-8862; design POD-7368, 2026-12-17).
 *
 * Every controller input frame is authorized again before its bytes reach the terminal
 * (`SessionInbox.handleControllerInputBytes`, ADR 9 D5 A1, ADR 3 D8). The full check
 * (`SessionClientControl.authorizeDrive`) reads the workspace's machines and the acting machine
 * grants: two statements per keystroke. This cache remembers an ALLOW of that check, so a client
 * app that holds control types without a statement, and the local refresh of the records the
 * check depends on removes the allow after their commit, whichever process committed.
 *
 * A DECLARED CACHE (server-data.md, Caching):
 *
 * | | `DriveVerdicts` |
 * |---|---|
 * | what it holds | the allow of `authorizeDrive` for one person (user and role) on one resident session, with the owner and machine id it was judged on. A denial is never held: every refused frame reads again |
 * | key | (session id, user id, role), in one workspace's store (one instance per workspace's session lifecycle) |
 * | limit | {@link DRIVE_VERDICTS_LIMIT} entries; past it the least recently used goes. An evicted entry is a miss, which costs the full read |
 * | filled | on a miss, by the full read (`authorizeDrive`); `requestControl` always reads in full and fills, so the first keystroke after taking control is a hit. A fill lands only when no drop that could reach its key ran while it read, and only once the local refresh has its position (below) |
 * | what removes an entry | after the commit, the local refresh of the kinds below; and the session leaving this process (`SessionRepository.evictResident`: exit, move to another process, eviction); and a hit whose resident session no longer has the owner or machine id the allow was judged on |
 * | `all: true` | every entry, and every fill in flight |
 * | tests | `drive-verdicts.test.ts`; `drive-verdicts.refresh.test.ts` (0 statements for held frames, and commits by a second store over the same database refused after the refresh, on SQLite and Postgres); `store/workspace-caches.test.ts` (per workspace) |
 *
 * WHAT THE FULL READ DEPENDS ON, BY RECORD KIND:
 *
 * | kind | rows whose committed change it names | read that depends on them | entries dropped |
 * |---|---|---|---|
 * | `session` | the session row: its owner and machine id (a move to another machine), its deletion | `sessionOwner` (the owner) and `machineUseForClient` (the machine judged) | the named sessions' |
 * | `machine` | the machine row's record columns, its custody edge, its cloud row | `machineUseForClient`: the custodian and the cloud grant fence | the entries on the named machines |
 * | `machineAccess` | the machine row (revocation, supersession, deletion), every machine grant edge (custody and use shares), a member's `role` and `disabled_at` (a removal sets `disabled_at` and deletes the member's grants in the same transaction, POD-8449), the cloud grant fence (POD-8516), the fleet's update context and quota readings | `machineUseForClient`: `listMachines` and `actingGrantsForMachines` | the entries of the named (member, machine) pairs: a member's change names that member on every machine, a machine's change every member on that machine, a share's change its grantee, the admins and the custodian on that machine |
 *
 * The owner and machine id of a RESIDENT session are read from the session object, not its row
 * (`SessionPrincipals.ownershipOf`, `SessionAuthz.machineUseForClient`), and the session
 * follower installs a row change on that object. A hit therefore also compares them with the
 * resident session's own, at no cost; a session that is not resident is never a hit.
 *
 * THE WINDOW. A revoked person is refused once this process's local refresh has heard the change:
 * the workspace wake-up, healed by its poll when a signal is lost. That is the window of the
 * member-access follower and `AccessStopHolds`. There is no time-based expiry.
 *
 * THE ORDER OF FILLS AND DROPS. A read that started before a change and ends after the change's
 * drop must not restore an allow the change removed. Every fill in flight is registered with its
 * key; a drop marks the fills it would have removed, and a marked fill does not land (the next
 * frame reads again). A fill whose read started before the local refresh had read its position
 * does not land either: a commit between the read and that position would never be told.
 *
 * A dropped entry is not recomputed by the listener: the next frame does the full read, and when
 * it denies, the inbox revokes the controller and answers `rejected`, as before.
 */
import { createLogger } from '@podium/logger'
import {
  type MachineId,
  parseMachineAccessRowId,
  type SessionId,
  type UserId,
  type UserRole,
} from '@podium/model'
import { type LocalRefreshChange, type LocalRefreshStore, localRefreshOf } from '../local-refresh'

const log = createLogger('server:drive-verdicts')

/** At most this many allows per workspace; the least recently used goes first. */
export const DRIVE_VERDICTS_LIMIT = 4_096

/** The record kinds whose committed changes remove entries (the table above). */
export const DRIVE_VERDICT_KINDS = ['session', 'machine', 'machineAccess'] as const

/** One drive question: who, on which resident session, judged on which owner and machine. */
export interface DriveQuestion {
  readonly sessionId: SessionId
  readonly user: UserId
  readonly role: UserRole
  /** The resident session's owner when asked. */
  readonly owner: UserId
  /** The resident session's machine when asked. */
  readonly machineId: MachineId
}

/** The part of the local refresh feed the verdicts listen on. */
export interface DriveVerdictsFeed {
  on(kinds: readonly string[], listener: (change: LocalRefreshChange) => unknown): () => void
  positioned(): Promise<void>
}

export interface DriveVerdictsDeps {
  /** The workspace store whose local refresh is heard (default feed). */
  readonly store?: LocalRefreshStore
  /** Where changes are heard. Default: the store's local refresh (`localRefreshOf`). */
  readonly feed?: DriveVerdictsFeed
  readonly limit?: number
}

interface Entry extends DriveQuestion {
  readonly key: string
}

interface Fill extends Entry {
  stale: boolean
}

const keyOf = (question: Pick<DriveQuestion, 'sessionId' | 'user' | 'role'>): string =>
  `${question.sessionId}\u0000${question.user}\u0000${question.role}`

export class DriveVerdicts {
  private readonly feed: DriveVerdictsFeed | undefined
  private readonly limit: number
  /** The allows, least recently used first. */
  private readonly allowed = new Map<string, Entry>()
  private readonly filling = new Set<Fill>()
  private off: (() => void) | undefined
  /** The feed has read its position: a fill whose read starts now is told every later change. */
  private following = false
  private stopped = false
  /** For tests: hits, and full reads. */
  hits = 0
  reads = 0

  constructor(deps: DriveVerdictsDeps) {
    this.feed = deps.feed ?? (deps.store ? localRefreshOf(deps.store) : undefined)
    this.limit = deps.limit ?? DRIVE_VERDICTS_LIMIT
  }

  /**
   * Whether the person may drive the session: an allow held for this question, else `read()`
   * (the full check), whose allow is kept. `fresh` reads in full whatever is held, and fills.
   */
  async authorize(
    question: DriveQuestion,
    read: () => Promise<boolean>,
    fresh = false,
  ): Promise<boolean> {
    this.listen()
    const key = keyOf(question)
    const held = this.allowed.get(key)
    if (held && !fresh) {
      if (held.owner === question.owner && held.machineId === question.machineId) {
        // Most recently used last.
        this.allowed.delete(key)
        this.allowed.set(key, held)
        this.hits++
        return true
      }
      this.allowed.delete(key)
    }
    const fill: Fill | undefined = this.following ? { ...question, key, stale: false } : undefined
    if (fill) this.filling.add(fill)
    try {
      this.reads++
      const allowed = await read()
      if (!allowed) {
        this.allowed.delete(key)
        return false
      }
      if (fill && !fill.stale && !this.stopped) this.keep(fill)
      return true
    } finally {
      if (fill) this.filling.delete(fill)
    }
  }

  /** The session left this process: its allows go with it. */
  forgetSession(sessionId: SessionId): void {
    this.drop((entry) => entry.sessionId === sessionId)
  }

  /** Stop listening and drop everything (the workspace's sessions are drained). */
  stop(): void {
    this.stopped = true
    this.off?.()
    this.off = undefined
    this.following = false
    this.drop(() => true)
  }

  /** How many allows are held, for tests. */
  get size(): number {
    return this.allowed.size
  }

  /** Register on the first question; fills land once the feed has read its position. */
  private listen(): void {
    if (this.off || this.stopped || !this.feed) return
    const feed = this.feed
    try {
      this.off = feed.on(DRIVE_VERDICT_KINDS, (change) => this.changed(change))
    } catch (err) {
      // A closed feed: nothing would remove an allow, so none is kept.
      log.warn('drive verdicts cannot hear changes; every frame reads in full', { err })
      this.stopped = true
      return
    }
    void feed.positioned().then(
      () => {
        if (this.off) this.following = true
      },
      (err: unknown) => log.warn('drive verdicts: the local refresh found no position', { err }),
    )
  }

  private changed(change: LocalRefreshChange): void {
    if ('all' in change) {
      this.drop(() => true)
      return
    }
    switch (change.kind) {
      case 'session': {
        const ids = new Set<string>(change.ids)
        this.drop((entry) => ids.has(entry.sessionId))
        return
      }
      case 'machine': {
        const ids = new Set<string>(change.ids)
        this.drop((entry) => ids.has(entry.machineId))
        return
      }
      case 'machineAccess': {
        const pairs = new Set<string>()
        for (const id of change.ids) {
          try {
            const { userId, machineId } = parseMachineAccessRowId(id)
            pairs.add(`${userId}\u0000${machineId}`)
          } catch {
            // A name this build cannot read: it could be any pair.
            this.drop(() => true)
            return
          }
        }
        this.drop((entry) => pairs.has(`${entry.user}\u0000${entry.machineId}`))
        return
      }
    }
  }

  private drop(matches: (entry: Entry) => boolean): void {
    for (const [key, entry] of this.allowed) if (matches(entry)) this.allowed.delete(key)
    for (const fill of this.filling) if (matches(fill)) fill.stale = true
  }

  private keep(fill: Fill): void {
    const { stale: _stale, ...entry } = fill
    this.allowed.delete(entry.key)
    this.allowed.set(entry.key, entry)
    while (this.allowed.size > this.limit) {
      const oldest = this.allowed.keys().next()
      if (oldest.done) break
      this.allowed.delete(oldest.value)
    }
  }
}
