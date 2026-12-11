/**
 * NUDGE THE PROCESS THAT HOLDS A MACHINE'S SOCKET (POD-7688; design POD-7667 section 7).
 *
 * A write that a machine's daemon should hear about may commit on any server process; only the
 * process holding that daemon's socket can tell it. The writer calls {@link nudgeMachine} in its
 * transaction: it raises the machine's counter of a topic (`machine_nudges`) and, after the
 * commit, sends the workspace wake-up's machine-nudge signal between processes. Every process's
 * {@link MachineNudges} then reads the counters of the machines connected to it, in one read,
 * and calls the topic's handler for each counter that moved. The handler reads what changed
 * from its own tables. It reads on that signal and on the wake-up hub's poll only, never on the
 * workspace's ordinary wake-ups: those come with every write.
 *
 * The signal carries no data and may be lost: the wake-up hub's poll reads the counters of the
 * machines connected here again, in its one statement per tick with every workspace's feed
 * heads and every other workspace's counters (POD-8303), so a lost signal only delays the
 * handler. A head cannot heal it, because a nudge writes no change-log row. There is no timer
 * here. Nothing here is a copy of a table: the last counter seen per machine and topic is live
 * state about this process's own sockets, forgotten on disconnect.
 */
import { createLogger, describeError } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { MachineNudgeRow } from '../../store/machine-nudges'

const log = createLogger('server:machine-nudges')

/** What raising a nudge needs of the store: any composition has it. */
export type NudgeStore = Pick<
  SessionStore,
  'transact' | 'machineNudges' | 'database' | 'workspaceId'
>

/** Called in the process holding `machineId`'s socket when a nudge of its topic arrived. */
export type MachineNudgeHandler = (machineId: MachineId) => void | Promise<void>

/**
 * Tell the process holding `machineId`'s socket that `topic` has news for it. Runs in the
 * caller's transaction (or one of its own): the nudge exists exactly when the write does.
 */
export async function nudgeMachine(
  store: NudgeStore,
  machineId: MachineId,
  topic: string,
  now: number = Date.now(),
): Promise<void> {
  await store.transact(async () => {
    await store.machineNudges.raise(machineId, topic, now)
    afterCommit(
      () => store.database.wakeUps.publishMachineNudge(store.workspaceId),
      'machine nudge wake-up',
    )
  })
}

export interface MachineNudgesDeps {
  readonly store: SessionStore
  /** The machines whose daemon socket is in this process. */
  readonly connectedHere: () => readonly MachineId[]
  /**
   * `false`: no healing read on the wake-up hub's poll, signals only (tests). Default: the
   * hub's poll reads the counters of {@link connectedHere}.
   */
  readonly poll?: boolean
}

/** One per workspace store in every server process. */
export class MachineNudges {
  private readonly handlers = new Map<string, Set<MachineNudgeHandler>>()
  /** `machine \0 topic` → the counter last acted on here. */
  private readonly seen = new Map<string, number>()
  private unsubscribe: (() => void) | undefined
  private polling = true
  private queued = false
  private reading: Promise<void> | undefined
  private readonly running = new Set<Promise<void>>()
  private closed = false

  constructor(private readonly deps: MachineNudgesDeps) {}

  /** Handle nudges of `topic` for machines connected here. Returns the removal. */
  on(topic: string, handler: MachineNudgeHandler): () => void {
    const set = this.handlers.get(topic) ?? new Set()
    set.add(handler)
    this.handlers.set(topic, set)
    return () => set.delete(handler)
  }

  start(): void {
    const { store } = this.deps
    this.polling = this.deps.poll !== false
    // THE HEALING READ RIDES THE WAKE-UP POLL (POD-8303): no timer of its own. The hub's one
    // statement per tick reads these machines' counters with every other workspace's.
    this.unsubscribe = store.database.wakeUps.subscribeMachineNudges(
      store.workspaceId,
      () => this.check(),
      {
        machines: () => (this.polling && !this.closed ? this.deps.connectedHere() : []),
        // A tick that named these machines before `stopPolling` may answer after it: its
        // counters are the poll's too, and a hub left out of the poll takes none of them.
        counters: (rows) => {
          if (this.polling && !this.closed) this.act(rows)
        },
      },
    )
  }

  /**
   * Leave the healing read out of the hub's poll, a tick already reading included; signals
   * still wake the hub. For statement-count fixtures, whose counted window must not catch a
   * periodic read (`quietBackgroundWork`).
   */
  stopPolling(): void {
    this.polling = false
  }

  async close(): Promise<void> {
    this.closed = true
    this.unsubscribe?.()
    await this.settled()
  }

  /** The machine's socket here closed: a later connect starts from what the counters say. */
  forget(machineId: MachineId): void {
    const prefix = `${machineId}\u0000`
    for (const key of [...this.seen.keys()]) if (key.startsWith(prefix)) this.seen.delete(key)
  }

  /** Read the counters now (coalesced per tick). What a wake-up signal calls. */
  check(): void {
    if (this.queued || this.closed || this.deps.connectedHere().length === 0) return
    this.queued = true
    setImmediate(() => {
      this.queued = false
      const reading = this.read()
        .catch((error: unknown) =>
          log.warn('machine nudges could not be read', { err: describeError(error) }),
        )
        .finally(() => {
          if (this.reading === reading) this.reading = undefined
        })
      this.reading = reading
    })
  }

  /**
   * Resolves once every read and handler started so far has settled. For tests and close.
   * Once closed it does not wait for a queued read: that read does nothing after close, and its
   * tick may never come (a test's fake timers drop it), which must not hold a shutdown.
   */
  async settled(): Promise<void> {
    const waitsForQueued = () => this.queued && !this.closed
    while (waitsForQueued() || this.reading !== undefined || this.running.size > 0) {
      await Promise.allSettled([...(this.reading ? [this.reading] : []), ...this.running])
      if (waitsForQueued()) await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  private async read(): Promise<void> {
    const connected = this.deps.connectedHere()
    if (connected.length === 0 || this.closed) return
    this.act(await this.deps.store.machineNudges.ofMachines(connected))
  }

  /** Run the handlers of every counter that moved since this process last acted on it. */
  private act(rows: readonly MachineNudgeRow[]): void {
    for (const row of rows) {
      const key = `${row.machineId}\u0000${row.topic}`
      if (this.seen.get(key) === row.version) continue
      this.seen.set(key, row.version)
      for (const handler of this.handlers.get(row.topic) ?? []) {
        const run = Promise.resolve()
          .then(() => handler(row.machineId))
          .catch((error: unknown) =>
            log.warn('a machine nudge handler failed', {
              machineId: row.machineId,
              topic: row.topic,
              err: describeError(error),
            }),
          )
        this.running.add(run)
        void run.finally(() => this.running.delete(run))
      }
    }
  }
}
