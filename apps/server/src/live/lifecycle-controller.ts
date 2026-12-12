/**
 * THE SESSION LIFECYCLE CONTROLLER (ADR 12 D5 E1, POD-6356; moved to the machine process by
 * POD-8158).
 *
 * A session's record carries both halves of its lifecycle: `desired` (spec, written by people
 * and agents through `records.session.edit` in any process, `SessionRows.wish`) and `status`
 * (observed by the daemon). This controller makes the first true by acting through the daemon
 * channel, with the services that always did the work (stop, hibernate, resurrect). It never
 * writes `status` or the agent state: the daemon stays the only judge of what a process is
 * doing. It runs only in the process that holds the machine's link (the `machine` role).
 *
 * LEVEL-TRIGGERED, BY REVISION. Every wish moves the record's `revision`; the controller's
 * acknowledgement is `observedRevision`. A session is PENDING while `revision >
 * observedRevision`, and only a pending session is acted on. So an agent that exits on its own
 * (desired still `running`, nothing pending) is never restarted, and a replayed edit (the entry
 * point answers it from its dedup record, no new revision) does nothing.
 *
 * TRIGGERS, each of which only asks "what is pending on this machine, and what would make it
 * so", from the ROWS (`lifecyclePending`), never from a resident session:
 *  1. the `session-lifecycle` machine nudge (`SESSION_LIFECYCLE_NUDGE`), raised in the wish's
 *     transaction by whichever process wrote it: the process holding the machine's link runs
 *     the machine's pass;
 *  2. a daemon attach: that machine's pending sessions (`machine.connected`).
 * There is no in-process fast path after a commit, in any process: one code path. There is no
 * boot sweep and no timer: no daemon is attached when the process starts, so every machine's
 * attach after a restart is trigger 2. A lost nudge signal is healed by the nudge hub's own
 * poll of the counters, the machine's next nudge, or its next attach.
 * A pass requested while one runs for the same session runs again after it, so two quick wishes
 * end at the newest revision, each acted on at most once.
 *
 * A NUDGE NEVER IMPLIES THAT THIS PROCESS HAS SEEN ITS TRANSACTION (design POD-8105, 4). The
 * pass reads every fact it decides on from the row, and the acknowledgement is one statement
 * conditioned on the revision acted on (`acknowledgeDesiredState`), with no read of a cached
 * object: a newer wish leaves it unwritten and is acted on next.
 *
 * OUTCOMES. An action that refuses (`{ ok: false, reason }`: a dirty worktree stopped without
 * force, nothing to resume from) is definitive: the controller acknowledges the revision with
 * `lifecycleFailure`, and the next wish clears it. A resume that throws also reports a failure,
 * so the user can retry. Other thrown actions and a machine with no daemon stay pending for the
 * next trigger. Nothing is retried on a timer.
 *
 * RUNNING IS ONE MACHINE COMMAND (POD-7680 part A). For `running` the controller asks for a
 * `session.run` command (the service's `resurrectSession`) and waits for nothing: the command's
 * end acknowledges the revision in the transaction that ended it (`run-end.ts`, POD-8068), and
 * only a `live` row meets the wish. An open run means "on its way". A newer wish that stops or
 * hibernates first cancels the session's open run and acts once it has ended.
 *
 * SELF-STOP (POD-6422, POD-8158 D). An agent stopping its own session through the relay arm (in
 * this process) waits for the reply. The arm takes a MARK here before it writes the wish
 * ({@link SessionLifecycleController.take}); every pass leaves a marked session's marked
 * revision alone; the relay's after-reply hook ends the mark ({@link finishSelfStop}) and the
 * pass it asks for stops the session as any stop does. No time window: a mark lives until the
 * hook or the arm's own failure ends it. A restart forgets every mark, and the attach pass acts
 * on the pending revision (the reply went with the process).
 *
 * MEMORY. The in-flight chain per session and the marks are live runtime state (server-data:
 * grows with activity, not history); every fact the controller decides on is read from the row.
 *
 * ONE ACTION PER REVISION, ACROSS PROCESSES (POD-7832). The chain orders passes in this process
 * only. During a link hand-over the old machine process may still run a pass that read the row
 * before the new process acted. So every action is fenced in its own write transaction: a stop,
 * a hibernate and a run request act only while the revision they serve is still the row's
 * pending wish (`wishStillPending`), and otherwise write nothing and answer `moved`, which the
 * pass leaves unacknowledged. A pass can thus neither act twice on one revision nor undo a newer
 * wish that was already met.
 */

