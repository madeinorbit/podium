/**
 * THE WORKSPACE WAKE-UP [POD-7292, POD-6954 design 4.2 and 4.13].
 *
 * One question, asked by every process that serves a workspace's sockets: "tell me when
 * workspace W has new log rows". The answer is a signal with no data in it. A woken
 * subscriber reads the rows after its own cursor from the database, which is the only
 * source of truth, so a signal that is lost, repeated or early is never wrong: a lost one
 * only delays delivery until the next signal or the poll.
 *
 * - {@link WorkspaceWakeUps.publish} is called AFTER a write committed log rows. The store
 *   calls it from a post-commit effect of every change-log append, so no caller of the
 *   store calls it, and nobody names the transport.
 * - {@link WorkspaceWakeUps.subscribe} registers a callback for one workspace.
 *
 * THE TRANSPORTS, chosen by the store's engine when the database opens (`StoreDatabase`):
 *
 * - Postgres may be many processes: `pgWakeUpTransport` (`workspace-wake-up-pg.ts`),
 *   `LISTEN` on one dedicated connection per process and `NOTIFY` sent after the commit as
 *   its own statement, never inside a write transaction.
 * - A SQLite file may have several writers too (POD-7704): `localWakeUpTransport`
 *   (`workspace-wake-up-local.ts`), a local socket the booting store serves and every other
 *   writer connects to, which behaves as the Postgres one does.
 * - An in-memory SQLite store (tests) has one connection: {@link inProcessWakeUpTransport}.
 *
 * THE POLL, in each: while a workspace has subscribers this process reads its feed head
 * every {@link DEFAULT_WAKE_UP_POLL_MS} with ONE batched read for all of them
 * (`wake-up-reads.ts`), and wakes the subscribers of each head that moved. The transport
 * asks for one more poll whenever its listener (re)connects, because notifications sent
 * while it was away are gone.
 *
 * A SECOND SIGNAL, FOR MACHINE NUDGES (POD-7688, `modules/machine-nudges`). A nudge writes no
 * log row, and its reader (the nudge hub) must not read on every ordinary write. So it rides
 * the same transport as a signal of its own kind ({@link WakeUpSignal}): published only after
 * a commit that raised a nudge, delivered only to {@link WorkspaceWakeUps.subscribeMachineNudges}
 * listeners. A nudge moves no head, so the poll reads the counters themselves (POD-8303): a
 * nudge hub that subscribes with a {@link MachineNudgePoll} names the machines whose socket it
 * holds, the poll's one statement reads their counters with the heads, and the hub hands them
 * over. This hub also wakes its nudge listeners whenever the transport (re)connects.
 *
 * A THIRD SIGNAL, FOR MEMBER ACCESS (POD-7288). A change of a member's access (disabled,
 * removed, a new role) does not always write a log row, and the sockets of that member may be
 * on any process. It rides the same transport as a signal of its own kind, published after the
 * commit that stepped the member's authorization generation, and names the member as well as
 * the workspace ({@link memberAccessKey}). The listener reads the member's row: the signal is a
 * hint, the row the truth. Like a nudge it moves no head, so its listeners poll themselves, and
 * this hub wakes them with no member (read every member you hold) when the transport
 * (re)connects.
 *
 * A FOURTH SIGNAL, FOR JOBS (POD-7291). A job scheduled due now (or soon) should start within
 * the wake-up latency, not at the runner's next poll. Its key is the workspace id (`''` for an
 * install-level job), but the runners listen for every workspace at once
 * ({@link WorkspaceWakeUps.subscribeJobs}): a background worker serves them all. Like a nudge
 * it moves no head; the runners poll themselves, and this hub wakes them when the transport
 * (re)connects.
 *
 * PUBLISHING IS BATCHED PER TICK. Workspace ids published in the same turn of the event
 * loop go out as one transport send, and while one send is in flight the next ids wait for
 * it, so a burst of commits costs one `NOTIFY` statement, not one each. On Postgres every
 * commit that notifies takes one global lock; fewer such commits is the point.
 */

import { createLogger } from '@podium/logger'
import type { MachineId, UserId, WorkspaceId } from '@podium/model'
import { bindLogContext, runOutsideLogContext } from '../workspace-log-context'
import type { PolledMachine, PolledMachineNudge, WakeUpPoll } from './wake-up-reads'

const log = createLogger('server:wake-up')

/**
 * Off-feed effect records use `publishEffects` after commit, carrying workspace and ids on
 * the same transport. Local refresh re-reads them; the effect sweep heals a lost signal.
 * Their values remain outside the client change log, and they add no head read or poll.
 */
/**
 * The poll's default period. Seconds, not milliseconds, on purpose: the poll only bounds
 * how late a LOST signal is healed, and signals are rarely lost (a dropped listener
 * connection, a notifier error). Its cost is one indexed read per process per period,
 * whatever the number of workspaces it serves: at 5 s that is a fifth of a statement per
 * second per process, 12 a minute (POD-8303; it was 3 s, 20 a minute). A lost signal is healed
 * within one period and the read: about 5 s. Shorter buys faster healing of a rare loss for
 * constant load on the database; longer makes a lost signal visible to a person as a stale
 * screen.
 */
export const DEFAULT_WAKE_UP_POLL_MS = 5_000

/**
 * Postgres NOTIFY has no sender ACL. Keep normal bursts immediate, but bound the reads a
 * database peer can cause: 20 precise hints per second, then one broad refresh per kind.
 * The trailing refresh includes changes whose precise hints were coalesced (POD-8751).
 */
const RECEIVE_WINDOW_MS = 1_000
const RECEIVE_BURST = 20

/** The poll period, by environment (operators and tests). */
export const WAKE_UP_POLL_MS_ENV = 'PODIUM_WAKE_UP_POLL_MS'

/** Called when a workspace may have new log rows. Carries nothing; read after your cursor. */
export type WakeUpSource = 'signal' | 'poll'
export type WakeUpListener = (source?: WakeUpSource) => void

/**
 * Called when a member's access in the workspace may have changed: read their row again. No
 * member means "any of them": the transport reconnected and a signal may have been lost.
 */
export type MemberAccessWakeUpListener = (memberId: UserId | undefined) => void

/**
 * Called when a job may have come due: the workspace it was scheduled for (`''` for an
 * install-level job), or none after a reconnect. A hint; the runner reads the queue.
 */
export type JobWakeUpListener = (workspace: string | undefined) => void

