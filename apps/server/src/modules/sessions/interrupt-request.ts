/**
 * A PERSON'S STOP, ON ROWS (POD-8016): who may ask for a `session.interrupt`, and what the
 * create stores in its unit of work. It runs in any process, an api process that holds no
 * session object and no daemon link included: it reads and writes rows only, and everything
 * after the commit is the machine process's (the hand-over of the stop and of any retract) or
 * the ending transaction's (`sessionInterruptStatus.outcome`).
 *
 * THE SERVER'S PART OF A STOP, BEFORE THE MACHINE'S:
 * - it pulls a queued send back first (POD-4776, POD-6397). A stop for a named turn pulls back
 *   only the send it names: the head of the queue may be the NEXT turn's message. A row no
 *   machine holds is deleted here and its message cancelled; a held row is asked back by a
 *   `session.retract` command (`withdrawQueuedRow`, POD-8062), whose end settles it. With no
 *   queued row, a send the message ledger still holds is cancelled (the old
 *   `interruptedPending`, here on rows: the retract's stamp, then the cancel of a message
 *   nothing past the server holds);
 * - a stop that names a message its own person sent takes the message along (`rowId`, POD-9602):
 *   right after a send the turn the person saw is the one before, and only the machine knows
 *   whether the message still waits, is being typed or runs. Another person's message, or an
 *   agent's, is never named: the turn it opened is not this person's to stop this way;
 * - a stop that pulled a send back says so on its record from the start (`STOP_RETRACTED`);
 * - an older stop of the session that has not ended is cancelled: the newest is the stop that
 *   runs, and its record's `supersede` removes the older ones once they have ended;
 * - the command: partition `session-stop:<id>` (a stop never waits behind the session's
 *   deliveries), the turn, the daemon's wait, and a latest start 5 s away: a stop the machine
 *   has not taken by then expires and is never delivered late.
 *
 * A SHELL has no turn and no driver: its stop is the same command, and the daemon, which holds
 * its terminal, types its abort key (the record is done once it is typed).
 *
 * A session that is not running has no turn to stop: refused, unless a send was pulled back,
 * which is the whole stop (answered at once, no command).
 */
