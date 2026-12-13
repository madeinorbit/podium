/**
 * THE LIFECYCLE WISH AND ITS ANSWER, BY ROW (ADR 12 D5 E1; POD-6356, POD-8158).
 *
 * A session's row carries what it should be (`desired`, one spec `revision` per wish) beside the
 * machine's acknowledgement (`observed_revision`, `lifecycle_failure`). A request WRITES the
 * wish (`records.session.edit`, `SessionRows.wish`) and, in the same transaction, nudges the
 * process that holds the session's machine link; only that process acts, through its lifecycle
 * controller (`live/lifecycle-controller.ts`). Nothing here acts, in any process, and nothing
 * here needs a session object: an api process serves all of it.
 *
 * THE OLD ROUTES' ANSWER. `sessions.stop` and `sessions.hibernate` (the command line app, older
 * apps) answered the action's outcome. They still do, read from the row: after the commit the
 * route waits for the acknowledgement of its revision, woken by the change notices of any
 * process (as `effects.wait` waits for a record), at most {@link WISH_ANSWER_WAIT_MS}. A machine
 * with no link holder (`machine_links`) answers at once that the wish waits for it. Apps that
 * write the record themselves never wait: they show the wish from the record.
 *
 * SELF-STOP (POD-6422). An agent stopping its own session waits for the reply on the process it
 * runs in. On the relay arm (the machine process) the route takes a self-stop mark in the
 * controller before it writes, so the nudge's pass leaves that revision alone; it answers
 * `deferredKill`, and the relay's after-reply hook hands the revision to the controller, which
 * stops the session then. No time window: the mark is cleared by the hook, or by the route on a
 * write that did not happen.
 */

import { randomUUID } from 'node:crypto'
import type { MachineId, SessionDesired, SessionId } from '@podium/model'
import { asMutationId } from '@podium/model'
import type { SyncSubmitRefusal, SyncSubmitReply } from '@podium/protocol'
import type { CommandPrincipal } from '../../command-principal'
import type {
  SessionLifecycleRow,
  SessionRow,
  SessionStatusPersisted,
  SessionStore,
} from '../../store'
import { NO_LIFECYCLE } from '../../store/types'
import { localRefreshOf } from '../local-refresh'
import type { LinkProbe } from '../machine-queries/link-probe'
import type { SyncWriteEntry } from '../sync-write/entry'

/** What the controller reads of one session, from its row. */
export interface LifecycleSnapshot {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly status: SessionStatusPersisted
  readonly lifecycle: SessionLifecycleRow
}

/** An action's answer, as the service returned it (its shape is the old route's). */
export interface LifecycleOutcome {
  readonly ok: boolean
  readonly reason?: string
  readonly [extra: string]: unknown
}

/**
 * WHAT A STALE PASS GETS (POD-7832): the controller acted on a revision that is no longer the
 * row's pending one. Its stop or hibernate wrote nothing; the newer revision is acted on by its
 * own pass, or was already.
 */
export const WISH_MOVED = 'a newer wish replaced the one acted on'

/**
 * Whether `revision` is still the wish to act on: the row's current revision, not yet
 * acknowledged. Read INSIDE the write transaction of the action (POD-7832), so a pass that read
 * an older row, in this or another machine process (a link hand-over), changes nothing: two
 * passes of one revision cannot both act, and a pass never undoes a newer wish that was already
 * met.
 */
export function wishStillPending(row: SessionRow, revision: number): boolean {
  const lifecycle = row.lifecycle ?? NO_LIFECYCLE
  return lifecycle.revision === revision && lifecycle.observedRevision < revision
}

/** Thrown inside an action's write transaction when {@link wishStillPending} fails: it rolls back. */
export class WishMovedError extends Error {
  constructor() {
    super(WISH_MOVED)
  }
}

/** The refusal a start gets when its writer's `use` is gone (a run ended `access-ended`). */
export const NO_LONGER_ALLOWED = 'no longer allowed to use this machine'

const isRunning = (status: SessionStatusPersisted): boolean =>
  status === 'live' || status === 'starting'

/**
 * Whether the observed state already is what `desired` asks, so there is
 * nothing to do. `stopped` is never satisfied by status alone: a stop also
 * frees the worktree, which a parked status cannot show, so the stop action
 * runs (and is idempotent on a parked session). `running` is met by a live
 * process only: `starting` is on its way, and a run command says how it ends.
 */
export function satisfied(desired: SessionDesired, status: SessionStatusPersisted): boolean {
  switch (desired) {
    case 'running':
      return status === 'live'
    case 'hibernated':
      return !isRunning(status)
    case 'stopped':
      return false
  }
}

/** A session's lifecycle as its row holds it; a tombstone has none. */
export function snapshotOf(row: SessionRow | undefined): LifecycleSnapshot | undefined {
  if (!row || row.deletedAt) return undefined
  return {
    sessionId: row.id,
    machineId: row.machineId,
    status: row.status,
    lifecycle: row.lifecycle ?? NO_LIFECYCLE,
  }
}