/**
 * A workspace's state changed (POD-8490): a suspension was set or lifted. Called with the
 * workspace's id, or with none when the transport (re)connects: then re-read every workspace
 * the listener cares about.
 */
export type WorkspaceStateWakeUpListener = (workspaceId: WorkspaceId | undefined) => void

/** Off-feed effect ids changed; undefined after a reconnect means re-read all. */
export type EffectWakeUpListener = (ids: readonly string[] | undefined) => void

/** Credential ids changed (a secret or a status); undefined after a reconnect means all. */
export type CredentialWakeUpListener = (ids: readonly string[] | undefined) => void

/**
 * Saved readings changed (POD-8050): each name is `<topic> <record id>`
 * ({@link savedReadingName}); undefined after a reconnect means re-read every one held.
 */
export type SavedReadingWakeUpListener = (names: readonly string[] | undefined) => void

/**
 * A machine's `machine_links` row (POD-8030) was written or deleted (POD-8050): each id is a
 * machine's; undefined after a reconnect means any link may have changed.
 */
export type MachineLinkWakeUpListener = (machineIds: readonly string[] | undefined) => void

/**
 * A client app's log level, or what its socket holder did with it, changed (POD-8164): the
 * name says which (`raise`, `reached`); undefined after a reconnect means re-read both.
 */
export type ClientLogLevelWakeUpListener = (names: readonly string[] | undefined) => void

/** The signals that carry a workspace and a list of names, each reaching its own listeners. */
type NamedSignal = 'saved-reading' | 'machine-link' | 'client-log-level'
const NAMED_SIGNALS: readonly NamedSignal[] = ['saved-reading', 'machine-link', 'client-log-level']
const isNamedSignal = (signal: WakeUpSignal): signal is NamedSignal =>
  (NAMED_SIGNALS as readonly WakeUpSignal[]).includes(signal)

/** The name a `saved-reading` signal carries for one record's value of one topic. */
export function savedReadingName(topic: string, recordId: string): string {
  return `${topic} ${recordId}`
}

/** A {@link savedReadingName} read back; undefined for anything else. */
export function parseSavedReadingName(
  name: string,
): { topic: string; recordId: string } | undefined {
  const at = name.indexOf(' ')
  if (at <= 0 || at === name.length - 1) return undefined
  return { topic: name.slice(0, at), recordId: name.slice(at + 1) }
}

/**
 * What a signal says about its workspace: `log`, new log rows; `machine-nudge`, a machine's
 * nudge counter may have moved (POD-7688); `member-access`, a member's access may have changed
 * (POD-7288); `effect`, an off-feed effect changed; `credential`, a credential's secret or status changed
 * (POD-8106: credentials are no client records, so no log row says so); `saved-reading`, a
 * saved reading's value changed (POD-8050); `machine-link`, a machine's link row was written
 * or deleted (POD-8050); `client-log-level`, a client app's log level or its socket holder's
 * answer was saved (POD-8164); `workspace-state`, a workspace's suspensions changed (POD-8490). Each
 * reaches only its own listeners.
 */
export type WakeUpSignal =
  | 'log'
  | 'machine-nudge'
  | 'member-access'
  | 'job'
  | 'visibility'
  | 'effect'
  | 'credential'
  | 'saved-reading'
  | 'machine-link'
  | 'client-log-level'
  | 'workspace-state'

/**
 * What a signal carries. `log` and `machine-nudge` carry the workspace id itself;
 * `member-access` carries {@link memberAccessKey}; `effect` and `credential` carry their
 * workspace and id.
 * Transports pass the key through as text.
 */
export type WakeUpKey = string

/** The key of a `member-access` signal: the workspace and the member, as one JSON text. */
export function memberAccessKey(workspaceId: WorkspaceId, memberId: UserId): WakeUpKey {
  return JSON.stringify([workspaceId, memberId])
}

/**
 * The key of a `job` signal: the workspace id, or {@link INSTALL_JOB_KEY} for an install-level
 * job (a transport carries no empty key).
 */
function jobKey(workspace: string): WakeUpKey {
  return workspace === '' ? INSTALL_JOB_KEY : workspace
}

/** The `job` signal's key of an install-level job. */
export const INSTALL_JOB_KEY = '-install-'

/**
 * A named key read back: its workspace and id. Elements after the second are the next build's
 * (POD-8484: two consecutive builds share the transport during a rolling deploy) and are ignored.
 */
export function parseNamedKey(
  key: WakeUpKey,
): { workspaceId: WorkspaceId; id: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed) || parsed.length < 2) return undefined
    const [workspaceId, id] = parsed as unknown[]
    if (typeof workspaceId !== 'string' || typeof id !== 'string') return undefined
    return { workspaceId: workspaceId as WorkspaceId, id }
  } catch {
    return undefined
  }
}

/** An off-feed effect's workspace and id; no record values travel on the signal. */
function effectKey(workspaceId: WorkspaceId, id: string): WakeUpKey {
  return JSON.stringify([workspaceId, id])
}