import { createLogger } from '@podium/logger'
import type { MachineId, SessionDesired, SessionId, UserId } from '@podium/model'
import {
  type LifecycleOutcome,
  type LifecycleSnapshot,
  type SelfStopMarks,
  type SelfStopTake,
  satisfied,
} from '../modules/sessions/lifecycle-wish'

const log = createLogger('server:session-lifecycle')

/** Who wrote a wish, as the action's audit trail names it (a freed worktree's comment). */
export interface WishAuthor {
  /** `session:<id>` for an agent, the person's id otherwise. */
  readonly actor: string
  readonly onBehalfOf: UserId | null
}

export interface LifecycleControllerPorts {
  read(sessionId: SessionId): Promise<LifecycleSnapshot | undefined>
  /** A machine's pending sessions, from the rows. */
  pending(machineId: MachineId): Promise<readonly SessionId[]>
  /** Whether the machine's daemon is attached right now. */
  connected(machineId: MachineId): boolean
  /**
   * Stop the session: park it, free its worktree. `author` is who wrote the wish, if anyone.
   * Like `hibernate`, it acts only while `revision` is the row's pending wish, decided in its
   * write transaction; otherwise it writes nothing and answers `moved` (POD-7832).
   */
  stop(
    sessionId: SessionId,
    revision: number,
    force: boolean,
    author?: WishAuthor,
  ): Promise<LifecycleOutcome>
  hibernate(sessionId: SessionId, revision: number): Promise<LifecycleOutcome>
  /**
   * Ask for a `session.run` command for `revision` (POD-7680). Answers when the command exists;
   * `requested` when it does, a refusal otherwise.
   */
  run(row: LifecycleSnapshot): Promise<LifecycleOutcome>
  /** The session's open `session.run` command, if any. */
  openRun(sessionId: SessionId): Promise<{ readonly id: string } | undefined>
  /** Ask for the cancel of an open run. */
  cancelRun(id: string): Promise<void>
  /**
   * End the wait of a start that waits for its repository's clone (POD-8115, `endStartWait`):
   * the row `exited`, the clone cancelled while not handed over. `false`: it waits on nothing.
   */
  endStartWait?(sessionId: SessionId): Promise<boolean>
  /** Record that `revision` is done (or refused, with `failure`): one statement, a no-op when
   *  the row has moved past `revision` meanwhile (`acknowledgeDesiredState`). */
  acknowledge(
    sessionId: SessionId,
    ack: { readonly revision: number; readonly machineId: MachineId; readonly failure?: string },
  ): Promise<void>
}

/** What one reconcile pass did. */
export type ReconcileResult =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'acknowledged'
      readonly revision: number
      readonly outcome?: LifecycleOutcome
    }
  | {
      readonly kind: 'waiting'
      readonly revision: number
      readonly why: 'offline' | 'transient' | 'running' | 'cancelling' | 'self-stop'
    }

/** A self-stop mark: being written (no revision yet), or the revision written. */
const WRITING = 'writing' as const
type Mark = typeof WRITING | number

/** Who wrote the snapshot's revision, for the stop's audit trail. */
function authorOf(row: LifecycleSnapshot): WishAuthor | undefined {
  const { byUser, byAgent } = row.lifecycle
  if (byAgent !== null) return { actor: `session:${byAgent}`, onBehalfOf: byUser }
  if (byUser !== null) return { actor: byUser, onBehalfOf: byUser }
  return undefined
}

