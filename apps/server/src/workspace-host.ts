/**
 * THE WORKSPACE HOST (POD-8084 design 2.2, 3.5, 3.6; task 1a, POD-8089).
 *
 * One per kind of composition in a process: it loads a workspace's composition on first use,
 * holds it while anything uses it, and drops it afterwards. It knows nothing of roles, the
 * session registry or the store: a process builds the hosts it needs (every process one for
 * its data compositions; a process with the `machine` role also one for its live
 * compositions; the Sync process one for its workspaces) and hands each its `compose`.
 *
 * A hold is the only way to get a composition. The states of one entry: `loading`, then
 * `serving`, then `draining`, then gone. A closed composition never serves again: an
 * `acquire` that meets a draining entry waits for the close and loads a new one.
 *
 * THE LOAD GATE AND THE CAPACITY (POD-8093, design POD-8084 section 5a): both data and live
 * hosts apply them. At most `loadConcurrency` loads run at a time; the others wait in
 * one queue of WORKSPACES, not of callers, in the order they were asked for. A queued load
 * keeps its place and runs when its turn comes even if every caller that waited for it gave
 * up; it then stays loaded for the idle time, so the caller's retry finds it. A caller waits
 * at most `loadWaitMs` for a load or for a close in progress, then is refused
 * `workspace_loading`. At most `maxLoaded` workspaces are in the host, holds `permanent`
 * exempt; a new one past it first takes the place of an idle one, else is refused
 * `server_at_capacity`.
 *
 * LONG WRITES ARE NOT LIMITED HERE. The gate bounds how many loads write at once (a load writes,
 * and the default of 4 stays below Postgres's 5 write slots), not how long a workspace's
 * write runs: 5 long writes in 5 workspaces can hold every write slot for up to the write
 * budget (60 s), and every other workspace's writes wait or give up after 5 s meanwhile.
 * POD-8096 measures it.
 */
import { createLogger } from '@podium/logger'
import { runOutsideLogContext, runWithLogContext } from '@podium/logger/node'
import type { WorkspaceId } from '@podium/model'

const log = createLogger('server:workspace-host')

/** What a host holds: a workspace's composition. */
export interface Hosted {
  readonly id: WorkspaceId
  /**
   * End everything of the workspace in this process except its sockets: loops, flushes,
   * after-commit effects, the store's release. It must not throw for a second call.
   */
  close(): Promise<void>
  /**
   * Close the workspace's sockets. Called once, AFTER {@link close} has settled (design 3.6:
   * the sockets close last), and only by a drain: an idle composition has no socket holds.
   */
  endSockets?(reason: DrainReason): void
}

export interface WorkspaceHostCounts {
  readonly loaded: number
  /** Entries waiting for their load or loading (queued ones included). */
  readonly loading: number
  readonly draining: number
  /** Loads running now: past the gate, not yet ended. */
  readonly loadsRunning: number
  /** Loads waiting for a place in the gate. */
  readonly loadsQueued: number
  /** Loads that succeeded since the host was made. */
  readonly loads: number
  /** Compositions closed since the host was made (idle drops and drains). */
  readonly drops: number
  /** Refused acquires since the host was made, by refusal code. */
  readonly refusals: Readonly<Partial<Record<HostRefusalCode, number>>>
}

/** One loaded workspace as the operator sees it (POD-8104): its holds and its load. */
export interface HostedWorkspaceFigures {
  readonly id: WorkspaceId
  readonly state: 'loading' | 'serving' | 'draining'
  /** The holds on it now, by reason; a reason with none is left out. */
  readonly holds: Readonly<Partial<Record<HoldReason, number>>>
  /** How long its load took, in ms; undefined while it loads. */
  readonly loadMs: number | undefined
  /** When it was loaded (epoch ms of the host's clock); undefined while it loads. */
  readonly loadedAt: number | undefined
}

