/**
 * THE `session.interrupt` MACHINE COMMAND, THE SERVER'S HALF (POD-7675; ADR 15 D2, D5).
 *
 * Stopping an agent's turn is one machine command. The server creates it, naming the session,
 * the turn the person saw and how long the daemon waits for that turn to end; the daemon judges
 * with its own agent state, asks the driver, waits, and reports one result (`already`,
 * `stopped`, `refused`, `deadline`; `apps/daemon/src/runtime/session-interrupt-command.ts`). The
 * server reads nothing about the session to decide how a stop ended.
 *
 * A stop that cannot reach the machine within {@link SESSION_INTERRUPT_START_WITHIN_MS} expires
 * and is never delivered late.
 */
import { randomUUID } from 'node:crypto'
import type { MachineId, SessionId, UserId } from '@podium/model'
import { SessionInterruptCommandBody, SessionInterruptCommandResult } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import {
  commandIdOfEffect,
  createMachineCommand,
  defineCommandKind,
  effectIdOfCommand,
  type MachineCommandView,
} from '../machine-commands'
import { HANDOFF_OPEN_TEXT } from './run-request'

/** How long the daemon waits for the stopped turn to end; the effect record's deadline too. */
export const SESSION_INTERRUPT_DEADLINE_MS = 30_000

/** The latest start of a stop: one the machine has not taken by then expires unsent. */
export const SESSION_INTERRUPT_START_WITHIN_MS = 5_000

defineCommandKind({
  kind: 'session.interrupt',
  schema: SessionInterruptCommandBody,
  // A member who lost the machine between the press and the hand-over stops nothing.
  recheck: true,
  // A stop is never refused for a full backlog (POD-7907): a headless session's access stop
  // (POD-7880) is this command, and every one expires unsent after
  // SESSION_INTERRUPT_START_WITHIN_MS, which bounds how many wait.
  neverRefusedForBacklog: true,
})

/** The command that carries the stop of an effect record: one per record. */
export const interruptCommandIdFor = (effectId: string): string => commandIdOfEffect(effectId)

/** The effect id a stop's command serves, or `undefined` for a stop no record asked for. */
export const effectIdOfInterruptCommand = (commandId: string): string | undefined =>
  effectIdOfCommand(commandId)

export interface CreateInterruptCommandInput {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  /** The turn the stop is for; absent, whatever turn runs when the daemon asks. */
  readonly turn?: string
  /** Default: a fresh id, for a stop no effect record asked for. */
  readonly commandId?: string
  readonly onBehalfOf?: UserId
  readonly waitMs?: number
  readonly now?: number
}

/** Create the stop's command, in the caller's transaction or one of its own. */
export async function createInterruptCommand(
  store: SessionStore,
  input: CreateInterruptCommandInput,
): Promise<MachineCommandView> {
  const now = input.now ?? Date.now()
  // NOTHING STARTS UNDER AN OPEN MOVE (POD-8072), decided on the row in this transaction.
  if ((await store.sessions.getSession(input.sessionId))?.handoffTargetMachineId) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: HANDOFF_OPEN_TEXT })
  }
  const body: SessionInterruptCommandBody = {
    sessionId: input.sessionId,
    ...(input.turn !== undefined ? { turn: input.turn } : {}),
    waitMs: input.waitMs ?? SESSION_INTERRUPT_DEADLINE_MS,
  }
  const { command } = await createMachineCommand(
    store,
    {
      id: input.commandId ?? `interrupt:${randomUUID()}`,
      machineId: input.machineId,
      kind: 'session.interrupt',
      // ITS OWN PARTITION (POD-8062): a stop never waits behind the session's message deliveries
      // (`session.deliver`, partition `session:<id>`), whose next one may wait for the session.
      partition: `session-stop:${input.sessionId}`,
      body,
      ...(input.onBehalfOf !== undefined ? { onBehalfOf: input.onBehalfOf } : {}),
      startBy: now + SESSION_INTERRUPT_START_WITHIN_MS,
    },
    { now },
  )
  return command
}

/** The daemon's judgement of an ended stop, when it reported one. */
export function interruptResultOf(
  command: Pick<MachineCommandView, 'result'>,
): SessionInterruptCommandResult['ended'] | undefined {
  const parsed = SessionInterruptCommandResult.safeParse(command.result)
  return parsed.success ? parsed.data.ended : undefined
}