/** "Tell me when workspace W has new log rows" (design 4.2). */
export interface WorkspaceWakeUps {
  /** Call `listener` whenever `workspaceId` may have new log rows. Returns the unsubscribe. */
  subscribe(workspaceId: WorkspaceId, listener: WakeUpListener): () => void
  /**
   * Tell every process that `workspaceId` has new log rows. Only after the commit: the
   * store calls this from a post-commit effect, and nothing else needs to.
   */
  publish(workspaceId: WorkspaceId): void
  /**
   * Call `listener` whenever a machine nudge of `workspaceId` may have been raised, and when
   * the transport (re)connects. Never on an ordinary write. With `poll`, each poll also reads
   * the counters of the machines it names and hands them to it (POD-8303). Returns the
   * unsubscribe.
   */
  subscribeMachineNudges(
    workspaceId: WorkspaceId,
    listener: WakeUpListener,
    poll?: MachineNudgePoll,
  ): () => void
  /** Tell every process a nudge of `workspaceId` was raised. Only after its commit. */
  publishMachineNudge(workspaceId: WorkspaceId): void
  /**
   * Call `listener` whenever a member's access in `workspaceId` may have changed, and with no
   * member when the transport (re)connects. Returns the unsubscribe.
   */
  subscribeMemberAccess(workspaceId: WorkspaceId, listener: MemberAccessWakeUpListener): () => void
  /** Tell every process `memberId`'s access in `workspaceId` changed. Only after its commit. */
  publishMemberAccess(workspaceId: WorkspaceId, memberId: UserId): void
  /**
   * POD-7766 — call `listener` whenever a commit moved a person's access in `workspaceId` (a
   * share granted or withdrawn), and with no member when the transport (re)connects. Keyed as
   * a member-access signal, but its own kind: it costs no member-row read and no sign-in check.
   */
  subscribeVisibility(workspaceId: WorkspaceId, listener: MemberAccessWakeUpListener): () => void
  /** Tell every process `memberId`'s access moved in `workspaceId`. Only after its commit. */
  publishVisibility(workspaceId: WorkspaceId, memberId: UserId): void
  /**
   * Call `listener` whenever a job of any workspace may have come due (POD-7291), and with no
   * workspace when the transport (re)connects. Returns the unsubscribe.
   */
  subscribeJobs(listener: JobWakeUpListener): () => void
  /** Tell every process a job of `workspace` was scheduled. Only after its commit. */
  publishJob(workspace: string): void
  /**
   * POD-8490 — call `listener` whenever a workspace's suspensions changed, in any process, and
   * with none when the transport (re)connects. Every workspace at once. Returns the unsubscribe.
   */
  subscribeWorkspaceState(listener: WorkspaceStateWakeUpListener): () => void
  /** Tell every process `workspaceId`'s state changed. Only after its commit. */
  publishWorkspaceState(workspaceId: WorkspaceId): void
  /** Off-feed effects use the same transport without adding client change-log rows. */
  subscribeEffects(workspaceId: WorkspaceId, listener: EffectWakeUpListener): () => void
  /** Only after the effect write's outermost commit. */
  publishEffects(workspaceId: WorkspaceId, ids: readonly string[]): void
  /**
   * POD-8106 — call `listener` whenever a credential's secret or status in `workspaceId` may have
   * changed, and with no ids when the transport (re)connects. No secret travels.
   */
  subscribeCredentials(workspaceId: WorkspaceId, listener: CredentialWakeUpListener): () => void
  /** Only after the credential write's outermost commit. */
  publishCredentials(workspaceId: WorkspaceId, ids: readonly string[]): void
  /**
   * Saved readings (POD-8050) have no log row: after the commit that saved a value, its name
   * goes to every process, whose watchers of the key read it again. Returns the unsubscribe.
   */
  subscribeSavedReadings(workspaceId: WorkspaceId, listener: SavedReadingWakeUpListener): () => void
  publishSavedReadings(workspaceId: WorkspaceId, names: readonly string[]): void
  /**
   * A machine's `machine_links` row was written or deleted (POD-8050): after the write, the
   * machine's id goes to every process, whose saved readings of it are judged again.
   */
  subscribeMachineLinks(workspaceId: WorkspaceId, listener: MachineLinkWakeUpListener): () => void
  publishMachineLinks(workspaceId: WorkspaceId, machineIds: readonly string[]): void
  /**
   * A client app's log level (POD-8164) has no log row: after the commit that saved the raise
   * (`raise`) or the socket holder's answer (`reached`), the name goes to every process.
   */
  subscribeClientLogLevels(
    workspaceId: WorkspaceId,
    listener: ClientLogLevelWakeUpListener,
  ): () => void
  publishClientLogLevels(workspaceId: WorkspaceId, names: readonly string[]): void
  /** Stop the poll and the transport. Idempotent. */
  close(): Promise<void>
}

/**
 * How signals travel between processes. `listen` starts receiving (lazily, at the first
 * subscription); `onReady` runs each time the listener is (re)connected, after which
 * anything sent is received, so the hub polls once to cover what was sent before.
 */
export interface WakeUpTransport {
  readonly kind: 'in-process' | 'postgres' | 'local-socket'
  listen(
    receive: (key: WakeUpKey, signal: WakeUpSignal) => void,
    onReady: () => void,
    onDisconnected?: () => void,
  ): void
  /**
   * Send one `signal` per key ({@link WakeUpKey}). Keys are distinct. Rejects when the signals
   * could not be sent.
   */
  send(keys: readonly WakeUpKey[], signal: WakeUpSignal): Promise<void>
  close(): Promise<void>
}

/**
 * One poll's read, in one statement: the feed heads of the listed workspaces (an absent id has
 * no feed) and every nudge counter of the listed machines (POD-8303).
 */
export type WakeUpPollReader = (
  workspaceIds: readonly WorkspaceId[],
  machines: readonly PolledMachine[],
) => Promise<WakeUpPoll>

/** A nudge hub's part in the poll (POD-8303): the machines it reads, and where their counters go. */
export interface MachineNudgePoll {
  /** The workspace's machines whose daemon socket is in this process now. */
  machines(): readonly MachineId[]
  /** Each poll's counters of those machines (none when they have no counter). */
  counters(rows: readonly PolledMachineNudge[]): void
}

interface NudgeSubscriber {
  readonly wake: WakeUpListener
  readonly poll: MachineNudgePoll | undefined
}

export interface WakeUpHubOptions {
  readonly transport: WakeUpTransport
  readonly read: WakeUpPollReader
  /** The poll period; `0` turns the periodic poll off (the reconnect poll still runs). */
  readonly pollIntervalMs?: number
  /**
   * `tick` (the default) sends the ids of one event-loop turn together and waits for the
   * send in flight. `each` sends every publish on its own, for the measurement only.
   */
  readonly batching?: 'tick' | 'each'
}

interface Subscription {
  readonly listeners: Set<WakeUpListener>
  /** The head the last poll saw; undefined until a poll has seen it. */
  head: number | undefined
  /**
   * Listeners added since this workspace's subscribers were last woken. The next poll wakes
   * them even when the head has not moved: a signal may have been lost between such a
   * listener's own read and its subscribing, and the head that write moved may already be the
   * one a poll saw for the listeners before it. Without this, a listener joining a
   * subscription another long-lived listener already holds never got the first-poll wake-up
   * a new subscription gets.
   */
  readonly unpolled: Set<WakeUpListener>
}

interface ReceiveWindow {
  delivered: number
  readonly pending: Set<WakeUpSignal>
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * The subscriber side and the publish side over one transport. One per process (one per
 * `StoreDatabase`).
 */
export class WakeUpHub implements WorkspaceWakeUps {
  private readonly subscriptions = new Map<WorkspaceId, Subscription>()
  private readonly pollIntervalMs: number
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private polling: Promise<void> | undefined
  private pollAgain = false
  private listening = false
  private connected = false
  private closed = false

