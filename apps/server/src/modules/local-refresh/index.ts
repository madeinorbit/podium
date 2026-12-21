/**
 * LOCAL REFRESH [POD-7843; design POD-7833 D1 and D9].
 *
 * Some state a server process keeps is not saved anywhere: which waiting messages may be
 * deliverable now, which sockets a machine holds, a bot's configuration. When another process
 * saves a record such state depends on, this process must bring its memory in line with the
 * database. A local refresh is how: a listener in this process is told "records of these
 * types, with these ids, changed", and re-reads them itself.
 *
 * ONE FEED PER WORKSPACE STORE PER PROCESS ({@link localRefreshOf}), started at its first
 * listener. It subscribes to the workspace wake-up (`WorkspaceWakeUps.subscribe`), which every
 * change-log append publishes after its commit, whichever process wrote. On a wake-up it reads
 * the NAMES of the log rows after its position (record type, id, log number; no payloads: the
 * narrow read `changeRefsInRange`), groups the ids by type, calls the listeners of the types
 * present, and then moves its position. One read per pass, shared by every listener of the
 * process; a type nobody listens to costs nothing but that read. The writer's own process is
 * served the same way (its commit publishes the same wake-up): there is no second path for
 * "my own commits".
 *
 * OFF-FEED EFFECTS have no log row. Their post-commit workspace wake-up names their ids;
 * this feed queues those names into the same effect listeners and re-reads current rows.
 * A reconnect asks those listeners for `all`; a lost signal is healed by the effect sweep.
 * CREDENTIALS are no client records either (POD-8106): a saved secret or a status change
 * publishes the credential's id after its commit, and the feed hands it to `credential`
 * listeners the same way. A listener that waits bounds its wait itself; that bound is what
 * heals a lost signal.
 *
 * THE POSITION is the log number up to which the listeners were told, in memory only. The feed
 * starts at the log head; a listener loads its own state when it registers, and is told only
 * of what changed after. When the rows after the position are no longer in the retained log,
 * every listener is called with `all: true` and the position jumps to the head.
 *
 * A HOLE IS NOT A PRUNE [POD-7944]. A log number may be assigned to no row: an empty
 * workspace's head is raised from 0 to 1 at boot (`raiseEmptyHead`, ADR 2 D12), so its first
 * row is 2, and a feed that read head 0 before the raise finds 2 after its position 0. So a
 * first row that is not the position plus one is only a QUESTION: the feed then reads the log's
 * floor, the lowest number still retained (`sync_feed.floor_seq`), and the rows were pruned
 * only when the floor is above the position plus one; the rule every other reader of the log
 * uses (`retainsAfter` in `@podium/sync`). The floor is read AFTER the names: a prune moves it
 * in the same transaction as its delete, so a prune that removed rows the read did not return
 * has moved it by then. The read of a contiguous page costs no extra statement.
 *
 * WHY THE ROWS AFTER THE POSITION ARE COMPLETE: the rule the Sync log tail relies on
 * (`gateway/feed-tail.ts`, "WHY THE ROWS AFTER THE POSITION ARE COMPLETE"). A workspace's log
 * numbers are assigned under its write lock and commit in the order assigned, so one statement
 * that sees number N+1 also sees N, and the rows it returns after the position are a gap-free
 * prefix of the committed log. A row the read does not return is read by the next pass.
 *
 * WHAT A LISTENER MAY RELY ON, AND WHAT NOT. It is told, after the commit, that a record
 * changed; never what it held, never in a guaranteed order across types, and possibly late
 * (a lost wake-up is healed by the hub's 3-second poll) or more than once. A listener that
 * throws is logged; the others still run and the position still moves. Its retry is the next
 * change, or a sweep of its own. Nothing here is saved: a restarted process starts at the
 * head again, and its listeners load their state again.
 *
 * This is not a second Sync: no saved cursor, no payloads, nothing delivered to anyone. It is
 * the wake-up plus a re-read, so that process memory follows the database.
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { WorkspaceWakeUps } from '../../store/workspace-wake-up'

const log = createLogger('server:local-refresh')

/** How many names one read returns at most. A full page reads again. */
export const LOCAL_REFRESH_PAGE = 1_000

