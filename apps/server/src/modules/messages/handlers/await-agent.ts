/**
 * Handler for the `mail.awaitAgent` contract (L3).
 *
 * `podium agent await <sessionId>`: a BOUNDED wait for the child. Returns an
 * actionable result the parent can branch on — never a false "still working"
 * when the child is blocked, done, or gone (docs/agent-comms-target.html
 * §09-D/§09-E; overnight-stall fix). NEVER hangs (every wait bounded).
 *
 * Precedence each read: (1) session missing → gone; (2) fresh ack since
 * waitStart → acked; (3) status/state → blocked | done | gone (exited with no
 * report); (4) deadline → working | unknown. Only acks since waitStart count.
 *
 * DONE MEANS NOTHING OF IT RUNS ANY MORE (POD-9454): a child that ended its turn
 * and waits for its own command, timer or agent still works. A child whose state
 * nobody knows is `unknown` at the time limit, never done.
 *
 * WOKEN BY THE DATABASE, IN ANY PROCESS (POD-8164). The wait reads its rows once,
 * then again at each of two signals, whichever process sent them. The workspace's
 * change log (`deps.changes`): an ack that is written, a session that is parked or
 * removed. And the child's saved agent state (`deps.agentStateChanged`), which has
 * no entry in the log: a turn or a command that ends. The wait polls nothing
 * itself; its only timer is its own time limit. It holds no session object and
 * hears no event of another process.
 *
 * CLASSIFICATION (the acceptance criterion asked for the check): a WAIT, not a
 * query — it retires a notification-fact claim on observing a settled child,
 * which is a durable write, and the shipped gate already authorizes it as a
 * `write` through the session-target gate. See the contract for the working.
 */

import type { awaitAgentContract, ContractInput } from '@podium/commands'
import type { AgentState, SessionId, SessionMeta } from '@podium/model'
import { isSpawnedBy, shownSessionStatus, stillAtWork } from '@podium/model'
import type { Capability } from '../../../issue-authz'
import { presentOf } from '../../live-readings/session-now'
import type { MailHandlerContext } from './context'

export async function awaitAgentHandler(
  ctx: MailHandlerContext,
  input: ContractInput<typeof awaitAgentContract>,
): Promise<unknown> {
  const { caller, deps, access } = ctx
  // The parent relationship (spawnedBy provenance) is sufficient authority to
  // await its own child — even across issue scopes (it already crossed them,
  // confirmed, at spawn time). Everyone else passes the session-target gate.
  const child = await deps.sessionById(input.sessionId)
  const isParent =
    caller.capability.actorSessionId !== undefined &&
    isSpawnedBy(child?.spawnedBy, { kind: 'session', id: caller.capability.actorSessionId })
  if (!isParent) await access.assertSessionTargetAccess(caller, input.sessionId, 'agent.await')
  const timeoutMs = (input.timeoutSeconds ?? 30) * 1000
  const deadline = Date.now() + timeoutMs
  // Only acks SINCE THE WAIT BEGAN count (the documented contract) — a stale
  // ack from a previous round must not satisfy a new await, or the parent
  // believes new work finished when the child never acked the new instruction.
  const waitStart = deps.now?.() ?? new Date().toISOString()
  // SUBSCRIBE BEFORE THE FIRST READ: a change committed between the read and the
  // subscription would otherwise wait for the next one.
  const wake = new WakeUps([
    (listener) => deps.changes?.(listener),
    (listener) => deps.agentStateChanged?.(input.sessionId, listener),
  ])
  try {
    return await awaitSettled(ctx, isParent, input.sessionId, { deadline, waitStart, wake })
  } finally {
    wake.close()
  }
}

/**
 * The wake-ups a wait has not read yet: `next` resolves at the first one after the last read,
 * or at the wait's time limit.
 */
class WakeUps {
  private pending = false
  private notify: (() => void) | undefined
  private readonly unsubscribe: ((() => void) | undefined)[]

  constructor(signals: readonly ((listener: () => void) => (() => void) | undefined)[]) {
    const wake = () => {
      this.pending = true
      this.notify?.()
    }
    this.unsubscribe = signals.map((subscribe) => subscribe(wake))
  }

  /** Called before each read: what wakes the wait from here on is a change after it. */
  reading(): void {
    this.pending = false
  }

  async next(deadline: number): Promise<void> {
    if (this.pending) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve) => {
        this.notify = resolve
        timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
      })
    } finally {
      this.notify = undefined
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  close(): void {
    for (const off of this.unsubscribe) off?.()
  }
}

const NOTHING_KNOWN: AgentState = { state: 'unknown', since: '' }