  /** The machine-nudge listeners per workspace, with their part in the poll: see the file header. */
  private readonly nudgeListeners = new Map<WorkspaceId, Set<NudgeSubscriber>>()
  /** The member-access listeners per workspace. No head, no poll, like the nudges'. */
  private readonly memberAccessListeners = new Map<WorkspaceId, Set<MemberAccessWakeUpListener>>()
  /** POD-7766 — the visibility signal's listeners, by workspace. */
  private readonly visibilityListeners = new Map<WorkspaceId, Set<MemberAccessWakeUpListener>>()

  /** The job listeners, for every workspace at once. */
  private readonly jobListeners = new Set<JobWakeUpListener>()
  /** The workspace-state listeners (POD-8490), for every workspace at once. */
  private readonly workspaceStateListeners = new Set<WorkspaceStateWakeUpListener>()
  private readonly effectListeners = new Map<WorkspaceId, Set<EffectWakeUpListener>>()
  private readonly credentialListeners = new Map<WorkspaceId, Set<CredentialWakeUpListener>>()
  /** The listeners of each named signal ({@link NamedSignal}), per workspace. */
  private readonly namedListeners = new Map<
    NamedSignal,
    Map<WorkspaceId, Set<(names: readonly string[] | undefined) => void>>
  >(NAMED_SIGNALS.map((signal) => [signal, new Map()]))

  private pending = new Set<WorkspaceId>()
  private pendingNudges = new Set<WorkspaceId>()
  private pendingMemberAccess = new Set<WakeUpKey>()
  private pendingVisibility = new Set<WakeUpKey>()
  private pendingJobs = new Set<WakeUpKey>()
  private pendingWorkspaceStates = new Set<WakeUpKey>()
  private pendingEffects = new Set<WakeUpKey>()
  private pendingCredentials = new Set<WakeUpKey>()
  private pendingNamed = new Map<NamedSignal, Set<WakeUpKey>>()
  private flushImmediate: ReturnType<typeof setImmediate> | undefined
  private sending: Promise<void> | undefined

  /**
   * Only subscribed workspaces enter this map, never arbitrary peer-supplied ids. Jobs and
   * workspace states have process-wide listeners, so they share the undefined bucket:
   * rotating workspace ids must not bypass their limit or grow memory. No named ids survive.
   */
  private readonly receiveWindows = new Map<WorkspaceId | undefined, ReceiveWindow>()

  constructor(private readonly options: WakeUpHubOptions) {
    this.pollIntervalMs = Math.max(0, Math.floor(options.pollIntervalMs ?? DEFAULT_WAKE_UP_POLL_MS))
  }

  get transportKind(): WakeUpTransport['kind'] {
    return this.options.transport.kind
  }

  /** Start the process listener even before its first workspace is loaded. */
  start(): void {
    if (!this.closed) this.startListening()
  }

  /** A dropped listener is covered by the feed poll when polling is enabled. */
  ready(): boolean {
    return !this.closed && this.listening && (this.connected || this.pollIntervalMs > 0)
  }

  /**
   * THE SIZE OF EACH OF ITS MAPS AND SETS (POD-8103): the entries of `process-state.ts` this hub
   * holds, for the test that loads and drops 300 workspaces.
   */
  sizes(): Readonly<Record<string, number>> {
    return {
      subscriptions: this.subscriptions.size,
      nudgeListeners: this.nudgeListeners.size,
      memberAccessListeners: this.memberAccessListeners.size,
      visibilityListeners: this.visibilityListeners.size,
      effectListeners: this.effectListeners.size,
      credentialListeners: this.credentialListeners.size,
      pending: this.pending.size,
      pendingNudges: this.pendingNudges.size,
      pendingMemberAccess: this.pendingMemberAccess.size,
      pendingVisibility: this.pendingVisibility.size,
      pendingJobs: this.pendingJobs.size,
      pendingWorkspaceStates: this.pendingWorkspaceStates.size,
      pendingEffects: this.pendingEffects.size,
      pendingCredentials: this.pendingCredentials.size,
      receiveWindows: this.receiveWindows.size,
    }
  }

  /** How many listeners `workspaceId` has in this hub, of every kind (POD-8102 diagnostics). */
  subscriberCount(workspaceId: WorkspaceId): number {
    let count = this.subscriptions.get(workspaceId)?.listeners.size ?? 0
    for (const listeners of [
      this.nudgeListeners,
      this.memberAccessListeners,
      this.visibilityListeners,
      this.effectListeners,
      this.credentialListeners,
    ])
      count += listeners.get(workspaceId)?.size ?? 0
    return count
  }

  subscribe(workspaceId: WorkspaceId, given: WakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    // Called back later from the hub's poll or transport: in the subscriber's log context.
    const listener = bindLogContext(given)
    let subscription = this.subscriptions.get(workspaceId)
    if (subscription === undefined) {
      subscription = { listeners: new Set(), head: undefined, unpolled: new Set() }
      this.subscriptions.set(workspaceId, subscription)
    }
    subscription.listeners.add(listener)
    subscription.unpolled.add(listener)
    this.startListening()
    this.startPolling()
    return () => {
      const current = this.subscriptions.get(workspaceId)
      if (current === undefined || !current.listeners.delete(listener)) return
      current.unpolled.delete(listener)
      if (current.listeners.size === 0) this.subscriptions.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
      if (!this.pollsAnything()) this.stopPolling()
    }
  }