export interface WorkspaceHold<C> {
  readonly workspace: C
  /**
   * Idempotent. `linger: false`: this hold admitted nobody, so its end starts no idle time
   * (design 3.2). A release after the composition closed does nothing. A `permanent` hold
   * ignores it: it ends only in {@link WorkspaceHost.close}.
   */
  release(options?: { linger?: boolean }): void
}

/**
 * Why a hold is taken. `'live'` is the hold a live composition keeps on its data composition
 * for as long as it lives; it is never waited for and never broken by a drain. Acquiring it
 * is part of the live load, which continues after its callers' load waits expire.
 */
export type HoldReason =
  | 'client-socket'
  | 'daemon-socket'
  | 'request'
  | 'job'
  | 'recovery'
  | 'effect'
  | 'live'
  | 'permanent'

/**
 * Why a workspace ends in this process. `lost` (POD-8469): another process took it over, so its
 * writes here are refused (`WorkspaceOwnershipLost`); the drain ends it without waiting longer.
 * `suspended` and `deleted` (POD-8491): a suspension at level `suspended`, or at `deleting` (or
 * a finished purge), landed on it; its sockets close with 4451 or 4410.
 */
export type DrainReason =
  | 'stopping'
  | 'failed'
  | 'limit'
  | 'moved'
  | 'lost'
  | 'suspended'
  | 'deleted'

export type HostRefusalCode =
  | 'workspace_moving'
  | 'workspace_not_served'
  | 'workspace_unavailable'
  | 'workspace_held_live'
  | 'workspace_held_elsewhere'
  /** The caller waited `loadWaitMs` for the load or a close; the load goes on (POD-8093). */
  | 'workspace_loading'
  /** The host holds `maxLoaded` workspaces and none of them is idle (POD-8093). */
  | 'server_at_capacity'
  /** The workspace is suspended (POD-8491): {@link HostRefusal.suspension} says why. */
  | 'workspace_suspended'
  /** The workspace is being deleted, or was (POD-8491). */
  | 'workspace_deleted'

/**
 * What {@link WorkspaceHostOptions.exists} answers (POD-8491): served, not a workspace, or a
 * workspace its state refuses. A refusal is not a failure to back off from.
 */
export type WorkspaceAdmission =
  | boolean
  | { readonly refused: 'workspace_deleted' }
  | { readonly refused: 'workspace_suspended'; readonly suspension: SuspensionAnswer }

/** The strongest suspension of a suspended workspace, as its members are told (POD-8491). */
export interface SuspensionAnswer {
  /** Its kind: `billing`, `abuse` or `deletion`. */
  readonly kind: string
  /** The member-visible text the suspension was set with. */
  readonly message: string
}

/**
 * Another live process holds the workspace (POD-8180, design 3.2 check 2): `holder` is its id;
 * `reason` is `holder_not_answering` when its pipe only timed out.
 */
export interface HeldElsewhere {
  readonly holder: string
  readonly reason: 'workspace_held_elsewhere' | 'holder_not_answering'
}

/** The host said no. `code` is what an edge answers with. */
export class HostRefusal extends Error {
  override readonly name = 'HostRefusal'
  /** Set with the code `workspace_held_elsewhere`. */
  readonly heldElsewhere: HeldElsewhere | undefined
  /** Set with the code `workspace_suspended` (POD-8491). */
  readonly suspension: SuspensionAnswer | undefined
  constructor(
    readonly code: HostRefusalCode,
    readonly workspaceId: WorkspaceId,
    options?: { cause?: unknown; heldElsewhere?: HeldElsewhere; suspension?: SuspensionAnswer },
  ) {
    super(`${code}: workspace ${workspaceId}`, options)
    this.heldElsewhere = options?.heldElsewhere
    this.suspension = options?.suspension
  }
}

