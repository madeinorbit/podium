import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import { LogRate } from '../../log-rate'
import type { SessionRow, SessionStore } from '../../store'
import type { Session } from './session'
import { isRunningStatus } from './session-record'

const log = createLogger('server:session-residency')

/** One line per materialization, rate-limited (POD-7036). */
const materializedLog = new LogRate()

/**
 * WHICH SESSIONS ARE IN MEMORY (POD-6160 D2f).
 *
 * The session map holds the sessions that RUN, and a stopped (parked) session
 * only while something USES it: an operation that writes it or drives its
 * runtime holds a LEASE for its duration, and a client that views it (an
 * attached terminal, a transcript subscription) keeps it for as long as it
 * looks. Everything else about a parked session is its durable record
 * (`records.ts`), read from the database.
 *
 * MATERIALIZE. A lease on a parked session that is not resident reads its row
 * and restores it the way the boot load does (`SessionRepository
 * .materializeStoredSession`), so the object an operation gets is the one a
 * restart would have built. Loads of the same session at the same time share
 * one read, and a session that became resident while its row was read (a
 * resurrect, a spawn racing it) wins over the restored copy.
 *
 * EVICT. A resident session leaves the map once it does not run, no lease holds
 * it, no client views it and nothing about it still waits to reach its row
 * (`settled`: no write queued or in flight, no volatile capture or activity
 * flush pending), and its process-only state holds no unfinished work (a draft
 * edit or write timer). Eviction drops memory only: nothing is written and
 * nothing is published, because nothing about the session changed. A release
 * or a viewer leaving tries at once; a session that parks by itself (an exit,
 * a hibernation) or was unsettled when tried is found by the sweep.
 *
 * Eviction is OFF until the map shrinks (D2g): until then the map holds every
 * session, every lease finds its session resident, and nothing leaves.
 */

export interface SessionResidencyPorts {
  readonly sessions: ReadonlyMap<SessionId, Session>
  readonly store: SessionStore
  /** Restore a parked session from its row and install it (the boot mapping). */
  materialize(row: SessionRow): Promise<Session | undefined>
  /** {@link materialize} for a set of rows, each satellite read once (POD-7036). */
  materializeMany?(
    rows: readonly SessionRow[],
  ): Promise<ReadonlyMap<SessionId, Session | undefined>>
  /** Nothing about this resident session still waits to reach its row. */
  settled(sessionId: SessionId): boolean
  /** A client views it: an attached terminal or a transcript subscription. */
  viewed(sessionId: SessionId): boolean
  /** Process-only state holds unfinished work for it (a draft edit, a timer). */
  holdsWork(sessionId: SessionId): boolean
  /** Drop it from the process. Memory only: the reverse of materialize. */
  evict(session: Session): void
  /** Evict parked sessions. Off until the map shrinks (D2g). */
  readonly evictParked: boolean
  /** How often the sweep looks for parked sessions; 0 = never by itself. */
  readonly sweepIntervalMs?: number
}

/** Why a session is held resident, for the logs. */
export type ResidencyReason = string

/** The reason a run's hand-over materializes its session (`SessionRun.handOver`). */
export const HAND_OVER_REASON = 'session-run.hand-over'

/**
 * A new session's row is `starting` from its insert, in any process, and nothing holds it until
 * the machine process hands its first run over and builds it from the row there (POD-8068).
 */
const firstHandOver = (row: SessionRow, reason: ResidencyReason): boolean =>
  reason === HAND_OVER_REASON && row.status === 'starting'

/** The session follower's half that a restore from a row needs (`live/session-follower.ts`). */
export interface ResidencyFollower {
  epoch(): number
  materialized(sessionIds: readonly SessionId[], since: number): void
}

export class SessionResidency {
  /**
   * How many residency sweeps this process armed: the live census's `residencySweep` key
   * (`live/live-census.ts`) reads it. A field of its own, not an import of the census, as
   * `Session.constructed`: a file a request reaches loads this class and must load nothing of
   * `live/` (POD-8190).
   */
  static sweepsArmed = 0

  private readonly leases = new Map<SessionId, number>()
  /**
   * The machine process's session follower (POD-8153): a session restored from a row read
   * before the follower's latest pass began is read again, since that pass may have skipped a
   * change of it while it was not resident.
   */
  private follower: ResidencyFollower | undefined