/** How long a failed read waits before the feed reads again from the same position. */
export const LOCAL_REFRESH_RETRY_MS = 1_000

/**
 * What a listener is told: records of `kind` with these `ids` changed; or `all: true`, any
 * record of `kind` may have changed (the position fell out of the retained log).
 */
export type LocalRefreshChange =
  | {
      readonly kind: string
      readonly ids: readonly string[]
      /** The log rows the ids come from, by log number (POD-8153: a listener may skip its own). */
      readonly refs?: readonly LocalRefreshRef[]
    }
  | { readonly kind: string; readonly all: true }

export type LocalRefreshListener = (change: LocalRefreshChange) => void | Promise<void>

/** One log row by name. */
export interface LocalRefreshRef {
  readonly seq: number
  readonly entity: string
  readonly entityId: string
}

export interface LocalRefreshDeps {
  readonly workspaceId: WorkspaceId
  readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribe'> &
    Partial<Pick<WorkspaceWakeUps, 'subscribeEffects' | 'subscribeCredentials'>>
  /** The workspace's log head: the highest log number assigned. */
  readonly readHead: () => Promise<number>
  /** The workspace's log floor: the lowest log number still retained (`head + 1` when empty). */
  readonly readFloor: () => Promise<number>
  /** The names of the rows in `(from, through]`, ascending, at most `limit`. One statement. */
  readonly readNames: (
    from: number,
    through: number,
    limit: number,
  ) => Promise<readonly LocalRefreshRef[]>
  readonly pageSize?: number
  readonly retryMs?: number
}

interface Registration {
  readonly kinds: readonly string[]
  readonly listener: LocalRefreshListener
}

/** The running half: present while the feed has a listener. */
interface Following {
  /** Undefined until the first pass has read the head. */
  position: number | undefined
  /** Resolves when {@link position} is first set, or when this following stops. */
  readonly positioned: Promise<void>
  readonly markPositioned: () => void
  active: Promise<void> | undefined
  again: boolean
  retry: ReturnType<typeof setTimeout> | undefined
  unsubscribe: () => void
  effectIds: Set<string>
  allEffects: boolean
  credentialIds: Set<string>
  allCredentials: boolean
}

export class LocalRefreshFeed {
  private readonly registrations = new Set<Registration>()
  private following: Following | undefined
  /** The pass of a feed stopped while it ran, so {@link settled} still waits for it. */
  private stopping: Promise<void> | undefined
  /** Completed passes, for {@link drain}'s wait for a throttled Postgres wake-up. */
  private passes = 0
  private closed = false

  constructor(private readonly deps: LocalRefreshDeps) {}

  /**
   * Call `listener` whenever records of one of `kinds` changed, in any process. The listener
   * loads its own state when it registers: it is told only of changes after the feed's
   * position. Returns the unsubscribe; the feed stops reading when its last listener leaves.
   */
  on(kinds: readonly string[], listener: LocalRefreshListener): () => void {
    if (this.closed) throw new Error('the local refresh feed is closed')
    const registration: Registration = { kinds: [...new Set(kinds)], listener }
    this.registrations.add(registration)
    if (this.following === undefined) this.start()
    return () => {
      if (!this.registrations.delete(registration)) return
      if (this.registrations.size === 0) this.stop()
    }
  }

  /**
   * Resolves once the pass running now, and any it asked for, has finished, including one
   * still running after its last listener left (a shutdown waits for it).
   */
  async settled(): Promise<void> {
    await this.stopping
    while (this.following?.active !== undefined) await this.following.active
  }

  /**
   * Resolves once the feed has read the log head it follows from (at once when it already has,
   * or has no listener): every commit after that head is told to each listener registered by
   * then. What a listener that loads its own state from the rows waits for before that load
   * (`relay.ts` `hydrate`; THE ORDER AT LOAD in `live/session-follower.ts`).
   *
   * NOT {@link settled} (POD-8771): settled also waits for the passes the wake-ups ask for,
   * and a wake-up that arrives during a pass asks for one more. Under a steady stream of
   * commits from other processes (an api process's writes while a machine process takes a
   * workspace over) the passes never end, and a load that waited for them waited until the
   * writes stopped.
   */
  async positioned(): Promise<void> {
    await this.following?.positioned
  }

