/**
 * STOP IS ONE MACHINE COMMAND, AND THE RECORD ENDS WITH IT (POD-6397, POD-7675; ADR 15 D2, D5).
 *
 * Pressing Stop is an effect record of kind `session.interrupt`, its target the session, its
 * input the turn the person saw running (`turn`: the session's `agentState.turnStartedAt`).
 * Every device shows "Interrupting…" until the record ends.
 *
 * FOR AN AGENT the run does the server's part and hands the rest to the machine:
 *  - it pulls a queued send back first, as before (`retractForInterrupt`), and says so on the
 *    record's stage, so whichever process ends the record knows;
 *  - it creates the `session.interrupt` machine command (`interrupt-command.ts`), naming the
 *    session, the turn and how long the daemon waits ({@link SESSION_INTERRUPT_DEADLINE_MS}).
 *    The daemon owns the turn marker and the agent state: it judges, asks the driver, waits on
 *    its own state and reports one result;
 *  - the record ends when the command ends, in the transaction that ended it, in whichever
 *    process ended it (`session-interrupt-settler.ts`, registered by every ledger composition,
 *    the background worker's included, POD-7755): `already` → succeeded with
 *    `ended: 'already'`; `stopped` → succeeded with `ended: 'stopped'`; `refused` → failed with
 *    code `refused` and the driver's reason; `deadline` → failed with code `deadline`; a command
 *    the machine did not take in time (expired) → failed with code `unreachable`. A stop that
 *    pulled a queued send back and is then refused, finds its turn over, or cannot reach the
 *    machine still completed: succeeded with `requested: 'retraction'`.
 *  - THE ONE TIMER LEFT ON THE SERVER is the last bound for the person: no result
 *    {@link SESSION_INTERRUPT_GRACE_MS} after the record's deadline, and the record fails with
 *    code `deadline` and the command is cancelled. It reads nothing about the session.
 *
 * A SHELL has no turns: the keystroke is the whole effect, as before.
 *
 * RECOVER (the server stopped while it waited) reads the command: ended → its outcome; not ended
 * → wait for its end under the same last bound. It reads nothing about the session.
 */

import {
  actorAgent,
  actorSystem,
  actorUser,
  asAgentIdentityId,
  type EffectTarget,
  SESSION_INTERRUPT_KIND,
  type SessionId,
  type UserId,
} from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import { isMachineCommandEnded } from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from '../effects/registry'
import type { LocalRefreshFeed } from '../local-refresh'
import { cancelMachineCommand, getMachineCommand } from '../machine-commands'
import { NO_TARGET } from '../sync-write/registry'
import { sessionCommandCtx } from './command-ctx'
import type { InboxPrincipalReference } from './inbox'
import { interruptCommandIdFor, SESSION_INTERRUPT_DEADLINE_MS } from './interrupt-command'
import { failed, interruptOutcomeOf, RETRACTED, retractionDone } from './session-interrupt-settler'

export {
  interruptThroughEffect,
  NO_TURN_RUNNING,
  SESSION_INTERRUPT_WAIT_MS,
} from './interrupt-submit'
export { interruptOutcomeOf } from './session-interrupt-settler'
export { SESSION_INTERRUPT_DEADLINE_MS, SESSION_INTERRUPT_KIND }

/** How long after the record's deadline the server gives up on a result. */
export const SESSION_INTERRUPT_GRACE_MS = 5_000

export const SessionInterruptInput = z.object({
  /** The turn the person saw (`agentState.turnStartedAt`); absent: the one running now. */
  turn: z.string().min(1).max(64).optional(),
  /** The send this stop retracts if it has not reached the agent (the old route's). */
  messageId: z.string().min(1).max(200).optional(),
})
export type SessionInterruptInput = z.infer<typeof SessionInterruptInput>

export interface SessionInterruptEffectDeps {
  readonly localRefresh: Pick<LocalRefreshFeed, 'on'>
  modules(): RegistryModules
  /** The server's clock, which the record's deadline is on. */
  now(): number
  /** The workspace's store: its effect records and machine commands. */
  store: SessionStore
  /** The last bound past the record's deadline; tests shorten it. */
  graceMs?: number
}

