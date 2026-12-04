/**
 * THE INPUT HOLDS OF OPEN ACCESS STOPS, IN THIS PROCESS (POD-7880).
 *
 * A session with an open access stop takes no input: a member who left, or a credential taken
 * away, must not start another turn while the stop waits for the current one to end (or for its
 * machine to connect). The stop is a saved command (`access-stop-command.ts`), written by
 * whichever process acted, a background worker included; the inbox that holds a session's input
 * runs in the process serving it. So each process keeps the set of sessions with an open stop,
 * filled from the database and kept in line by local refresh.
 *
 * A DECLARED CACHE (server-data.md, Caching):
 *
 * | | `AccessStopHolds` |
 * |---|---|
 * | what it holds | each session of the workspace whose row has an open access stop (`sessions.stopping_json`), with that stop |
 * | key | session id, in one workspace's store (one instance per workspace store) |
 * | limit | the sessions with an open stop: a few while a member or credential change is in flight, at most the workspace's running sessions; {@link ACCESS_STOP_HOLDS_WARN} logs past it, nothing is dropped (a dropped hold would let input through) |
 * | filled | at start, one read through `idx_sessions_stopping` (`SessionsRepository.sessionsStopping`); a process that saved a stop rereads that session at once (`reread`, the same read the refresh makes) |
 * | what removes an entry | a committed write of the row's `stopping_json`: saving, replacing, cancelling or ending the stop (`setStopping`, only in those transactions), and the row's deletion. Every such write is a `session` log row; the local refresh listener re-reads the named rows (`stoppingOfMany`) and sets or removes each key, after the commit |
 * | `all: true` | read again from the start |
 * | tests | `access-stop-holds.test.ts`; `store/workspace-caches.test.ts` (per workspace) |
 *
 * When a hold ends, `released` lets what it kept queued go out at once.
 */
import { createLogger } from '@podium/logger'
import type { CredentialId, SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { SessionStopping } from '../../store/types'
import { type LocalRefreshChange, localRefreshOf } from '../local-refresh'

const log = createLogger('server:access-stop-holds')

/** Past this many held sessions in one workspace the cache logs; it never drops a hold. */
export const ACCESS_STOP_HOLDS_WARN = 10_000

export interface AccessStopHoldsDeps {
  readonly store: SessionStore
  /** A hold ended: deliver what it kept queued. */
  readonly released?: (sessionId: SessionId) => void
  /** Where changes are heard. Default: the store's local refresh (`localRefreshOf`). */
  readonly feed?: AccessStopHoldsFeed
}

/** The part of the local refresh feed the holds listen on. */
export interface AccessStopHoldsFeed {
  on(kinds: readonly string[], listener: (change: LocalRefreshChange) => unknown): () => void
}

export class AccessStopHolds {
  private readonly store: SessionStore
  private readonly released: (sessionId: SessionId) => void
  private readonly feed: AccessStopHoldsFeed
  private readonly held = new Map<SessionId, SessionStopping>()
  private off: (() => void) | undefined
  /** Reads and their applies run one after another, so an older read never lands last. */
  private queue: Promise<void> = Promise.resolve()

  constructor(deps: AccessStopHoldsDeps) {
    this.store = deps.store
    this.released = deps.released ?? (() => {})
    this.feed = deps.feed ?? localRefreshOf(deps.store)
  }

  /** Listen for session changes, then load: a change during the load is read again after it. */
  async start(): Promise<void> {
    if (this.off) return
    this.off = this.feed.on(['session'], (change) => this.refresh(change))
    await this.reload()
  }

  stop(): void {
    this.off?.()
    this.off = undefined
  }

  /**
   * Whether the session takes no input: its owner left (whatever it runs on), or the credential
   * it runs on now was taken away.
   */
  holds(sessionId: SessionId, credentialId: CredentialId | null): boolean {
    const stopping = this.held.get(sessionId)
    if (!stopping) return false
    return 'member' in stopping.for || stopping.for.credential === credentialId
  }

  /** The open stop this process knows for the session. */
  stoppingOf(sessionId: SessionId): SessionStopping | undefined {
    return this.held.get(sessionId)
  }

  /** Whether the session has an open stop, whatever it is for. */
  isStopping(sessionId: SessionId): boolean {
    return this.held.has(sessionId)
  }

  /**
   * Read these sessions' stops now, as their local refresh will: a stop this process just saved
   * holds the input from here on, with no wait for the refresh pass (`CredentialHealth`).
   */
  async reread(sessionIds: readonly SessionId[]): Promise<void> {
    await this.refresh({ kind: 'session', ids: sessionIds })
  }

  private async refresh(change: LocalRefreshChange): Promise<void> {
    if ('all' in change) {
      await this.reload()
      return
    }
    await this.serially(async () => {
      const now = await this.store.sessions.stoppingOfMany(change.ids)
      for (const id of change.ids as SessionId[]) this.apply(id, now.get(id))
    })
  }

  private async reload(): Promise<void> {
    await this.serially(async () => {
      const now = await this.store.sessions.sessionsStopping()
      for (const id of [...this.held.keys()]) if (!now.has(id)) this.apply(id, undefined)
      for (const [id, stopping] of now) this.apply(id, stopping)
    })
  }

  private async serially(run: () => Promise<void>): Promise<void> {
    const next = this.queue.then(run)
    this.queue = next.catch(() => {})
    await next
  }

  private apply(sessionId: SessionId, stopping: SessionStopping | undefined): void {
    if (stopping) {
      this.held.set(sessionId, stopping)
      if (this.held.size === ACCESS_STOP_HOLDS_WARN + 1) {
        log.warn('more sessions hold their input for an access stop than expected', {
          held: this.held.size,
        })
      }
      return
    }
    if (!this.held.delete(sessionId)) return
    try {
      this.released(sessionId)
    } catch (err) {
      log.warn('could not deliver the input an access stop held', { err, sessionId })
    }
  }
}