  /** Set by the live composition once its follower runs. */
  followWith(follower: ResidencyFollower | undefined): void {
    this.follower = follower
  }
  private readonly loading = new Map<SessionId, Promise<Session | undefined>>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly ports: SessionResidencyPorts) {
    const interval = ports.sweepIntervalMs ?? 5_000
    if (ports.evictParked && interval > 0) {
      SessionResidency.sweepsArmed += 1
      this.sweepTimer = setInterval(() => this.sweep(), interval)
      this.sweepTimer.unref?.()
    }
  }

  get evictsParked(): boolean {
    return this.ports.evictParked
  }

  /**
   * Run `fn` with the session resident, materialized from its row when it is
   * parked out of memory; it stays resident until `fn` settles. `fn` gets
   * undefined for a session that does not exist (never created, or deleted).
   */
  async withSession<T>(
    sessionId: SessionId,
    reason: ResidencyReason,
    fn: (session: Session | undefined) => T | Promise<T>,
  ): Promise<T> {
    const session = await this.acquire(sessionId, reason)
    try {
      return await fn(session)
    } finally {
      if (session) this.release(sessionId)
    }
  }

  /**
   * Hold the session resident until {@link release}; undefined (and nothing
   * held) when it does not exist. Every acquire that returns a session needs
   * exactly one release.
   */
  async acquire(sessionId: SessionId, reason: ResidencyReason): Promise<Session | undefined> {
    // Counted before any await, so a sweep running while the row is read cannot
    // evict what this lease is about to hold.
    this.leases.set(sessionId, (this.leases.get(sessionId) ?? 0) + 1)
    let session: Session | undefined
    try {
      session = await this.ensure(sessionId, reason)
    } catch (error) {
      this.drop(sessionId)
      throw error
    }
    if (!session) this.drop(sessionId)
    return session
  }

  /**
   * {@link acquire} for a set of sessions, the parked ones restored together:
   * their rows in one read and their satellites in one read per table
   * (POD-7036), where one {@link acquire} each was a row read and five
   * single-id satellite reads per session. The sessions that exist are
   * returned, each held; every one of them needs exactly one release.
   */
  async acquireMany(
    sessionIds: readonly SessionId[],
    reason: ResidencyReason,
  ): Promise<Map<SessionId, Session>> {
    const ids = [...new Set(sessionIds)]
    // Counted before any await, as in `acquire`.
    for (const id of ids) this.leases.set(id, (this.leases.get(id) ?? 0) + 1)
    const held = new Set(ids)
    const out = new Map<SessionId, Session>()
    try {
      const missing = ids.filter((id) => !this.ports.sessions.has(id) && !this.loading.has(id))
      if (missing.length > 1 && this.ports.materializeMany) {
        const batch = this.loadMany(missing, reason)
        // Each id is loading while the batch runs, so a concurrent `ensure`
        // shares it rather than restoring the session a second time.
        for (const id of missing) {
          const one = batch.then((found) => found.get(id))
          this.loading.set(id, one)
          void one
            .finally(() => {
              if (this.loading.get(id) === one) this.loading.delete(id)
            })
            .catch(() => {})
        }
        await batch
      }
      for (const id of ids) {
        const session = await this.ensure(id, reason)
        if (session) out.set(id, session)
        else {
          held.delete(id)
          this.drop(id)
        }
      }
      return out
    } catch (error) {
      for (const id of held) this.drop(id)
      throw error
    }
  }

  /**
   * Hold a session that is resident NOW, without an await: for a caller that
   * must reach its session before yielding (a bind installs its pictures
   * first). False, and nothing held, when it is not resident.
   */
  hold(sessionId: SessionId): boolean {
    if (!this.ports.sessions.has(sessionId)) return false
    this.leases.set(sessionId, (this.leases.get(sessionId) ?? 0) + 1)
    return true
  }

  release(sessionId: SessionId): void {
    this.drop(sessionId)
    this.tryEvict(sessionId)
  }

  /**
   * The session, made resident if it is parked out of memory, WITHOUT holding
   * it: for a caller whose use keeps it resident by other means (a client that
   * views it), or that only needs it for the current synchronous step.
   */
  async ensure(sessionId: SessionId, reason: ResidencyReason): Promise<Session | undefined> {
    const resident = this.ports.sessions.get(sessionId)
    if (resident) return resident
    const pending = this.loading.get(sessionId)
    if (pending) return await pending
    const load = this.load(sessionId, reason)
    this.loading.set(sessionId, load)
    try {
      return await load
    } finally {
      this.loading.delete(sessionId)
    }
  }

  private async load(sessionId: SessionId, reason: ResidencyReason): Promise<Session | undefined> {
    const since = this.follower?.epoch()
    // Through the operation's loader: the access check that let this operation
    // in has usually read the row already.
    const row = await this.ports.store.sessions.loadSession(sessionId)
    // Resident wins: it became resident while the row was read.
    const raced = this.ports.sessions.get(sessionId)
    if (raced) return raced
    if (!row || row.deletedAt) return undefined
    if (isRunningStatus(row.status as Session['status']) && !firstHandOver(row, reason)) {
      // A running session is resident from its first hand-over or the boot load; a row
      // that says running without one is the boot reconcile's to settle.
      log.warn('materializing a session whose row says it runs', {
        sessionId,
        status: row.status,
        reason,
      })
    }
    const session = await this.ports.materialize(row)
    if (session && since !== undefined) this.follower?.materialized([sessionId], since)
    const fields = materializedLog.take()
    if (fields) log.debug('session materialized', { sessionId, reason, ...fields })
    return session
  }

  /** `load` for a set: the rows in one read, then {@link SessionResidencyPorts.materializeMany}. */
  private async loadMany(
    sessionIds: readonly SessionId[],
    reason: ResidencyReason,
  ): Promise<Map<SessionId, Session | undefined>> {
    const since = this.follower?.epoch()
    const rows = await this.ports.store.sessions.getSessions(sessionIds)
    const restore: SessionRow[] = []
    for (const sessionId of sessionIds) {
      // Resident wins: it became resident while the rows were read.
      if (this.ports.sessions.has(sessionId)) continue
      const row = rows.get(sessionId)
      if (!row || row.deletedAt) continue
      if (isRunningStatus(row.status as Session['status'])) {
        log.warn('materializing a session whose row says it runs', {
          sessionId,
          status: row.status,
          reason,
        })
      }
      restore.push(row)
    }
    const restored =
      restore.length > 0 && this.ports.materializeMany
        ? await this.ports.materializeMany(restore)
        : new Map<SessionId, Session | undefined>()
    if (since !== undefined) this.follower?.materialized([...restored.keys()], since)
    const out = new Map<SessionId, Session | undefined>()
    for (const sessionId of sessionIds) {
      const session = this.ports.sessions.get(sessionId) ?? restored.get(sessionId)
      out.set(sessionId, session)
      if (restored.has(sessionId)) {
        const fields = materializedLog.take()
        if (fields) log.debug('session materialized', { sessionId, reason, ...fields })
      }
    }
    return out
  }

  /** Any of these resident and evictable now leaves the map. */
  tryEvict(sessionId: SessionId): boolean {
    if (!this.ports.evictParked) return false
    const session = this.ports.sessions.get(sessionId)
    if (!session || !this.evictable(session)) return false
    this.ports.evict(session)
    return true
  }

  /** Evict every parked session nothing uses; the number evicted. */
  sweep(): number {
    if (!this.ports.evictParked) return 0
    let evicted = 0
    for (const session of [...this.ports.sessions.values()]) {
      if (this.evictable(session)) {
        this.ports.evict(session)
        evicted += 1
      }
    }
    return evicted
  }

  /** Held by a lease now (tests and diagnostics). */
  leased(sessionId: SessionId): boolean {
    return (this.leases.get(sessionId) ?? 0) > 0
  }

  dispose(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = null
  }

  /** Why this resident session stays in memory, or undefined when it may leave. */
  residentBecause(
    sessionId: SessionId,
  ): 'running' | 'leased' | 'loading' | 'viewed' | 'work' | 'unsettled' | undefined {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return undefined
    if (isRunningStatus(session.status)) return 'running'
    if (this.leased(sessionId)) return 'leased'
    if (this.loading.has(sessionId)) return 'loading'
    if (this.ports.viewed(sessionId)) return 'viewed'
    if (this.ports.holdsWork(sessionId)) return 'work'
    if (!this.ports.settled(sessionId)) return 'unsettled'
    return undefined
  }

  private evictable(session: Session): boolean {
    return this.residentBecause(session.sessionId) === undefined
  }

  private drop(sessionId: SessionId): void {
    const held = (this.leases.get(sessionId) ?? 0) - 1
    if (held > 0) this.leases.set(sessionId, held)
    else this.leases.delete(sessionId)
  }
}
