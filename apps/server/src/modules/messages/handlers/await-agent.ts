/**
 * Handler for the `mail.awaitAgent` contract (L3).
 *
 * `podium agent await <sessionId>`: a BOUNDED wait for the child. Returns an
 * actionable result the parent can branch on — never a false "still working"
 * when the child is blocked, done, or gone (docs/agent-comms-target.html
 * §09-D/§09-E; overnight-stall fix). NEVER hangs (every wait bounded).
 *
 * Precedence each read: (1) session missing → gone; (2) fresh ack since
 * waitStart → acked; (3) phase/status → blocked | done | gone (exited with no
 * report); (4) deadline → working. Only acks since waitStart count.
 *
 * WOKEN BY THE DATABASE, IN ANY PROCESS (POD-8164). The wait reads its rows once,
 * then again at each wake-up of the workspace's change log (`deps.changes`,
 * `WorkspaceWakeUps.subscribe`): a turn that ends, an ack that is written, a
 * session that is parked or removed each append to the log, whichever process
 * wrote it, and the wake-up reaches every process. A lost signal is healed by the
 * wake-up's own poll of the feed head (`DEFAULT_WAKE_UP_POLL_MS`, 5 s), so the
 * wait polls nothing itself; its only timer is its own time limit. It holds no
 * session object and hears no event of another process.
 *
 * CLASSIFICATION (the acceptance criterion asked for the check): a WAIT, not a
 * query — it retires a notification-fact claim on observing a settled child,
 * which is a durable write, and the shipped gate already authorizes it as a
 * `write` through the session-target gate. See the contract for the working.
 */

import type { awaitAgentContract, ContractInput } from '@podium/commands'
import type { SessionId, SessionMeta } from '@podium/model'
import { isSpawnedBy, shownSessionStatus } from '@podium/model'
import type { Capability } from '../../../issue-authz'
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
  const wake = new WakeUps(deps.changes)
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
  private readonly unsubscribe: (() => void) | undefined

  constructor(changes: ((listener: () => void) => () => void) | undefined) {
    this.unsubscribe = changes?.(() => {
      this.pending = true
      this.notify?.()
    })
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
    this.unsubscribe?.()
  }
}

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
        snapshot: await snap(s, deps),
      })
    }
    // Actionable phase/status — parent must never read these as "working".
    const phase = s.agentState?.phase
    // Exit without a fresh report: process gone, nothing for the parent to
    // re-prompt on this session (the other overnight-stall case).
    if (s.status === 'exited') {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'gone', snapshot: await snap(s, deps) },
        phase,
        s.status,
      )
    }
    // Blocked: needs parent/human (question menu) or escalation (error).
    if (phase === 'needs_user' || phase === 'errored') {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'blocked', snapshot: await snap(s, deps) },
        phase,
        s.status,
      )
    }
    // Clean finish: idle/ended harness phase, or hibernated (parked cleanly).
    if (s.status === 'hibernated' || phase === 'idle' || phase === 'ended') {
      return finishAwait(
        ctx,
        isParent,
        caller,
        sessionId,
        { done: true, result: 'done', snapshot: await snap(s, deps) },
        phase,
        s.status,
      )
    }
    if (Date.now() >= deadline) {
      return { done: false, result: 'working', snapshot: await snap(s, deps) }
    }
    await wake.next(deadline)
  }
}

async function snap(
  s: SessionMeta,
  deps: MailHandlerContext['deps'],
): Promise<Record<string, unknown>> {
  const connected = s.machineId ? await deps.connectedMachines?.() : undefined
  return {
    sessionId: s.sessionId,
    // As shown: `reconnecting` while the server has no daemon link to its machine.
    status: shownSessionStatus(s.status, s.machineId ? connected?.has(s.machineId) : undefined),
    ...(s.agentState?.phase ? { phase: s.agentState.phase } : {}),
    // Carry need/error so a blocked parent can act without a second lookup.
    ...(s.agentState?.need ? { need: s.agentState.need } : {}),
    ...(s.agentState?.error ? { error: s.agentState.error } : {}),
    title: s.title,
    ...(s.issueId ? { issueId: s.issueId } : {}),
    // The record's time (POD-8055): in a long turn, the turn's start or the last submit.
    ...(s.lastActiveAt ? { lastActiveAt: s.lastActiveAt } : {}),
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
  phase?: string,
  status?: string,
): { done: boolean; result: string; snapshot: unknown; ack?: unknown } {
  if (isParent && shouldConsumeSessionParentSettle(outcome.result, phase, status)) {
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
  phase?: string,
  status?: string,
): boolean {
  if (result === 'settled' || result === 'done' || result === 'gone') return true
  // Parent observed via rich ack (still a consume of the settle wake).
  if (result === 'acked') return true
  // result === 'blocked' with terminal error phase (parent nudge fires on errored).
  if (phase === 'idle' || phase === 'ended' || phase === 'errored' || phase === 'exited') {
    return true
  }
  if (status === 'exited' || status === 'hibernated') return true
  return false
}