/** The host's clock, so a test drives the idle time, the backoff and the waits. */
export interface HostClock {
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface WorkspaceHostOptions<C extends Hosted> {
  /**
   * Build the workspace's composition. When it throws it must leave nothing behind: the host
   * does not clean up a half-built composition.
   */
  compose(id: WorkspaceId): Promise<C>
  /**
   * Whether this process may serve `id` at all: it is provisioned, and (POD-8491) not suspended
   * or deleted. Asked before each load, never per request: a suspension that lands on a loaded
   * workspace drains it ({@link WorkspaceHost.drain}, reason `suspended` or `deleted`).
   */
  exists(id: WorkspaceId): Promise<WorkspaceAdmission>
  /** How long a composition with no hold stays loaded. Default 60 000. */
  idleDropMs?: number
  /** How long after a failed load the next one may start. Default 5 000. */
  failedLoadBackoffMs?: number
  /** How long a drain waits for the work holds (`request`, `job`, `effect`, `recovery`). Default 10 000. */
  drainWaitMs?: number
  /** How long a drain waits for `composition.close()` before it goes on. Default 10 000. */
  closeWaitMs?: number
  /** How many compositions {@link WorkspaceHost.close} closes at once. Default 8. */
  closeConcurrency?: number
  /** At most this many loads run at once (the load gate). Absent: no gate. */
  loadConcurrency?: number
  /**
   * How long one acquire waits for a load (queued or running) or a close in progress before it
   * is refused `workspace_loading`. Internal `'live'` holds wait for the data load to finish,
   * even when a caller of the live load gave up. `'permanent'` holds are the process's own
   * start: they wait too, because a refusal would end the process and start the load over.
   * Absent: as long as it takes.
   */
  loadWaitMs?: number
  /** At most this many workspaces in the host, `permanent` ones not counted. Absent: no limit. */
  maxLoaded?: number
  clock?: HostClock
}

export const DEFAULT_IDLE_DROP_MS = 60_000
export const DEFAULT_FAILED_LOAD_BACKOFF_MS = 5_000
export const DEFAULT_DRAIN_WAIT_MS = 10_000
export const DEFAULT_CLOSE_WAIT_MS = 10_000
export const DEFAULT_CLOSE_CONCURRENCY = 8
/** Each data or live host's load gate (POD-8093): below the 5 Postgres write slots. */
export const DEFAULT_WORKSPACE_LOAD_CONCURRENCY = 4
/** Each data or live host's capacity (POD-8093). */
export const DEFAULT_WORKSPACE_MAX_LOADED = 500
/** How long a caller waits for a data or live load before `workspace_loading` (POD-8093). */
export const DEFAULT_LOAD_WAIT_MS = 15_000

/** The holds a drain waits for: work that ends by itself. Sockets end after the close. */
const WORK_HOLDS: ReadonlySet<HoldReason> = new Set(['request', 'job', 'effect', 'recovery'])

function positiveOrUndefined(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`workspace host: ${name} must be a positive integer, got ${value}`)
  return value
}