export class SessionLifecycleController implements SelfStopMarks {
  private readonly chains = new Map<SessionId, Promise<ReconcileResult>>()
  private readonly again = new Set<SessionId>()
  /** The self-stops whose reply is not out yet (POD-8158 D). */
  private readonly marks = new Map<SessionId, Mark>()

  constructor(private readonly ports: LifecycleControllerPorts) {}

  /**
   * Reconcile one session. Joins a pass already running for it and runs once
   * more after it, so the answer reflects every wish committed before the call.
   */
  reconcile(sessionId: SessionId): Promise<ReconcileResult> {
    const running = this.chains.get(sessionId)
    if (running) {
      this.again.add(sessionId)
      // The running chain takes the request on its next loop turn; if it had
      // already left its loop when the request came, the request is still
      // here when it settles, and runs now.
      return running.then((result) =>
        this.again.has(sessionId) ? this.reconcile(sessionId) : result,
      )
    }
    return this.start(sessionId)
  }

  /**
   * Every pending session on a machine: what a `session-lifecycle` nudge and a daemon attach
   * ask for. The pending set is the rows' (`lifecyclePending`).
   */
  async reconcileMachine(machineId: MachineId): Promise<void> {
    const ids = await this.ports.pending(machineId)
    await Promise.all(ids.map((id) => this.reconcile(id).catch(() => undefined)))
  }

  /**
   * THE RELAY ARM'S SELF-STOP MARK, taken before its wish is written. Passes leave the session
   * alone while the mark is being written, and its written revision after.
   */
  take(sessionId: SessionId): SelfStopTake {
    this.marks.set(sessionId, WRITING)
    let ended = false
    return {
      wrote: (revision) => {
        if (!ended) this.marks.set(sessionId, revision)
      },
      release: () => {
        if (ended) return
        ended = true
        this.marks.delete(sessionId)
        this.reconcileLater(sessionId)
      },
    }
  }

  /**
   * THE REPLY IS OUT (the relay's after-reply hook): the mark goes, and the session is stopped
   * now, as any stop. Answers the pass.
   */
  finishSelfStop(sessionId: SessionId): Promise<ReconcileResult> {
    this.marks.delete(sessionId)
    return this.reconcile(sessionId)
  }

  private reconcileLater(sessionId: SessionId): void {
    this.reconcile(sessionId).catch((err: unknown) => {
      log.warn('session lifecycle reconcile failed', { sessionId, err })
    })
  }

  private start(sessionId: SessionId): Promise<ReconcileResult> {
    const chain = (async () => {
      let result: ReconcileResult = { kind: 'idle' }
      do {
        this.again.delete(sessionId)
        result = await this.pass(sessionId)
      } while (this.again.has(sessionId))
      return result
    })().finally(() => {
      if (this.chains.get(sessionId) === chain) this.chains.delete(sessionId)
    })
    this.chains.set(sessionId, chain)
    return chain
  }