/** The ways an interrupt can end, as its record's `result.ended`. */
export type InterruptEnded = 'already' | 'stopped' | 'requested'

/** The outcome a settled record already holds, for a run that finds it ended. */
function outcomeOfRow(row: EffectRow): EffectOutcome {
  switch (row.status) {
    case 'succeeded':
      return { status: 'succeeded', ...(row.result != null ? { result: row.result } : {}) }
    case 'failed':
      return {
        status: 'failed',
        error: row.error ?? { code: 'failed', message: 'failed' },
        ...(row.result != null ? { result: row.result } : {}),
      }
    case 'cancelled':
      return { status: 'cancelled' }
    default:
      return { status: 'unknown', ...(row.error ? { error: row.error } : {}) }
  }
}

const isOpen = (row: EffectRow): boolean => row.status === 'pending' || row.status === 'running'

export function registerSessionInterruptEffect(deps: SessionInterruptEffectDeps): void {
  const effects = deps.modules().effects
  if (effects === undefined) throw new Error('session interrupt: no effects module')
  const { store } = deps
  const graceMs = deps.graceMs ?? SESSION_INTERRUPT_GRACE_MS

  /**
   * The record once it has ended (on this process or any other: each commit's wake-up re-reads
   * it), or `undefined` at `until` (the server's clock) or on abort.
   */
  const awaitRecordEnd = (
    id: string,
    until: number,
    signal: AbortSignal,
  ): Promise<EffectRow | undefined> =>
    new Promise((resolve) => {
      let done = false
      let reading = false
      let again = false
      const finish = (row: EffectRow | undefined) => {
        if (done) return
        done = true
        offRefresh()
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(row)
      }
      const check = () => {
        if (done) return
        if (reading) {
          again = true
          return
        }
        reading = true
        void store.effects.get(id).then(
          (row) => {
            reading = false
            if (row !== undefined && !isOpen(row)) finish(row)
            else if (again) {
              again = false
              check()
            }
          },
          () => {
            reading = false
          },
        )
      }
      const offRefresh = deps.localRefresh.on(['effect'], (change) => {
        if ('all' in change || change.ids.includes(id)) check()
      })
      const timer = setTimeout(() => finish(undefined), Math.max(0, until - deps.now()))
      timer.unref?.()
      const onAbort = () => finish(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      check()
    })

  /** Wait for the command's end under the record's last bound; then cancel and say so. */
  const waitForEnd = async (
    ctx: EffectRunContext<SessionInterruptInput>,
  ): Promise<EffectOutcome> => {
    const { record } = ctx
    const commandId = interruptCommandIdFor(record.id)
    const deadlineAt = record.deadlineAt ?? record.createdAt + SESSION_INTERRUPT_DEADLINE_MS
    const ended = await awaitRecordEnd(record.id, deadlineAt + graceMs, ctx.signal)
    if (ended !== undefined) return outcomeOfRow(ended)
    // This process is stopping: the record stays running, and recovery waits on elsewhere.
    if (ctx.stopped.aborted) return { status: 'running' }
    const command = await getMachineCommand(store, commandId)
    if (command !== undefined && isMachineCommandEnded(command.state)) {
      const fresh = (await store.effects.get(record.id)) ?? record
      const outcome = interruptOutcomeOf(command, fresh)
      if (outcome !== undefined) return outcome
    }
    if (ctx.signal.aborted && (await ctx.cancelRequested())) {
      // A person's cancel: the command stops, and its end ends the record.
      await cancelMachineCommand(store, commandId)
      return { status: 'cancelled' }
    }
    // The last bound: no result in time.
    await cancelMachineCommand(store, commandId)
    const seconds = Math.round((deadlineAt - record.createdAt) / 1000)
    return failed('deadline', `The agent did not stop within ${seconds} s.`)
  }

  const run = async (ctx: EffectRunContext<SessionInterruptInput>): Promise<EffectOutcome> => {
    const sessionId = ctx.record.target.id as SessionId
    const { turn, messageId } = ctx.input
    const sessions = deps.modules().sessions
    const session = await sessions.sessionById(sessionId)
    // A shell has no turns: the keystroke (or the retraction) is all.
    if (session === undefined || session.agentKind === 'shell') {
      const outcome = await sessions.interruptTurn({
        sessionId,
        ...(messageId ? { sourceMessageId: messageId } : {}),
        principal: inboxPrincipalOf(ctx.record),
      })
      if (!outcome.ok) return failed('refused', outcome.reason)
      return { status: 'succeeded', result: { ended: 'requested', requested: outcome.requested } }
    }
    const inbox = sessions.inbox
    const retracted = await inbox.retractForInterrupt({
      sessionId,
      ...(messageId ? { sourceMessageId: messageId } : {}),
      ...(turn !== undefined ? { turn } : {}),
    })
    // Said on the record BEFORE the command exists, so the process that ends it knows.
    await ctx.stage('interrupting', retracted ? RETRACTED : undefined)
    const made = await inbox.requestInterruptCommand(sessionId, {
      ...(turn !== undefined ? { turn } : {}),
      commandId: interruptCommandIdFor(ctx.record.id),
      ...(ctx.record.createdBy !== null ? { onBehalfOf: ctx.record.createdBy as UserId } : {}),
    })
    if (!('ok' in made)) {
      if (retracted) return retractionDone
      return failed('refused', inbox.interruptRefusalReason(session.agentKind, made))
    }
    return await waitForEnd(ctx)
  }

  const recover = async (ctx: EffectRunContext<SessionInterruptInput>): Promise<EffectOutcome> => {
    const command = await getMachineCommand(store, interruptCommandIdFor(ctx.record.id))
    if (command === undefined) {
      return failed('interrupted', 'The server restarted before the stop reached the machine.')
    }
    if (isMachineCommandEnded(command.state)) {
      const outcome = interruptOutcomeOf(command, ctx.record)
      if (outcome !== undefined) return outcome
    }
    return await waitForEnd(ctx)
  }

  const executor: EffectExecutor<SessionInterruptInput> = {
    kind: SESSION_INTERRUPT_KIND,
    input: SessionInterruptInput,
    deadlineMs: SESSION_INTERRUPT_DEADLINE_MS,
    /** A session this caller may command (`sessions.interrupt`), by its full id. */
    target: async (target: EffectTarget, principal: CommandPrincipal) => {
      if (principal.kind === 'system' || target.kind !== 'session') return undefined
      const plane = await sessionCommandCtx(deps.modules(), principal.capability, false, 'trpc')
      try {
        const row = await plane.target(target.id as SessionId, 'sessions.interrupt')
        return row?.sessionId === target.id ? NO_TARGET : undefined
      } catch {
        return undefined
      }
    },
    run,
    recover,
  }
  effects.executors.register(executor)
}

/** Who pressed Stop, as the inbox attributes the keystroke it may type. */
function inboxPrincipalOf(record: EffectRow): InboxPrincipalReference {
  const agent = record.actor?.startsWith('session:')
    ? record.actor.slice('session:'.length)
    : undefined
  const onBehalfOf = record.createdBy as UserId | null
  if (agent !== undefined) {
    return {
      kind: 'agent',
      attribution: { actor: actorAgent(asAgentIdentityId(agent)), onBehalfOf },
      principalRef: agent,
      delegation: asDelegationRef(agent),
    }
  }
  if (onBehalfOf !== null) {
    return {
      kind: 'user',
      attribution: { actor: actorUser(onBehalfOf), onBehalfOf },
      principalRef: onBehalfOf,
      delegation: null,
    }
  }
  return {
    kind: 'system',
    attribution: { actor: actorSystem('session.interrupt'), onBehalfOf: null },
    principalRef: 'session.interrupt',
    delegation: null,
  }
}