/** Read the child's rows until it settles or the time limit passes; wake at each change. */
async function awaitSettled(
  ctx: MailHandlerContext,
  isParent: boolean,
  sessionId: SessionId,
  wait: { deadline: number; waitStart: string; wake: WakeUps },
): Promise<unknown> {
  const { caller, deps, access } = ctx
  const { deadline, waitStart, wake } = wait
  const svc = deps.messages
  const principals = access.callerPrincipals(caller.capability)
  for (;;) {
    wake.reading()
    const s = await deps.sessionById(sessionId)
    if (!s) {
      return finishAwait(ctx, isParent, caller, sessionId, {
        done: true,
        result: 'gone',
        snapshot: null,
      })
    }
    // A child on its way, of which only its start is recorded, says nothing yet.
    const present = presentOf(s, await deps.sessionNow(sessionId))
    const state = present.agentState ?? NOTHING_KNOWN
    // Rich agent ack first (it carries WHAT the child did): the child's most
    // recent ack addressed back to this caller since the wait began. Wins over
    // exit/settle classification — reported-then-exited is acked, not gone.
    const ack = (await svc.inbox(principals, { limit: 50 }))
      .filter((m) => m.kind === 'ack' && m.fromSession === sessionId && m.createdAt >= waitStart)
      .at(-1)
    if (ack) {
      return finishAwait(ctx, isParent, caller, sessionId, {
        done: true,
        result: 'acked',
        ack: await access.wire(ack),
        snapshot: await snap(s, state, present.activityAt, deps),
      })
    }
    // Exit without a fresh report: process gone, nothing for the parent to
    // re-prompt on this session (the other overnight-stall case).
    if (s.status === 'exited') {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'gone', snapshot: await snap(s, state, present.activityAt, deps) },
        state,
        s.status,
      )
    }
    // Blocked: needs parent/human (question menu) or escalation (error).
    if (state.state === 'blocked' || state.state === 'error') {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'blocked', snapshot: await snap(s, state, present.activityAt, deps) },
        state,
        s.status,
      )
    }
    // Clean finish: nothing of it runs any more, or it is parked.
    if (s.status === 'hibernated' || (state.state === 'idle' && !stillAtWork(state))) {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'done', snapshot: await snap(s, state, present.activityAt, deps) },
        state,
        s.status,
      )
    }
    if (Date.now() >= deadline) {
      const result = state.state === 'unknown' ? 'unknown' : 'working'
      return { done: false, result, snapshot: await snap(s, state, present.activityAt, deps) }
    }
    await wake.next(deadline)
  }
}

async function snap(
  s: SessionMeta,
  { state, need, error, waitingOn }: AgentState,
  activityAt: string,
  deps: MailHandlerContext['deps'],
): Promise<Record<string, unknown>> {
  const connected = s.machineId ? await deps.connectedMachines?.() : undefined
  return {
    sessionId: s.sessionId,
    // As shown: `reconnecting` while the server has no daemon link to its machine.
    status: shownSessionStatus(s.status, s.machineId ? connected?.has(s.machineId) : undefined),
    state,
    // What it still runs, when it works on no turn.
    ...(waitingOn ? { waitingOn } : {}),
    // Carry need/error so a blocked parent can act without a second lookup.
    ...(need ? { need } : {}),
    ...(error ? { error } : {}),
    title: s.title,
    ...(s.issueId ? { issueId: s.issueId } : {}),
    activityAt,
    ...(s.queuedMessageCount ? { queuedMessageCount: s.queuedMessageCount } : {}),
  }
}

/**
 * Parent-await consume-on-ack (POD-917/POD-923): when the caller is the child's
 * session parent and the await observed a settled/terminal state, retire the
 * session-parent wake sticky so a later genuine re-completion can re-fire once.
 * Never throws — missing dep or store errors must not break await.
 *
 * This is the durable write that makes `awaitAgent` a wait rather than a query.
 */
function finishAwait(
  ctx: MailHandlerContext,
  isParent: boolean,
  caller: { capability: Capability },
  childSessionId: SessionId,
  outcome: { done: boolean; result: string; snapshot: unknown; ack?: unknown },
  state?: AgentState,
  status?: string,
): { done: boolean; result: string; snapshot: unknown; ack?: unknown } {
  if (isParent && shouldConsumeSessionParentSettle(outcome.result, state, status)) {
    const parentId = caller.capability.actorSessionId
    if (parentId && ctx.observed) {
      // On the sync write entry point, as its own write after the wait (POD-6525).
      ctx.observed(childSessionId)
    } else if (parentId) {
      try {
        void Promise.resolve(
          ctx.deps.retireNotificationFact?.(
            `sessionparentnudge:phase-reported:${childSessionId}`,
            parentId,
          ),
        ).catch(() => undefined)
      } catch {
        // never throw from await
      }
    }
  }
  return outcome
}

/** Settled/terminal outcomes that mean the parent has observed the child settle. */
function shouldConsumeSessionParentSettle(
  result: string,
  state?: AgentState,
  status?: string,
): boolean {
  if (result === 'settled' || result === 'done' || result === 'gone') return true
  // Parent observed via rich ack (still a consume of the settle wake).
  if (result === 'acked') return true
  // result === 'blocked' on an error (the parent nudge fires on it).
  if (state?.state === 'error') return true
  if (status === 'exited' || status === 'hibernated') return true
  return false
}