  private async pass(sessionId: SessionId): Promise<ReconcileResult> {
    const row = await this.ports.read(sessionId)
    if (!row) return { kind: 'idle' }
    const { lifecycle, status, machineId } = row
    const revision = lifecycle.revision
    if (revision <= lifecycle.observedRevision || lifecycle.desired === null) {
      return { kind: 'idle' }
    }
    const mark = this.marks.get(sessionId)
    if (mark === WRITING || mark === revision) {
      return { kind: 'waiting', revision, why: 'self-stop' }
    }
    const desired = lifecycle.desired
    if (desired === 'running') return await this.passRunning(row, revision)
    // A START THAT WAITS FOR ITS REPOSITORY'S CLONE (POD-8115) has no run to cancel: its wait
    // ends here (the row is `exited`), and the pass reads the row again.
    if (status === 'starting' && (await this.ports.endStartWait?.(sessionId))) {
      return await this.pass(sessionId)
    }
    // A NEWER WISH WHILE A RUN IS OPEN (POD-7680 decision 9): ask for its cancel and act once it
    // has ended; the run's end asks for the next pass. A live session's run has nothing left to
    // do but report: the wish is acted on now.
    const open = status === 'live' ? undefined : await this.ports.openRun(sessionId)
    if (open) {
      await this.ports.cancelRun(open.id)
      return { kind: 'waiting', revision, why: 'cancelling' }
    }
    if (satisfied(desired, status)) {
      await this.ports.acknowledge(sessionId, { revision, machineId })
      return { kind: 'acknowledged', revision }
    }
    if (desired !== 'stopped' && !this.ports.connected(machineId)) {
      // Nothing is lost: the wish is durable and pending, and the machine's
      // reconnect reconciles it.
      return { kind: 'waiting', revision, why: 'offline' }
    }
    let outcome: LifecycleOutcome
    try {
      outcome = await this.act(row, desired)
    } catch (error) {
      log.warn('session lifecycle action failed', { sessionId, desired, revision, error })
      return { kind: 'waiting', revision, why: 'transient' }
    }
    // The row moved on after this pass read it: nothing was written, and the newer revision is
    // acted on by its own pass, or was already (POD-7832).
    if (outcome.moved === true) return { kind: 'idle' }
    await this.ports.acknowledge(sessionId, {
      revision,
      machineId,
      ...(outcome.ok ? {} : { failure: outcome.reason ?? `could not make the session ${desired}` }),
    })
    return { kind: 'acknowledged', revision, outcome }
  }

  /**
   * `running` (POD-7680): live meets it; an open run is on its way; otherwise a run is asked
   * for, whether the machine is online or not. A run's end acknowledged its revision in its own
   * transaction (POD-8068), so an ended run leaves nothing to settle here.
   */
  private async passRunning(row: LifecycleSnapshot, revision: number): Promise<ReconcileResult> {
    const { sessionId, machineId } = row
    if (satisfied('running', row.status)) {
      await this.ports.acknowledge(sessionId, { revision, machineId })
      return { kind: 'acknowledged', revision }
    }
    if (await this.ports.openRun(sessionId)) {
      return {
        kind: 'waiting',
        revision,
        why: this.ports.connected(machineId) ? 'running' : 'offline',
      }
    }
    let outcome: LifecycleOutcome
    try {
      outcome = await this.ports.run(row)
    } catch (error) {
      log.warn('session lifecycle run request failed', { sessionId, revision, error })
      outcome = {
        ok: false,
        reason:
          error instanceof Error && error.message ? error.message : 'resume failed unexpectedly',
      }
    }
    // A pass that read an older row asked for nothing (POD-7832).
    if (outcome.moved === true) return { kind: 'idle' }
    if (outcome.ok && outcome.requested === true) {
      // Asked for: its `session.run` command waits for the machine, or runs there now.
      return { kind: 'waiting', revision, why: outcome.offline === true ? 'offline' : 'running' }
    }
    await this.ports.acknowledge(sessionId, {
      revision,
      machineId,
      ...(outcome.ok ? {} : { failure: outcome.reason ?? 'could not make the session running' }),
    })
    return { kind: 'acknowledged', revision, outcome }
  }

  private async act(row: LifecycleSnapshot, desired: SessionDesired): Promise<LifecycleOutcome> {
    const { sessionId, lifecycle } = row
    switch (desired) {
      case 'running':
        return await this.ports.run(row)
      case 'hibernated':
        return await this.ports.hibernate(sessionId, lifecycle.revision)
      case 'stopped':
        return await this.ports.stop(sessionId, lifecycle.revision, lifecycle.force, authorOf(row))
    }
  }
}