const systemClock: HostClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const handle = setTimeout(run, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

interface HoldRecord {
  readonly why: HoldReason
  released: boolean
}

interface Entry<C extends Hosted> {
  readonly id: WorkspaceId
  state: 'loading' | 'serving' | 'draining'
  /** Settles when the load ends; rejects with the load's refusal. */
  readonly loading: Promise<C>
  composition: C | undefined
  readonly holds: Set<HoldRecord>
  /** Some hold was released with `linger` not false since the load. */
  lingered: boolean
  /** When the last lingering hold ended: the start of the idle time. */
  idleSince: number
  idleTimer: unknown
  /** Set when the entry starts draining; settles when it is gone. */
  closing: Promise<void> | undefined
  /** When the load started (past the gate) and how long it took (POD-8104). */
  loadStartedAt: number
  loadMs: number | undefined
  loadedAt: number | undefined
  /** Woken at each release, for a drain waiting on holds. */
  readonly released: Set<() => void>
  /** Acquires waiting for this entry's load now. */
  waiters: number
}

/**
 * The host. See the file comment; the options are {@link WorkspaceHostOptions}'s.
 */
export class WorkspaceHost<C extends Hosted> {
  private readonly idleDropMs: number
  private readonly failedLoadBackoffMs: number
  private readonly drainWaitMs: number
  private readonly closeWaitMs: number
  private readonly closeConcurrency: number
  private readonly clock: HostClock
  private readonly entries = new Map<WorkspaceId, Entry<C>>()
  /** A workspace whose load failed: no new load before this time. */
  private readonly failedUntil = new Map<WorkspaceId, number>()
  private readonly loadedListeners = new Set<(composition: C) => void>()
  private readonly droppedListeners = new Set<
    (id: WorkspaceId, reason: DrainReason | 'idle') => void
  >()
  private loads = 0
  private drops = 0
  private closing: Promise<void> | undefined
  private readonly loadConcurrency: number | undefined
  private readonly loadWaitMs: number | undefined
  private readonly maxLoaded: number | undefined
  /** Loads past the gate and not yet ended. */
  private running = 0
  /** Loads waiting for the gate, first asked first. */
  private readonly gateQueue: (() => void)[] = []
  private readonly refused = new Map<HostRefusalCode, number>()

  constructor(private readonly options: WorkspaceHostOptions<C>) {
    this.idleDropMs = options.idleDropMs ?? DEFAULT_IDLE_DROP_MS
    this.failedLoadBackoffMs = options.failedLoadBackoffMs ?? DEFAULT_FAILED_LOAD_BACKOFF_MS
    this.drainWaitMs = options.drainWaitMs ?? DEFAULT_DRAIN_WAIT_MS
    this.closeWaitMs = options.closeWaitMs ?? DEFAULT_CLOSE_WAIT_MS
    this.closeConcurrency = Math.max(1, options.closeConcurrency ?? DEFAULT_CLOSE_CONCURRENCY)
    this.clock = options.clock ?? systemClock
    this.loadConcurrency = positiveOrUndefined(options.loadConcurrency, 'loadConcurrency')
    this.loadWaitMs = positiveOrUndefined(options.loadWaitMs, 'loadWaitMs')
    this.maxLoaded = positiveOrUndefined(options.maxLoaded, 'maxLoaded')
  }

  /** Load the workspace if needed and hold it. Refuses with a {@link HostRefusal}. */
  async acquire(id: WorkspaceId, why: HoldReason): Promise<WorkspaceHold<C>> {
    try {
      return await this.acquireOnce(id, why)
    } catch (error) {
      if (error instanceof HostRefusal)
        this.refused.set(error.code, (this.refused.get(error.code) ?? 0) + 1)
      throw error
    }
  }

  private async acquireOnce(id: WorkspaceId, why: HoldReason): Promise<WorkspaceHold<C>> {
    // ONE WAIT PER ACQUIRE (POD-8093): the load, a close in progress, or both, together.
    const deadline =
      why === 'live' || why === 'permanent' || this.loadWaitMs === undefined
        ? undefined
        : this.clock.now() + this.loadWaitMs
    for (;;) {
      if (this.closing !== undefined) throw new HostRefusal('workspace_moving', id)
      const entry = this.entries.get(id)
      if (entry === undefined) {
        const until = this.failedUntil.get(id)
        if (until !== undefined) {
          if (this.clock.now() < until) throw new HostRefusal('workspace_unavailable', id)
          this.failedUntil.delete(id)
        }
        const afterClose = why === 'permanent' ? undefined : this.makeRoom(id)
        this.startLoad(id, afterClose)
        continue
      }
      if (entry.state === 'serving') return this.hold(entry, why)
      if (entry.state === 'loading') {
        entry.waiters += 1
        try {
          await this.within(entry.loading, deadline, id)
        } finally {
          entry.waiters -= 1
        }
        continue
      }
      // Draining: wait for the close, then load a new composition.
      await this.within(entry.closing as Promise<void>, deadline, id)
    }
  }

  /**
   * `waited`, or a `workspace_loading` refusal once `deadline` passed. The thing waited for
   * goes on: a load ends serving and idles; a close ends.
   */
  private async within<T>(waited: Promise<T>, deadline: number | undefined, id: WorkspaceId) {
    if (deadline === undefined) return await waited
    const left = deadline - this.clock.now()
    if (left <= 0) throw new HostRefusal('workspace_loading', id)
    const timer = this.sleep(left)
    try {
      const outcome = await Promise.race([
        waited.then(
          () => 'done' as const,
          () => 'done' as const,
        ),
        timer.done.then(() => 'late' as const),
      ])
      if (outcome === 'late') throw new HostRefusal('workspace_loading', id)
      return await waited
    } finally {
      timer.cancel()
    }
  }

  /**
   * THE CAPACITY (POD-8093): a new workspace past `maxLoaded` takes the place of the idle one
   * that idled longest (no hold, waiting for its idle time), else is refused. Entries held
   * `permanent` and entries closing do not count. The replacement waits for the evicted
   * composition to release its resources before it loads.
   */
  private makeRoom(id: WorkspaceId): Promise<void> | undefined {
    if (this.maxLoaded === undefined) return
    let counted = 0
    let idlest: Entry<C> | undefined
    const closing: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if ([...entry.holds].some((record) => record.why === 'permanent')) continue
      if (entry.state === 'draining') {
        if (entry.closing !== undefined) closing.push(entry.closing)
        continue
      }
      counted++
      if (
        entry.state === 'serving' &&
        entry.holds.size === 0 &&
        (idlest === undefined || entry.idleSince < idlest.idleSince)
      )
        idlest = entry
    }
    if (counted < this.maxLoaded) {
      // A close already in progress still owns resources until it finishes. If these closes
      // fill the remaining places, wait for their releases before starting another load.
      if (counted + closing.length >= this.maxLoaded)
        return Promise.all(closing).then(() => undefined)
      return
    }
    if (idlest === undefined) throw new HostRefusal('server_at_capacity', id)
    return this.closeEntry(idlest, 'idle')
  }

  /** Wait for a place in the load gate; give it back with {@link leaveGate}. */
  private async enterGate(): Promise<void> {
    if (this.loadConcurrency === undefined || this.running < this.loadConcurrency) {
      this.running += 1
      return
    }
    await new Promise<void>((resolve) => this.gateQueue.push(resolve))
  }

  private leaveGate(): void {
    const next = this.gateQueue.shift()
    // The place passes straight to the next queued load: `running` stays as it is.
    if (next !== undefined) next()
    else this.running -= 1
  }

  /** Hold an already serving composition immediately, without loading or waiting. */
  holdLoaded(id: WorkspaceId, why: HoldReason): WorkspaceHold<C> | undefined {
    if (this.closing !== undefined) return undefined
    const entry = this.entries.get(id)
    return entry?.state === 'serving' ? this.hold(entry, why) : undefined
  }

  /** The composition if it is loaded and serving; never loads. */
  loaded(id: WorkspaceId): C | undefined {
    const entry = this.entries.get(id)
    return entry?.state === 'serving' ? entry.composition : undefined
  }

  /**
   * Whether this host has the workspace in memory in any state: loading, serving or draining
   * (POD-8180: a process asked whether it holds a workspace says yes until its close ended).
   */
  present(id: WorkspaceId): boolean {
    return this.entries.has(id)
  }

  /**
   * The ids of every entry, loading, serving or draining (POD-8491: a suspension that lands
   * while a workspace loads drains it once loaded).
   */
  presentIds(): readonly WorkspaceId[] {
    return [...this.entries.keys()]
  }

  /** The ids serving now. */
  loadedIds(): readonly WorkspaceId[] {
    return [...this.entries.values()]
      .filter((entry) => entry.state === 'serving')
      .map((entry) => entry.id)
  }

  /**
   * End one workspace in this process: no new holds, wait for its work holds, close it, then
   * end its sockets. Refused with `workspace_held_live`, changing nothing, while a `'live'`
   * hold is on it: the caller drains the live host's entry first, whose close releases it.
   */
  async drain(id: WorkspaceId, reason: DrainReason): Promise<void> {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    if (entry.state === 'loading') {
      try {
        await entry.loading
      } catch {
        return
      }
      await this.drain(id, reason)
      return
    }
    if (entry.state === 'serving' && [...entry.holds].some((record) => record.why === 'live'))
      throw new HostRefusal('workspace_held_live', id)
    await this.closeEntry(entry, reason)
  }

  /**
   * Drain every entry with reason `stopping`, `closeConcurrency` at a time, then refuse
   * everything. A `'live'` hold is waited for here like a work hold (the live host is closed
   * first, and its closes release them); `permanent` holds end here.
   */
  close(): Promise<void> {
    this.closing ??= this.closeAll()
    return this.closing
  }

  onLoaded(listener: (composition: C) => void): () => void {
    this.loadedListeners.add(listener)
    return () => this.loadedListeners.delete(listener)
  }

  onDropped(listener: (id: WorkspaceId, reason: DrainReason | 'idle') => void): () => void {
    this.droppedListeners.add(listener)
    return () => this.droppedListeners.delete(listener)
  }

  /** Every entry's holds by reason and its load (POD-8104: the operator's per-workspace figures). */
  figures(): HostedWorkspaceFigures[] {
    return [...this.entries.values()].map((entry) => {
      const holds: Partial<Record<HoldReason, number>> = {}
      for (const record of entry.holds) holds[record.why] = (holds[record.why] ?? 0) + 1
      return {
        id: entry.id,
        state: entry.state,
        holds,
        loadMs: entry.loadMs,
        loadedAt: entry.loadedAt,
      }
    })
  }

  /** The size of its per-workspace maps (POD-8103: the 300-cycle test reads them). */
  sizes(): { readonly entries: number; readonly failedUntil: number } {
    return { entries: this.entries.size, failedUntil: this.failedUntil.size }
  }

  counts(): WorkspaceHostCounts {
    let loaded = 0
    let loading = 0
    let draining = 0
    for (const entry of this.entries.values()) {
      if (entry.state === 'serving') loaded++
      else if (entry.state === 'loading') loading++
      else draining++
    }
    return {
      loaded,
      loading,
      draining,
      loadsRunning: this.running,
      loadsQueued: this.gateQueue.length,
      loads: this.loads,
      drops: this.drops,
      refusals: Object.fromEntries(this.refused),
    }
  }

  /** Whether a `permanent` hold is on the workspace (its limits do not apply, POD-8093). */
  permanent(id: WorkspaceId): boolean {
    const entry = this.entries.get(id)
    return entry !== undefined && [...entry.holds].some((record) => record.why === 'permanent')
  }

  private sleep(ms: number): { done: Promise<void>; cancel(): void } {
    let handle: unknown
    const done = new Promise<void>((resolve) => {
      handle = this.clock.setTimeout(resolve, Math.max(0, ms))
    })
    return { done, cancel: () => this.clock.clearTimeout(handle) }
  }

  private notify<A extends unknown[]>(listeners: Set<(...args: A) => void>, ...args: A): void {
    for (const listener of listeners) {
      try {
        listener(...args)
      } catch (error) {
        log.error('a workspace host listener threw', { err: error })
      }
    }
  }

  private startLoad(id: WorkspaceId, afterClose?: Promise<void>): void {
    // THE LOAD IS THE WORKSPACE'S WORK (POD-8104): its records, and those of every timer and
    // subscription the composition starts, name it, whoever's call caused the load.
    const loading = runWithLogContext({ workspaceId: id }, async (): Promise<C> => {
      // Reserve capacity now, but let closing compositions release their resources first:
      // a live composition still holds its data composition until its close finishes.
      if (afterClose !== undefined) await afterClose
      // THE GATE (POD-8093): the whole load, the existence check included, holds one place.
      await this.enterGate()
      entry.loadStartedAt = this.clock.now()
      try {
        let served: WorkspaceAdmission
        try {
          served = await this.options.exists(id)
        } catch (error) {
          throw new HostRefusal('workspace_unavailable', id, { cause: error })
        }
        // An unknown workspace composes nothing, and is not a failure to back off from; nor is
        // a suspended or deleted one (POD-8491).
        if (served === false) throw new HostRefusal('workspace_not_served', id)
        if (served !== true)
          throw new HostRefusal(
            served.refused,
            id,
            served.refused === 'workspace_suspended' ? { suspension: served.suspension } : {},
          )
        try {
          return await this.options.compose(id)
        } catch (error) {
          // Another process holds it: not a failure of this one, so no backoff (POD-8180).
          if (error instanceof HostRefusal && error.code === 'workspace_held_elsewhere') throw error
          throw new HostRefusal('workspace_unavailable', id, { cause: error })
        }
      } finally {
        this.leaveGate()
      }
    })
    const entry: Entry<C> = {
      id,
      state: 'loading',
      loading,
      composition: undefined,
      holds: new Set(),
      lingered: false,
      idleSince: 0,
      idleTimer: undefined,
      closing: undefined,
      released: new Set(),
      loadStartedAt: this.clock.now(),
      loadMs: undefined,
      loadedAt: undefined,
      waiters: 0,
    }
    this.entries.set(id, entry)
    // Registered before any caller awaits the load, so the entry is serving (or gone) by the
    // time a caller's continuation looks at it.
    entry.loading.then(
      (composition) => {
        entry.composition = composition
        entry.state = 'serving'
        entry.loadedAt = this.clock.now()
        entry.loadMs = entry.loadedAt - entry.loadStartedAt
        this.loads += 1
        this.notify(this.loadedListeners, composition)
        // EVERY CALLER GAVE UP (POD-8093): the load idles from now, so a retry finds it.
        if (entry.waiters === 0 && entry.holds.size === 0) {
          entry.lingered = true
          entry.idleSince = this.clock.now()
          this.scheduleIdle(entry)
        }
      },
      (error: unknown) => {
        if (this.entries.get(id) === entry) this.entries.delete(id)
        if (error instanceof HostRefusal && error.code === 'workspace_unavailable') {
          this.failedUntil.set(id, this.clock.now() + this.failedLoadBackoffMs)
          log.warn('a workspace failed to load', { workspaceId: id, err: error.cause })
        }
      },
    )
  }

  private hold(entry: Entry<C>, why: HoldReason): WorkspaceHold<C> {
    const record: HoldRecord = { why, released: false }
    entry.holds.add(record)
    this.cancelIdle(entry)
    return {
      workspace: entry.composition as C,
      release: (releaseOptions) => {
        if (record.released || why === 'permanent') return
        record.released = true
        entry.holds.delete(record)
        for (const wake of [...entry.released]) wake()
        // Released after the close began: a socket's late release, say. Nothing to do.
        if (entry.state !== 'serving' || this.entries.get(entry.id) !== entry) return
        if (releaseOptions?.linger !== false) {
          entry.lingered = true
          entry.idleSince = this.clock.now()
        }
        if (entry.holds.size === 0) this.scheduleIdle(entry)
      },
    }
  }

  private cancelIdle(entry: Entry<C>): void {
    if (entry.idleTimer === undefined) return
    this.clock.clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  /**
   * No hold is left. A composition that admitted nobody drops at once; one that did drops
   * `idleDropMs` after its last lingering release, which a later `linger: false` release
   * does not move.
   */
  private scheduleIdle(entry: Entry<C>): void {
    this.cancelIdle(entry)
    const remaining = entry.lingered ? entry.idleSince + this.idleDropMs - this.clock.now() : 0
    if (remaining <= 0) {
      void this.closeEntry(entry, 'idle')
      return
    }
    // A host timer: created outside any workspace's log context (POD-8104), whoever released
    // the last hold. The close it starts enters the workspace's own.
    entry.idleTimer = runOutsideLogContext(() =>
      this.clock.setTimeout(() => {
        entry.idleTimer = undefined
        if (entry.state === 'serving' && entry.holds.size === 0) void this.closeEntry(entry, 'idle')
      }, remaining),
    )
  }

  /** Wait until no hold of `entry` matches `waited`, or `ms` passed. False on the timeout. */
  private async waitForHolds(
    entry: Entry<C>,
    waited: (record: HoldRecord) => boolean,
    ms: number,
  ): Promise<boolean> {
    const deadline = this.clock.now() + ms
    while ([...entry.holds].some(waited)) {
      const left = deadline - this.clock.now()
      if (left <= 0) return false
      const timer = this.sleep(left)
      let wake: () => void = () => undefined
      const woken = new Promise<void>((resolve) => {
        wake = resolve
      })
      entry.released.add(wake)
      try {
        await Promise.race([woken, timer.done])
      } finally {
        entry.released.delete(wake)
        timer.cancel()
      }
    }
    return true
  }

  /** `composition.close()`, bounded by `closeWaitMs`; a timeout or a failure is logged. */
  private async closeComposition(entry: Entry<C>, reason: DrainReason | 'idle'): Promise<void> {
    const composition = entry.composition as C
    const timer = this.sleep(this.closeWaitMs)
    try {
      const outcome = await Promise.race([
        // The close is the workspace's work: its records name it (POD-8104).
        runWithLogContext({ workspaceId: entry.id }, () => composition.close()).then(
          () => 'closed' as const,
          (error: unknown) => {
            log.error('a workspace composition failed to close', {
              workspaceId: entry.id,
              reason,
              err: error,
            })
            return 'failed' as const
          },
        ),
        timer.done.then(() => 'timeout' as const),
      ])
      if (outcome === 'timeout')
        log.error('a workspace composition did not close in time', {
          workspaceId: entry.id,
          reason,
          closeWaitMs: this.closeWaitMs,
        })
    } finally {
      timer.cancel()
    }
  }

  /**
   * The drop and the drain (design 3.6), in this order: no new holds; wait for the work holds
   * (and, when the host stops, the `'live'` hold); close the composition with its sockets
   * still open; THEN end its sockets; remove the entry; tell the listeners.
   */
  private closeEntry(entry: Entry<C>, reason: DrainReason | 'idle'): Promise<void> {
    if (entry.closing !== undefined) return entry.closing
    entry.state = 'draining'
    this.cancelIdle(entry)
    entry.closing = (async () => {
      if (reason !== 'idle') {
        const waitsForLive = reason === 'stopping'
        const finished = await this.waitForHolds(
          entry,
          (record) => WORK_HOLDS.has(record.why) || (waitsForLive && record.why === 'live'),
          this.drainWaitMs,
        )
        if (!finished)
          log.warn('a workspace drain went on with holds still open', {
            workspaceId: entry.id,
            reason,
            holds: [...entry.holds].map((record) => record.why),
          })
      }
      await this.closeComposition(entry, reason)
      // An idle composition has no hold, so no socket: there is nothing to end.
      if (reason !== 'idle') {
        try {
          runWithLogContext({ workspaceId: entry.id }, () =>
            entry.composition?.endSockets?.(reason),
          )
        } catch (error) {
          log.error('ending the sockets of a workspace composition failed', {
            workspaceId: entry.id,
            reason,
            err: error,
          })
        }
      }
      if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
      this.drops += 1
      this.notify(this.droppedListeners, entry.id, reason)
    })()
    return entry.closing
  }

  private async closeAll(): Promise<void> {
    for (;;) {
      const pending = [...this.entries.values()]
      if (pending.length === 0) return
      let next = 0
      const worker = async (): Promise<void> => {
        while (next < pending.length) {
          const entry = pending[next++] as Entry<C>
          if (entry.state === 'loading') {
            try {
              await entry.loading
            } catch {
              continue
            }
          }
          await this.closeEntry(entry, 'stopping')
        }
      }
      const workers = Math.min(this.closeConcurrency, pending.length)
      await Promise.all(Array.from({ length: workers }, worker))
    }
  }
}