  /**
   * Wait for pending wake-ups to arrive and their listener passes to settle.
   *
   * Tests on Postgres cannot rely on `settled()` alone: a commit's NOTIFY is delivered
   * asynchronously, so `settled()` can return before the wake-up reaches the feed and the
   * listener runs later, inside a counted operation. This lets the transport deliver and the
   * feed pass, waiting briefly for quiet without issuing a statement of its own.
   */
  async drain(): Promise<void> {
    if (this.following === undefined) return
    await this.following?.positioned
    const startPasses = this.passes
    let lastPasses = startPasses
    let quiet = 0
    for (let turn = 0; turn < 2_000; turn++) {
      await this.settled()
      if (this.following?.active !== undefined) {
        quiet = 0
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
        continue
      }
      if (this.passes !== lastPasses) {
        lastPasses = this.passes
        quiet = 0
      } else {
        quiet += 1
      }
      if (lastPasses > startPasses && quiet >= 6) return
      if (lastPasses === startPasses && quiet >= 240) return
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    }
  }

  /**
   * Stop reading, keeping the listeners, until one registers again. For the statement-count
   * fixtures (`quietBackgroundWork`): a pass runs after the wake-up, outside the operation being
   * counted, so it would fall inside the counted window on some runs and not others.
   */
  async stopReading(): Promise<void> {
    this.stop()
    await this.settled()
  }

  /** Stop reading and drop every listener. Idempotent. */
  close(): void {
    this.closed = true
    this.registrations.clear()
    this.stop()
  }

  private start(): void {
    let markPositioned!: () => void
    const positioned = new Promise<void>((resolve) => {
      markPositioned = resolve
    })
    const following: Following = {
      position: undefined,
      positioned,
      markPositioned,
      active: undefined,
      again: false,
      retry: undefined,
      unsubscribe: () => undefined,
      effectIds: new Set(),
      allEffects: false,
      credentialIds: new Set(),
      allCredentials: false,
    }
    this.following = following
    // Subscribed BEFORE the head is read: a commit after that read signals this feed.
    const offLog = this.deps.wakeUps.subscribe(this.deps.workspaceId, () => {
      if (this.following === following) void this.kick(following)
    })
    const offEffects = this.deps.wakeUps.subscribeEffects?.(this.deps.workspaceId, (ids) => {
      if (this.following !== following) return
      if (ids === undefined) following.allEffects = true
      else for (const id of ids) following.effectIds.add(id)
      void this.kick(following)
    })
    const offCredentials = this.deps.wakeUps.subscribeCredentials?.(
      this.deps.workspaceId,
      (ids) => {
        if (this.following !== following) return
        if (ids === undefined) following.allCredentials = true
        else for (const id of ids) following.credentialIds.add(id)
        void this.kick(following)
      },
    )
    following.unsubscribe = () => {
      offLog()
      offEffects?.()
      offCredentials?.()
    }
    void this.kick(following)
  }

  private stop(): void {
    const following = this.following
    if (following === undefined) return
    this.following = undefined
    this.stopping = following.active
    following.unsubscribe()
    // Nothing will read a head for it any more: a wait for its position ends.
    following.markPositioned()
    if (following.retry !== undefined) clearTimeout(following.retry)
    following.retry = undefined
  }