/**
 * THE SELF-STOP MARKS of the machine process's lifecycle controller (POD-8158 D). `take` before
 * the wish is written: until it is finished or released, the controller's passes leave the
 * session's self-stop revision alone.
 */
export interface SelfStopMarks {
  take(sessionId: SessionId): SelfStopTake
}

export interface SelfStopTake {
  /** The wish was written as `revision`: the mark now names it. */
  wrote(revision: number): void
  /** No wish was written: the mark goes, and the session's pending wish (if any) is acted on. */
  release(): void
}

/** How long an old route waits for the acknowledgement of its wish. */
export const WISH_ANSWER_WAIT_MS = 25_000

/** How often a route re-reads the revision after a concurrent wish. */
const REVISION_ATTEMPTS = 3

/** The lifecycle primitives' pinned not-found answer (POD-379). */
export const UNKNOWN_SESSION: LifecycleOutcome = { ok: false, reason: 'unknown session' }

/** A refused lifecycle edit, in the routes' `{ ok, reason }` shape. */
export function refusedEdit(refusal: SyncSubmitRefusal): LifecycleOutcome & { reason: string } {
  switch (refusal.kind) {
    // The route's own gate passed a moment ago; a refusal now means the session
    // went away or out of reach meanwhile, which reads as an unknown one.
    case 'unauthorized':
    case 'target-not-found':
      return { ok: false, reason: 'unknown session' }
    case 'conflict':
      return { ok: false, reason: 'the session kept changing; try again' }
    case 'confirmation-required':
      return { ok: false, reason: 'outside your scope; re-run with --outside-scope to confirm' }
    case 'invalid':
      return { ok: false, reason: refusal.message ?? 'invalid lifecycle edit' }
  }
}

/** One route call as one envelope: a fresh id, because the route's own
 *  mutationId (if any) is already held by its dedup envelope around this call. */
export const routeMutationId = () => asMutationId(`mut_route_${randomUUID()}`)

/** What a wish route reads and writes through. */
export interface WishRouteDeps {
  readonly store: SessionStore
  readonly syncWrite: Pick<SyncWriteEntry, 'submitDetailed'>
  /** Whether the machine's link row is still true; its holder is asked (POD-8158 E2). */
  readonly linkProbe: Pick<LinkProbe, 'probe'>
  /**
   * Whether THIS process holds the machine's link (a process with the machine role knows its
   * own links at once, and one with no pipe between processes keeps no rows); `undefined`
   * where it cannot know, and the row decides.
   */
  readonly linkedHere?: (machineId: MachineId) => boolean | undefined
  /** The machine process's controller marks; absent in a process without the machine role. */
  readonly selfStops?: SelfStopMarks
  /** A test's shorter wait; {@link WISH_ANSWER_WAIT_MS} otherwise. */
  readonly answerWaitMs?: number
}

/** The answer while the machine has not acknowledged the wish. */
const WAITS_FOR_MACHINE: LifecycleOutcome = {
  ok: true,
  pending: true,
  reason: 'its machine is not reachable; this happens when it reconnects',
}
/** The answer to a stop or a park while the session's start is being cancelled. */
const CANCELLING_START: LifecycleOutcome = {
  ok: true,
  pending: true,
  reason: 'its start is being cancelled first',
}

const NOT_YET: LifecycleOutcome = {
  ok: true,
  pending: true,
  reason: 'its machine has not answered yet; the session shows when it is done',
}

/**
 * WRITE A WISH THROUGH `records.session.edit` AS `principal`, against the row's current
 * revision (a concurrent wish is a `conflict`, read again a bounded number of times), and
 * answer as the old route did. The caller has passed the session gate.
 */