  publish(workspaceId: WorkspaceId): void {
    if (this.closed) return
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([workspaceId], 'log'))
      return
    }
    this.pending.add(workspaceId)
    this.scheduleFlush()
  }

  subscribeMachineNudges(
    workspaceId: WorkspaceId,
    given: WakeUpListener,
    poll?: MachineNudgePoll,
  ): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    // Called back later from the hub's poll or transport: in the subscriber's log context.
    const subscriber: NudgeSubscriber = {
      wake: bindLogContext(given),
      poll:
        poll === undefined
          ? undefined
          : { machines: () => poll.machines(), counters: bindLogContext(poll.counters.bind(poll)) },
    }
    let subscribers = this.nudgeListeners.get(workspaceId)
    if (subscribers === undefined) {
      subscribers = new Set()
      this.nudgeListeners.set(workspaceId, subscribers)
    }
    subscribers.add(subscriber)
    this.startListening()
    if (poll !== undefined) this.startPolling()
    return () => {
      const current = this.nudgeListeners.get(workspaceId)
      if (current === undefined || !current.delete(subscriber)) return
      if (current.size === 0) this.nudgeListeners.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
      if (!this.pollsAnything()) this.stopPolling()
    }
  }

  /** Whether a poll has anything to read: a subscribed feed, or a nudge hub's machines. */
  private pollsAnything(): boolean {
    if (this.subscriptions.size > 0) return true
    for (const subscribers of this.nudgeListeners.values())
      for (const subscriber of subscribers) if (subscriber.poll !== undefined) return true
    return false
  }

  publishMachineNudge(workspaceId: WorkspaceId): void {
    if (this.closed) return
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([workspaceId], 'machine-nudge'))
      return
    }
    this.pendingNudges.add(workspaceId)
    this.scheduleFlush()
  }

  subscribeMemberAccess(workspaceId: WorkspaceId, given: MemberAccessWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    let listeners = this.memberAccessListeners.get(workspaceId)
    if (listeners === undefined) {
      listeners = new Set()
      this.memberAccessListeners.set(workspaceId, listeners)
    }
    listeners.add(listener)
    this.startListening()
    return () => {
      const current = this.memberAccessListeners.get(workspaceId)
      if (current === undefined || !current.delete(listener)) return
      if (current.size === 0) this.memberAccessListeners.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
    }
  }

  publishMemberAccess(workspaceId: WorkspaceId, memberId: UserId): void {
    if (this.closed) return
    const key = memberAccessKey(workspaceId, memberId)
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([key], 'member-access'))
      return
    }
    this.pendingMemberAccess.add(key)
    this.scheduleFlush()
  }

  subscribeVisibility(workspaceId: WorkspaceId, given: MemberAccessWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    let listeners = this.visibilityListeners.get(workspaceId)
    if (listeners === undefined) {
      listeners = new Set()
      this.visibilityListeners.set(workspaceId, listeners)
    }
    listeners.add(listener)
    this.startListening()
    return () => {
      const current = this.visibilityListeners.get(workspaceId)
      if (current === undefined || !current.delete(listener)) return
      if (current.size === 0) this.visibilityListeners.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
    }
  }

  publishVisibility(workspaceId: WorkspaceId, memberId: UserId): void {
    if (this.closed) return
    const key = memberAccessKey(workspaceId, memberId)
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([key], 'visibility'))
      return
    }
    this.pendingVisibility.add(key)
    this.scheduleFlush()
  }

  subscribeJobs(given: JobWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    this.jobListeners.add(listener)
    this.startListening()
    return () => {
      this.jobListeners.delete(listener)
      this.releaseReceiveWindowIfUnused(undefined)
    }
  }

  publishJob(workspace: string): void {
    if (this.closed) return
    const key = jobKey(workspace)
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([key], 'job'))
      return
    }
    this.pendingJobs.add(key)
    this.scheduleFlush()
  }

  subscribeWorkspaceState(given: WorkspaceStateWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    this.workspaceStateListeners.add(listener)
    this.startListening()
    return () => {
      this.workspaceStateListeners.delete(listener)
      this.releaseReceiveWindowIfUnused(undefined)
    }
  }

  publishWorkspaceState(workspaceId: WorkspaceId): void {
    if (this.closed) return
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send([workspaceId], 'workspace-state'))
      return
    }
    this.pendingWorkspaceStates.add(workspaceId)
    this.scheduleFlush()
  }

  subscribeEffects(workspaceId: WorkspaceId, given: EffectWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    let listeners = this.effectListeners.get(workspaceId)
    if (listeners === undefined) {
      listeners = new Set()
      this.effectListeners.set(workspaceId, listeners)
    }
    listeners.add(listener)
    this.startListening()
    return () => {
      const current = this.effectListeners.get(workspaceId)
      if (current === undefined || !current.delete(listener)) return
      if (current.size === 0) this.effectListeners.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
    }
  }

  publishEffects(workspaceId: WorkspaceId, ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return
    const keys = [...new Set(ids)].map((id) => effectKey(workspaceId, id))
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send(keys, 'effect'))
      return
    }
    for (const key of keys) this.pendingEffects.add(key)
    this.scheduleFlush()
  }

  subscribeCredentials(workspaceId: WorkspaceId, given: CredentialWakeUpListener): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const listener = bindLogContext(given)
    let listeners = this.credentialListeners.get(workspaceId)
    if (listeners === undefined) {
      listeners = new Set()
      this.credentialListeners.set(workspaceId, listeners)
    }
    listeners.add(listener)
    this.startListening()
    return () => {
      const current = this.credentialListeners.get(workspaceId)
      if (current === undefined || !current.delete(listener)) return
      if (current.size === 0) this.credentialListeners.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
    }
  }

  publishCredentials(workspaceId: WorkspaceId, ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return
    const keys = [...new Set(ids)].map((id) => effectKey(workspaceId, id))
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send(keys, 'credential'))
      return
    }
    for (const key of keys) this.pendingCredentials.add(key)
    this.scheduleFlush()
  }

  subscribeSavedReadings(
    workspaceId: WorkspaceId,
    listener: SavedReadingWakeUpListener,
  ): () => void {
    return this.subscribeNamed('saved-reading', workspaceId, listener)
  }

  publishSavedReadings(workspaceId: WorkspaceId, names: readonly string[]): void {
    this.publishNamed('saved-reading', workspaceId, names)
  }

  subscribeMachineLinks(workspaceId: WorkspaceId, listener: MachineLinkWakeUpListener): () => void {
    return this.subscribeNamed('machine-link', workspaceId, listener)
  }

  publishMachineLinks(workspaceId: WorkspaceId, machineIds: readonly string[]): void {
    this.publishNamed('machine-link', workspaceId, machineIds)
  }

  subscribeClientLogLevels(
    workspaceId: WorkspaceId,
    listener: ClientLogLevelWakeUpListener,
  ): () => void {
    return this.subscribeNamed('client-log-level', workspaceId, listener)
  }

  publishClientLogLevels(workspaceId: WorkspaceId, names: readonly string[]): void {
    this.publishNamed('client-log-level', workspaceId, names)
  }

  private subscribeNamed(
    signal: NamedSignal,
    workspaceId: WorkspaceId,
    listener: (names: readonly string[] | undefined) => void,
  ): () => void {
    if (this.closed) throw new Error('workspace wake-ups are closed')
    const bySignal = this.namedListeners.get(signal) ?? new Map()
    this.namedListeners.set(signal, bySignal)
    let listeners = bySignal.get(workspaceId)
    if (listeners === undefined) {
      listeners = new Set()
      bySignal.set(workspaceId, listeners)
    }
    listeners.add(listener)
    this.startListening()
    return () => {
      const current = bySignal.get(workspaceId)
      if (current === undefined || !current.delete(listener)) return
      if (current.size === 0) bySignal.delete(workspaceId)
      this.releaseReceiveWindowIfUnused(workspaceId)
    }
  }

  private publishNamed(signal: NamedSignal, workspaceId: WorkspaceId, names: readonly string[]) {
    if (this.closed || names.length === 0) return
    const keys = [...new Set(names)].map((name) => effectKey(workspaceId, name))
    if (this.options.batching === 'each') {
      this.track(this.options.transport.send(keys, signal))
      return
    }
    const pending = this.pendingNamed.get(signal) ?? new Set<WakeUpKey>()
    this.pendingNamed.set(signal, pending)
    for (const key of keys) pending.add(key)
    this.scheduleFlush()
  }

  /** Whether any named signal waits to be sent. */
  private namedPending(): boolean {
    for (const keys of this.pendingNamed.values()) if (keys.size > 0) return true
    return false
  }

  /**
   * A signal arrived: wake its subscribers of that signal in this process. `key` is the
   * workspace id, or for `member-access` its {@link memberAccessKey}. The one entry point of
   * every transport's signals, and so the seam a test drops them at.
   */
  receive(key: WakeUpKey, signal: WakeUpSignal = 'log'): void {
    if (this.closed) return
    const bare =
      signal === 'log' ||
      signal === 'machine-nudge' ||
      signal === 'job' ||
      signal === 'workspace-state'
    const named = bare ? undefined : parseNamedKey(key)
    if (!bare && named === undefined) return
    const workspaceId = named?.workspaceId ?? (key as WorkspaceId)
    if (this.options.transport.kind === 'postgres') {
      const scope = signal === 'job' || signal === 'workspace-state' ? undefined : workspaceId
      if (!this.hasReceiveListeners(scope) || !this.admitReceive(scope, signal)) return
    }
    this.wakeReceived(workspaceId, signal, named?.id)
  }

  private hasReceiveListeners(workspaceId: WorkspaceId | undefined): boolean {
    if (workspaceId === undefined)
      return this.jobListeners.size > 0 || this.workspaceStateListeners.size > 0
    return (
      this.subscriberCount(workspaceId) > 0 ||
      NAMED_SIGNALS.some((signal) => this.namedListeners.get(signal)?.has(workspaceId))
    )
  }

  private releaseReceiveWindowIfUnused(workspaceId: WorkspaceId | undefined): void {
    if (this.hasReceiveListeners(workspaceId)) return
    const window = this.receiveWindows.get(workspaceId)
    if (window !== undefined) clearTimeout(window.timer)
    this.receiveWindows.delete(workspaceId)
  }

  private admitReceive(workspaceId: WorkspaceId | undefined, signal: WakeUpSignal): boolean {
    let window = this.receiveWindows.get(workspaceId)
    if (window === undefined) {
      const pending = new Set<WakeUpSignal>()
      const timer = runOutsideLogContext(() =>
        setTimeout(() => {
          this.receiveWindows.delete(workspaceId)
          for (const kind of pending) this.wakeReceived(workspaceId, kind, undefined)
        }, RECEIVE_WINDOW_MS),
      )
      timer.unref?.()
      window = { delivered: 0, pending, timer }
      this.receiveWindows.set(workspaceId, window)
    }
    if (window.delivered < RECEIVE_BURST) {
      window.delivered++
      return true
    }
    window.pending.add(signal)
    return false
  }

  /** Undefined ids ask listeners to re-read all held rows, as a reconnect already does. */
  private wakeReceived(
    workspaceId: WorkspaceId | undefined,
    signal: WakeUpSignal,
    id: string | undefined,
  ): void {
    if (this.closed) return
    if (signal === 'job') {
      this.wakeJobs(workspaceId === INSTALL_JOB_KEY ? '' : workspaceId)
      return
    }
    if (signal === 'workspace-state') {
      this.wakeWorkspaceStates(workspaceId)
      return
    }
    if (workspaceId === undefined) return
    if (signal === 'effect') {
      this.wakeEffects(workspaceId, id === undefined ? undefined : [id])
      return
    }
    if (signal === 'credential') {
      this.wakeCredentials(workspaceId, id === undefined ? undefined : [id])
      return
    }
    if (isNamedSignal(signal)) {
      this.wakeNamed(signal, workspaceId, id === undefined ? undefined : [id])
      return
    }
    if (signal === 'member-access' || signal === 'visibility') {
      const memberId = id as UserId | undefined
      if (signal === 'visibility') this.wakeVisibility(workspaceId, memberId)
      else this.wakeMemberAccess(workspaceId, memberId)
      return
    }
    if (signal === 'machine-nudge') {
      this.wakeNudges(this.nudgeListeners.get(workspaceId), workspaceId)
      return
    }
    const subscription = this.subscriptions.get(workspaceId)
    if (subscription !== undefined) this.wake(workspaceId, subscription)
  }

  /**
   * Read the heads of every subscribed workspace once and wake those that moved. A poll
   * asked for while one runs runs again after it, so its read starts after the request
   * (the reconnect poll must read after the listener is back). Resolves when done.
   */
  poll(): Promise<void> {
    if (this.polling !== undefined) {
      this.pollAgain = true
      return this.polling
    }
    // Every workspace's heads: the process's work, whoever asked for it (POD-8104).
    const run = runOutsideLogContext(async () => {
      try {
        do {
          this.pollAgain = false
          await this.pollOnce()
        } while (this.pollAgain && !this.closed)
      } finally {
        // In the same turn as the last check of `pollAgain`, so a request made after
        // that check starts a new run instead of joining a finished one.
        this.polling = undefined
      }
    })
    this.polling = run
    return run
  }

  /** Every published id has been handed to the transport and the sends have settled. */
  async settled(): Promise<void> {
    while (
      this.flushImmediate !== undefined ||
      this.sending !== undefined ||
      this.pending.size > 0 ||
      this.pendingNudges.size > 0 ||
      this.pendingMemberAccess.size > 0 ||
      this.pendingVisibility.size > 0 ||
      this.pendingJobs.size > 0 ||
      this.pendingWorkspaceStates.size > 0 ||
      this.pendingEffects.size > 0 ||
      this.pendingCredentials.size > 0 ||
      this.namedPending()
    ) {
      if (this.sending !== undefined) await this.sending
      else await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopPolling()
    // Signals carry no data; the next reader's log/job poll heals a dropped
    // wake-up. Closing cancels queued sends and only drains one already in flight.
    if (this.flushImmediate !== undefined) clearImmediate(this.flushImmediate)
    this.flushImmediate = undefined
    this.pending.clear()
    this.pendingNudges.clear()
    this.pendingMemberAccess.clear()
    this.pendingVisibility.clear()
    this.pendingJobs.clear()
    this.pendingWorkspaceStates.clear()
    this.pendingEffects.clear()
    this.pendingCredentials.clear()
    this.pendingNamed.clear()
    for (const window of this.receiveWindows.values()) clearTimeout(window.timer)
    this.receiveWindows.clear()
    this.subscriptions.clear()
    this.nudgeListeners.clear()
    this.memberAccessListeners.clear()
    this.visibilityListeners.clear()
    this.jobListeners.clear()
    this.workspaceStateListeners.clear()
    this.effectListeners.clear()
    this.credentialListeners.clear()
    for (const bySignal of this.namedListeners.values()) bySignal.clear()
    await this.settled().catch(() => undefined)
    await this.options.transport.close()
  }

  private wake(
    workspaceId: WorkspaceId,
    subscription: Subscription,
    listeners: Iterable<WakeUpListener> = subscription.listeners,
    source: WakeUpSource = 'signal',
  ): void {
    const woken = [...listeners]
    for (const listener of woken) subscription.unpolled.delete(listener)
    for (const listener of woken) {
      try {
        listener(source)
      } catch (err) {
        log.warn('workspace wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeNudges(
    subscribers: Set<NudgeSubscriber> | undefined,
    workspaceId: WorkspaceId,
  ): void {
    for (const subscriber of [...(subscribers ?? [])]) {
      try {
        subscriber.wake()
      } catch (err) {
        log.warn('machine nudge wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeMemberAccess(workspaceId: WorkspaceId, memberId: UserId | undefined): void {
    for (const listener of [...(this.memberAccessListeners.get(workspaceId) ?? [])]) {
      try {
        listener(memberId)
      } catch (err) {
        log.warn('member access wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeVisibility(workspaceId: WorkspaceId, memberId: UserId | undefined): void {
    for (const listener of [...(this.visibilityListeners.get(workspaceId) ?? [])]) {
      try {
        listener(memberId)
      } catch (err) {
        log.warn('visibility wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeEffects(workspaceId: WorkspaceId, ids: readonly string[] | undefined): void {
    for (const listener of [...(this.effectListeners.get(workspaceId) ?? [])]) {
      try {
        listener(ids)
      } catch (err) {
        log.warn('effect wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeCredentials(workspaceId: WorkspaceId, ids: readonly string[] | undefined): void {
    for (const listener of [...(this.credentialListeners.get(workspaceId) ?? [])]) {
      try {
        listener(ids)
      } catch (err) {
        log.warn('credential wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeNamed(
    signal: NamedSignal,
    workspaceId: WorkspaceId,
    names: readonly string[] | undefined,
  ): void {
    for (const listener of [...(this.namedListeners.get(signal)?.get(workspaceId) ?? [])]) {
      try {
        listener(names)
      } catch (err) {
        log.warn('named wake-up listener threw', { signal, workspaceId, err })
      }
    }
  }

  private wakeWorkspaceStates(workspaceId: WorkspaceId | undefined): void {
    for (const listener of [...this.workspaceStateListeners]) {
      try {
        listener(workspaceId)
      } catch (err) {
        log.warn('workspace state wake-up listener threw', { workspaceId, err })
      }
    }
  }

  private wakeJobs(workspace: string | undefined): void {
    for (const listener of [...this.jobListeners]) {
      try {
        listener(workspace)
      } catch (err) {
        log.warn('job wake-up listener threw', { workspace, err })
      }
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.closed) return
    const ids = [...this.subscriptions.keys()]
    // The machines whose counters this poll reads, each nudge hub's own (POD-8303).
    const machines: PolledMachine[] = []
    const polled: Array<{ readonly workspaceId: WorkspaceId; readonly poll: MachineNudgePoll }> = []
    for (const [workspaceId, subscribers] of this.nudgeListeners) {
      const named = new Set<MachineId>()
      for (const subscriber of subscribers) {
        if (subscriber.poll === undefined) continue
        polled.push({ workspaceId, poll: subscriber.poll })
        for (const machineId of subscriber.poll.machines()) named.add(machineId)
      }
      for (const machineId of named) machines.push([workspaceId, machineId])
    }
    if ((ids.length === 0 && machines.length === 0) || this.closed) return
    let read: WakeUpPoll
    try {
      read = await this.options.read(ids, machines)
    } catch (err) {
      if (!this.closed) log.warn('workspace wake-up poll failed', { err })
      return
    }
    const { heads } = read
    if (machines.length > 0) this.handOverNudges(polled, read.nudges)
    for (const id of ids) {
      const subscription = this.subscriptions.get(id)
      const head = heads.get(id)
      if (subscription === undefined || head === undefined) continue
      // A head this hub has not seen yet wakes too: a signal may have been lost between
      // the subscriber's own read and this first poll, and a spare wake-up costs one read.
      // For the same reason a listener added since the last wake-up is woken once even when
      // the head did not move (`Subscription.unpolled`).
      if (subscription.head === head) {
        if (subscription.unpolled.size > 0)
          this.wake(id, subscription, subscription.unpolled, 'poll')
        continue
      }
      subscription.head = head
      this.wake(id, subscription, subscription.listeners, 'poll')
    }
  }

  /** Each nudge hub's counters, those of its own workspace. */
  private handOverNudges(
    polled: ReadonlyArray<{ readonly workspaceId: WorkspaceId; readonly poll: MachineNudgePoll }>,
    nudges: readonly PolledMachineNudge[],
  ): void {
    const byWorkspace = new Map<WorkspaceId, PolledMachineNudge[]>()
    for (const row of nudges) {
      const rows = byWorkspace.get(row.workspaceId) ?? []
      rows.push(row)
      byWorkspace.set(row.workspaceId, rows)
    }
    for (const { workspaceId, poll } of polled) {
      try {
        poll.counters(byWorkspace.get(workspaceId) ?? [])
      } catch (err) {
        log.warn('machine nudge poll listener threw', { workspaceId, err })
      }
    }
  }

  private startListening(): void {
    if (this.listening) return
    this.listening = true
    // THE PROCESS'S LISTENER (POD-8104): started by the first subscriber, often while serving a
    // workspace, so it and its reconnects are started outside any log context.
    runOutsideLogContext(() => this.listen())
  }

  private listen(): void {
    this.options.transport.listen(
      (workspaceId, signal) => this.receive(workspaceId, signal),
      () => {
        if (this.closed) return
        this.connected = true
        void this.poll()
        // A nudge signalled while nobody listened is gone, and no head records it.
        for (const [workspaceId, listeners] of this.nudgeListeners) {
          this.wakeNudges(listeners, workspaceId)
        }
        // So is a member-access signal; its listeners read every member they hold.
        for (const workspaceId of this.memberAccessListeners.keys()) {
          this.wakeMemberAccess(workspaceId, undefined)
        }
        // And a visibility signal (POD-7766); its listeners re-check every member they hold.
        for (const workspaceId of this.visibilityListeners.keys()) {
          this.wakeVisibility(workspaceId, undefined)
        }
        // And a job signal: its runners read the queue.
        this.wakeJobs(undefined)
        // And a workspace-state signal (POD-8490): its listeners re-read the states they hold.
        this.wakeWorkspaceStates(undefined)
        // Off-feed effects have no log head: the runner's sweep covers a reconnect.
        for (const workspaceId of this.effectListeners.keys())
          this.wakeEffects(workspaceId, undefined)
        // And a credential signal (POD-8106): its listeners re-read what they wait for.
        for (const workspaceId of this.credentialListeners.keys())
          this.wakeCredentials(workspaceId, undefined)
        // And the named signals': a saved reading's watchers read every key they hold again.
        for (const signal of NAMED_SIGNALS)
          for (const workspaceId of this.namedListeners.get(signal)?.keys() ?? [])
            this.wakeNamed(signal, workspaceId, undefined)
      },
      () => {
        this.connected = false
      },
    )
  }

  private startPolling(): void {
    if (this.pollTimer !== undefined || this.pollIntervalMs === 0 || this.closed) return
    // The poll reads every workspace's head: started outside the first subscriber's log context.
    this.pollTimer = runOutsideLogContext(() =>
      setInterval(() => void this.poll(), this.pollIntervalMs),
    )
    this.pollTimer.unref?.()
  }

  private stopPolling(): void {
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushImmediate !== undefined || this.sending !== undefined) return
    // The publish batch carries every workspace's signals: outside the first publisher's context.
    this.flushImmediate = runOutsideLogContext(() =>
      setImmediate(() => {
        this.flushImmediate = undefined
        this.flush()
      }),
    )
  }

  private flush(): void {
    if (this.closed) return
    if (
      this.pending.size === 0 &&
      this.pendingNudges.size === 0 &&
      this.pendingMemberAccess.size === 0 &&
      this.pendingVisibility.size === 0 &&
      this.pendingJobs.size === 0 &&
      this.pendingWorkspaceStates.size === 0 &&
      this.pendingEffects.size === 0 &&
      this.pendingCredentials.size === 0 &&
      !this.namedPending()
    )
      return
    const batches: Array<[WakeUpSignal, WakeUpKey[]]> = [
      ['log', [...this.pending]],
      ['machine-nudge', [...this.pendingNudges]],
      ['member-access', [...this.pendingMemberAccess]],
      ['visibility', [...this.pendingVisibility]],
      ['job', [...this.pendingJobs]],
      ['workspace-state', [...this.pendingWorkspaceStates]],
      ['effect', [...this.pendingEffects]],
      ['credential', [...this.pendingCredentials]],
      ...NAMED_SIGNALS.map((signal): [WakeUpSignal, WakeUpKey[]] => [
        signal,
        [...(this.pendingNamed.get(signal) ?? [])],
      ]),
    ]
    this.pending = new Set()
    this.pendingNudges = new Set()
    this.pendingMemberAccess = new Set()
    this.pendingVisibility = new Set()
    this.pendingJobs = new Set()
    this.pendingWorkspaceStates = new Set()
    this.pendingEffects = new Set()
    this.pendingCredentials = new Set()
    this.pendingNamed = new Map()
    const sending = Promise.all(
      batches
        .filter(([, ids]) => ids.length > 0)
        .map(([signal, ids]) =>
          this.options.transport.send(ids, signal).then(
            () => undefined,
            (err: unknown) => {
              // The log poll, or the effect sweep for off-feed rows, heals a lost signal.
              if (!this.closed) {
                log.warn('workspace wake-up send failed', { signal, count: ids.length, err })
              }
            },
          ),
        ),
    ).then(() => undefined)
    this.sending = sending
    void sending.finally(() => {
      this.sending = undefined
      if (
        this.pending.size > 0 ||
        this.pendingNudges.size > 0 ||
        this.pendingMemberAccess.size > 0 ||
        this.pendingVisibility.size > 0 ||
        this.pendingJobs.size > 0 ||
        this.pendingWorkspaceStates.size > 0 ||
        this.pendingEffects.size > 0 ||
        this.pendingCredentials.size > 0 ||
        this.namedPending()
      )
        this.scheduleFlush()
    })
  }

  private track(sending: Promise<void>): void {
    sending.catch((err: unknown) => {
      if (!this.closed) log.warn('workspace wake-up send failed', { count: 1, err })
    })
  }
}

/**
 * The single-process transport: a signal is delivered to this process's subscribers in
 * the same turn it is sent, which is already after the commit and one event-loop tick.
 */
export function inProcessWakeUpTransport(): WakeUpTransport {
  let receive: ((key: WakeUpKey, signal: WakeUpSignal) => void) | undefined
  return {
    kind: 'in-process',
    listen(onReceive, onReady) {
      receive = onReceive
      onReady()
    },
    async send(keys, signal) {
      for (const key of keys) receive?.(key, signal)
    },
    async close() {
      receive = undefined
    },
  }
}

/** The poll period from the environment, or the default. Refuses a value that is not one. */
export function wakeUpPollMsFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[WAKE_UP_POLL_MS_ENV]?.trim()
  if (!raw) return DEFAULT_WAKE_UP_POLL_MS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${WAKE_UP_POLL_MS_ENV} must be a whole number of milliseconds, got '${raw}'`)
  }
  return value
}