  /** Run a pass, or ask the running one to go round once more. */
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
        following.active = undefined
      }
    })()
    following.active = run
    return run
  }

  private async pass(following: Following): Promise<void> {
    try {
      this.passes += 1
      if (following.allEffects || following.effectIds.size > 0) {
        const change: LocalRefreshChange = following.allEffects
          ? { kind: 'effect', all: true }
          : { kind: 'effect', ids: [...following.effectIds] }
        following.allEffects = false
        following.effectIds.clear()
        for (const registration of [...this.registrations]) {
          if (registration.kinds.includes('effect')) await this.call(registration, change)
        }
      }
      if (following.allCredentials || following.credentialIds.size > 0) {
        const change: LocalRefreshChange = following.allCredentials
          ? { kind: 'credential', all: true }
          : { kind: 'credential', ids: [...following.credentialIds] }
        following.allCredentials = false
        following.credentialIds.clear()
        for (const registration of [...this.registrations]) {
          if (registration.kinds.includes('credential')) await this.call(registration, change)
        }
      }
      if (following.position === undefined) {
        following.position = await this.deps.readHead()
        following.markPositioned()
        return
      }
      const page = this.deps.pageSize ?? LOCAL_REFRESH_PAGE
      while (this.following === following) {
        const position: number = following.position
        const names = await this.deps.readNames(position, Number.MAX_SAFE_INTEGER, page)
        const first = names[0]
        const last = names[names.length - 1]
        if (this.following !== following || first === undefined || last === undefined) return
        if (first.seq !== position + 1 && position + 1 < (await this.deps.readFloor())) {
          // Rows after the position were pruned: nobody can tell what changed in them.
          const head = await this.deps.readHead()
          log.warn('local refresh lost track: rows after its position were pruned', {
            workspaceId: this.deps.workspaceId,
            position,
            firstSeq: first.seq,
            head,
          })
          await this.tellAll()
          following.position = Math.max(position, head)
          return
        }
        // Contiguous, or a hole of numbers assigned to no row (A HOLE IS NOT A PRUNE).
        await this.tell(names)
        following.position = last.seq
        if (names.length < page) return
      }
    } catch (err) {
      if (this.following !== following) return
      log.error('local refresh could not read the log; retrying from the same position', {
        workspaceId: this.deps.workspaceId,
        position: following.position,
        err,
      })
      if (following.retry === undefined) {
        following.retry = setTimeout(() => {
          following.retry = undefined
          if (this.following === following) void this.kick(following)
        }, this.deps.retryMs ?? LOCAL_REFRESH_RETRY_MS)
        following.retry.unref?.()
      }
    }
  }

  private async tell(names: readonly LocalRefreshRef[]): Promise<void> {
    const byKind = new Map<string, { ids: Set<string>; refs: LocalRefreshRef[] }>()
    for (const name of names) {
      let kind = byKind.get(name.entity)
      if (kind === undefined) {
        kind = { ids: new Set(), refs: [] }
        byKind.set(name.entity, kind)
      }
      kind.ids.add(name.entityId)
      kind.refs.push(name)
    }
    for (const registration of [...this.registrations]) {
      for (const kind of registration.kinds) {
        const named = byKind.get(kind)
        if (named !== undefined)
          await this.call(registration, { kind, ids: [...named.ids], refs: named.refs })
      }
    }
  }

  private async tellAll(): Promise<void> {
    for (const registration of [...this.registrations]) {
      for (const kind of registration.kinds) await this.call(registration, { kind, all: true })
    }
  }

  private async call(registration: Registration, change: LocalRefreshChange): Promise<void> {
    if (!this.registrations.has(registration)) return
    try {
      await registration.listener(change)
    } catch (err) {
      log.error('a local refresh listener failed', {
        workspaceId: this.deps.workspaceId,
        kind: change.kind,
        err,
      })
    }
  }
}

/** What {@link localRefreshOf} needs of a workspace store. */
export interface LocalRefreshStore {
  readonly workspaceId: WorkspaceId
  readonly database: {
    readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribe'> &
      Partial<Pick<WorkspaceWakeUps, 'subscribeEffects' | 'subscribeCredentials'>>
  }
  readonly sync: {
    maxChangeSeq(): Promise<number>
    minAvailableSeq(): Promise<number>
    changeRefsInRange(
      from: number,
      through: number,
      limit: number,
    ): Promise<readonly LocalRefreshRef[]>
  }
}

const feeds = new WeakMap<LocalRefreshStore, LocalRefreshFeed>()

/** The local refresh feed of `store` in this process: one per store, made at first use. */
export function localRefreshOf(store: LocalRefreshStore): LocalRefreshFeed {
  let feed = feeds.get(store)
  if (feed === undefined) {
    feed = new LocalRefreshFeed({
      workspaceId: store.workspaceId,
      wakeUps: store.database.wakeUps,
      readHead: async () => await store.sync.maxChangeSeq(),
      readFloor: async () => await store.sync.minAvailableSeq(),
      readNames: async (from, through, limit) =>
        await store.sync.changeRefsInRange(from, through, limit),
    })
    feeds.set(store, feed)
  }
  return feed
}