import {
  type EffectTarget,
  isMessagePending,
  MessageDelivery,
  SESSION_INTERRUPT_KIND,
  type SessionId,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import {
  commandReasonText,
  type SessionInterruptResult,
  STOP_RETRACTED,
  sessionInterruptStatus,
} from '@podium/protocol/command-status'
import type { SessionInterruptCommandBody } from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { SessionRow, SessionStore } from '../../store'
import {
  type CommandBuildContext,
  cancelMachineCommand,
  effectIdOfCommand,
  type RequestAnswered,
  type RequestedCommand,
} from '../machine-commands'
import { commitMessages } from '../messages/writer'
import { NO_TARGET, type SyncWriteTarget } from '../sync-write/registry'
import { moveWithdrawnMessage, withdrawQueuedRow } from './deliver-command'
import { inboxRowOf } from './queued-row'
import { liveSessionRow, rowSessionTarget } from './session-gate-rows'

/** How long the daemon waits for the stopped turn to end. */
export const SESSION_INTERRUPT_DEADLINE_MS = 30_000

/** The latest start of a stop: one the machine has not taken by then expires unsent. */
export const SESSION_INTERRUPT_START_WITHIN_MS = 5_000

/** A session's stops run in their own partition, never behind its message deliveries. */
export const sessionStopPartition = (sessionId: string): string => `session-stop:${sessionId}`

export const SessionInterruptInput = z.object({
  /** The turn the person saw (`agentState.turnStartedAt`); absent: the one running now. */
  turn: z.string().min(1).max(64).optional(),
  /** The send this stop retracts if it has not reached the agent (the old route's). */
  messageId: z.string().min(1).max(200).optional(),
})
export type SessionInterruptInput = z.infer<typeof SessionInterruptInput>

const conflict = (reason: 'not-running' | 'handoff-open'): SyncSubmitRefusal => ({
  kind: 'conflict',
  message: commandReasonText(sessionInterruptStatus, reason) ?? reason,
})

/**
 * May `principal` stop this session: the command plane's gate for `sessions.interrupt` (the
 * owner, an agent's issue scope, machine use), on rows. Never throws.
 */
export async function maySessionInterrupt(
  store: SessionStore,
  target: EffectTarget,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (principal.kind === 'system' || target.kind !== 'session') return undefined
  try {
    const row = await rowSessionTarget(
      store,
      principal,
      target.id as SessionId,
      'sessions.interrupt',
    )
    return row?.sessionId === target.id ? NO_TARGET : undefined
  } catch {
    // A gate refusal (scope, machine use, an ambiguous prefix) refuses alike.
    return undefined
  }
}

/** The stop for `target`, in the create's unit of work. */
export async function buildSessionInterrupt(
  context: CommandBuildContext,
  input: SessionInterruptInput,
  target: EffectTarget,
  principal: CommandPrincipal,
): Promise<RequestedCommand<SessionInterruptCommandBody> | RequestAnswered | SyncSubmitRefusal> {
  const { store, writer, now } = context
  if (target.kind !== 'session') return { kind: 'target-not-found' }
  const row = await liveSessionRow(store, target.id)
  if (row === undefined) return { kind: 'target-not-found' }
  const { retracted, message } = await pullBack(context, row, input, principal)
  const running = row.status === 'live' || row.status === 'starting'
  if (!running || row.handoffTargetMachineId) {
    // The send pulled back was the whole stop.
    if (retracted) {
      return {
        machineId: row.machineId,
        answered: { ended: 'requested', requested: 'retraction' } satisfies SessionInterruptResult,
      }
    }
    return conflict(running ? 'handoff-open' : 'not-running')
  }
  await cancelOlderStops(store, writer, row.id, now)
  return {
    machineId: row.machineId,
    partition: sessionStopPartition(row.id),
    body: {
      sessionId: row.id,
      ...(input.turn !== undefined ? { turn: input.turn } : {}),
      ...(message ?? {}),
      waitMs: SESSION_INTERRUPT_DEADLINE_MS,
    },
    startBy: now + SESSION_INTERRUPT_START_WITHIN_MS,
    ...(retracted ? { recordResult: STOP_RETRACTED } : {}),
  }
}

interface PulledBack {
  /** The send is gone now: deleted here, its message cancelled. */
  readonly retracted: boolean
  /** The send the machine may still hold, type or run, when it is this person's own. */
  readonly message?: Pick<SessionInterruptCommandBody, 'rowId' | 'queued'>
}

/**
 * Pull the stop's queued send back, on rows. A held row's retract is on its way and answers
 * `retracted: false`; the machine then judges by the message itself.
 */
async function pullBack(
  context: CommandBuildContext,
  session: SessionRow,
  input: SessionInterruptInput,
  principal: CommandPrincipal,
): Promise<PulledBack> {
  const { store, writer, now } = context
  if (input.turn !== undefined && input.messageId === undefined) return { retracted: false }
  const rows = (await store.sync.listQueuedMessages(session.id)).map(inboxRowOf)
  // Only the head can have crossed into the agent; a named send is found by its id.
  const head = input.messageId
    ? rows.find((queued) => queued.sourceMessageId === input.messageId)
    : (rows.find((queued) => queued.attempts > 0) ?? rows[0])
  if (head === undefined) {
    if (await cancelHeldSend(context, session.id, input.messageId)) return { retracted: true }
    // Past the queue: typed, or running already. A row's id is its message's (`turn-rows.ts`).
    const { messageId } = input
    return messageId !== undefined && (await sentBy(store, session.id, messageId, principal))
      ? { retracted: false, message: { rowId: messageId } }
      : { retracted: false }
  }
  const withdrawn = await withdrawQueuedRow(
    store,
    { id: session.id, machineId: session.machineId },
    head,
    { now },
  )
  if (withdrawn !== 'cancelled') {
    return head.sourceMessageId &&
      (await sentBy(store, session.id, head.sourceMessageId, principal))
      ? { retracted: false, message: { rowId: head.id, queued: true } }
      : { retracted: false }
  }
  if (head.sourceMessageId) {
    await moveWithdrawnMessage(store, writer, session.id, head.sourceMessageId, 'cancelled')
  }
  return { retracted: true }
}

/** Is `messageId` a message to this session that the person pressing Stop sent? */
async function sentBy(
  store: SessionStore,
  sessionId: SessionId,
  messageId: string,
  principal: CommandPrincipal,
): Promise<boolean> {
  if (principal.kind !== 'user') return false
  const message = await store.messages.getMessage(messageId)
  return (
    message?.fromKind === 'operator' &&
    message.toKind === 'session' &&
    message.toId === sessionId &&
    message.attribution?.onBehalfOf === principal.user
  )
}

/**
 * A person's send the message ledger still holds, with no queued row: the named one, or the
 * newest pending one to the session. Its retract is stamped first (a push that read it as held
 * a moment ago does not write its row), and it is cancelled while nothing past the server holds
 * it (`stored`). True when it is cancelled.
 */
async function cancelHeldSend(
  context: CommandBuildContext,
  sessionId: SessionId,
  messageId: string | undefined,
): Promise<boolean> {
  const { store, writer, now } = context
  const message = messageId
    ? await store.messages.getMessage(messageId)
    : await store.messages.latestPendingOperatorForSession(sessionId)
  if (
    !message ||
    !isMessagePending(message.deliveryStatus) ||
    !MessageDelivery.canMove(message.deliveryStatus, 'cancelled') ||
    message.fromKind !== 'operator' ||
    message.toKind !== 'session' ||
    message.toId !== sessionId
  ) {
    return false
  }
  const at = new Date(now).toISOString()
  await commitMessages(writer, async (scope) => {
    await store.messages.requestRetract(scope, message.id, at)
  })
  await moveWithdrawnMessage(store, writer, sessionId, message.id, 'cancelled', 'stored')
  return (await store.messages.getMessage(message.id))?.deliveryStatus === 'cancelled'
}

/**
 * The session's stops of earlier presses that have not ended: each record is flagged and its
 * command cancelled, as a person's cancel does. One not handed over ends `cancelled` here; one
 * the machine has ends when the machine answers. A command no record asked for (an access stop)
 * is left alone.
 */
async function cancelOlderStops(
  store: SessionStore,
  writer: CommandBuildContext['writer'],
  sessionId: SessionId,
  now: number,
): Promise<void> {
  const open = await store.machineCommands.openAllOfKindInPartition(
    sessionStopPartition(sessionId),
    SESSION_INTERRUPT_KIND,
  )
  for (const command of open) {
    const effectId = effectIdOfCommand(command.id)
    if (effectId === undefined || command.cancelRequested) continue
    await writer.commit({
      write: async (scope) => await store.effects.flagCancelCommand(scope, effectId, now),
    })
    await cancelMachineCommand(store, command.id, { now })
  }
}