export async function wishThroughRecord(
  deps: WishRouteDeps,
  principal: CommandPrincipal,
  overrideScope: boolean | undefined,
  sessionId: SessionId,
  desired: SessionDesired,
  force: boolean,
): Promise<LifecycleOutcome> {
  const selfStop =
    desired === 'stopped' &&
    principal.kind === 'agent' &&
    principal.agentSessionId === sessionId &&
    deps.selfStops !== undefined
      ? deps.selfStops.take(sessionId)
      : undefined
  let before: LifecycleSnapshot | undefined
  let reply: SyncSubmitReply | undefined
  try {
    for (let attempt = 0; attempt < REVISION_ATTEMPTS; attempt++) {
      before = snapshotOf(await deps.store.sessions.getSession(sessionId))
      if (before === undefined) break
      reply = (
        await deps.syncWrite.submitDetailed(
          {
            mutationId: routeMutationId(),
            command: 'records.session.edit',
            version: 1,
            input: {
              id: sessionId,
              patch: { desired, ...(force ? { force: true } : {}) },
              expectedRevision: before.lifecycle.revision,
            },
            ...(overrideScope === true ? { confirmed: true as const } : {}),
          },
          principal,
          'trpc',
        )
      ).reply
      if (reply.outcome === 'applied' || reply.refusal.kind !== 'conflict') break
    }
  } catch (error) {
    selfStop?.release()
    throw error
  }
  if (before === undefined || reply === undefined) {
    selfStop?.release()
    return UNKNOWN_SESSION
  }
  if (reply.outcome !== 'applied') {
    selfStop?.release()
    return refusedEdit(reply.refusal)
  }
  const revision = (reply.result as { revision?: unknown } | null)?.revision
  if (typeof revision !== 'number') {
    selfStop?.release()
    throw new Error('records.session.edit answered without a revision')
  }
  if (selfStop !== undefined) {
    // The relay's after-reply hook hands this revision to the controller (`finishSelfStop`).
    selfStop.wrote(revision)
    return { ok: true, deferredKill: true }
  }
  // Nothing holds the machine's link (or the row named a holder that is gone): the wish waits.
  if (deps.linkedHere?.(before.machineId) !== true) {
    const link = await deps.linkProbe.probe(before.machineId)
    if (link === 'no-row' || link === 'released') return WAITS_FOR_MACHINE
  }
  // A start whose run is already open is on its way: nothing new to wait for.
  if (desired === 'running' && before.status === 'starting') return { ok: true, requested: true }
  // A stop or a park of a session still starting waits for its start's cancel (POD-7680
  // decision 9), which ends when the machine says so: the answer does not wait for that.
  if (before.status === 'starting') return CANCELLING_START
  // A start is one `session.run` command, created by the machine's pass (POD-7680): the row
  // goes `starting` when it is asked for, and its end shows on the record. The route waits for
  // that, or for the acknowledgement (a live session, or a refused start).
  const requested = (row: LifecycleSnapshot) => desired === 'running' && row.status === 'starting'
  const after = await acknowledged(
    deps.store,
    sessionId,
    revision,
    deps.answerWaitMs ?? WISH_ANSWER_WAIT_MS,
    requested,
  )
  if (after === undefined) return UNKNOWN_SESSION
  const lifecycle = after.lifecycle
  if (lifecycle.revision > revision) return { ok: true, pending: true }
  if (lifecycle.observedRevision < revision) {
    return requested(after) ? { ok: true, requested: true } : NOT_YET
  }
  if (lifecycle.failure !== null && lifecycle.failure.revision === revision) {
    return { ok: false, reason: lifecycle.failure.reason }
  }
  // A hibernate of a session that was not running keeps the refusal it always had (POD-379).
  if (desired === 'hibernated' && satisfied('hibernated', before.status)) {
    return { ok: false, reason: 'not running' }
  }
  return { ok: true }
}

/**
 * The session's row once the machine has acknowledged `revision` (or a newer wish moved past
 * it), or as it stands when `timeoutMs` runs out. Subscribes BEFORE it reads, so an
 * acknowledgement that commits between the two is not missed. `reached` names another row
 * that ends the wait.
 */
async function acknowledged(
  store: SessionStore,
  sessionId: SessionId,
  revision: number,
  timeoutMs: number,
  /** Another row that ends the wait (a start asked for). */
  reached: (row: LifecycleSnapshot) => boolean = () => false,
): Promise<LifecycleSnapshot | undefined> {
  const done = (row: LifecycleSnapshot | undefined) =>
    row === undefined ||
    row.lifecycle.revision > revision ||
    row.lifecycle.observedRevision >= revision ||
    reached(row)
  const read = async () => snapshotOf(await store.sessions.getSession(sessionId))
  let arrived: (row: LifecycleSnapshot | undefined) => void = () => undefined
  const reachedRow = new Promise<LifecycleSnapshot | undefined>((resolve) => {
    arrived = resolve
  })
  const unsubscribe = localRefreshOf(store).on(['session'], async (change) => {
    if (!('all' in change) && !change.ids.includes(sessionId)) return
    const row = await read()
    if (done(row)) arrived(row)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const now = await read()
    if (done(now)) return now
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const first = await Promise.race([reachedRow, timedOut])
    return first === 'timeout' ? await read() : first
  } finally {
    unsubscribe()
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * THE WISH ROUTES' SERVICE (POD-8158), a member of `ApiServices`: database only, served by any
 * process. The machine process passes its controller's self-stop marks.
 */
export class LifecycleWishes {
  constructor(private readonly deps: Omit<WishRouteDeps, 'selfStops'>) {}

  async desire(
    principal: CommandPrincipal,
    overrideScope: boolean | undefined,
    sessionId: SessionId,
    desired: SessionDesired,
    force: boolean,
    options: { readonly selfStops?: SelfStopMarks | undefined } = {},
  ): Promise<LifecycleOutcome> {
    return await wishThroughRecord(
      { ...this.deps, ...(options.selfStops ? { selfStops: options.selfStops } : {}) },
      principal,
      overrideScope,
      sessionId,
      desired,
      force,
    )
  }
}
