/**
 * THE `session.interrupt` MACHINE COMMAND, THE SERVER'S HALF (POD-7675, POD-8016; ADR 15 D2, D5).
 *
 * Stopping an agent's turn is one machine command. The server creates it, naming the session,
 * the turn the person saw and how long the daemon waits for that turn to end; the daemon judges
 * with its own agent state, asks the driver, waits, and reports one result (`already`,
 * `stopped`, `refused`, `deadline`; `apps/daemon/src/runtime/session-interrupt-command.ts`). The
 * server reads nothing about the session to decide how a stop ended.
 *
 * PRESSING STOP is a person's request through `effects.create` (`interrupt-request.ts`): the
 * record and the command are stored in one unit of work, and the record ends in the transaction
 * that ends the command, in whichever process ends it, as `sessionInterruptStatus` reads the end
 * (`@podium/protocol/command-status`). No server process waits for it and no server timer bounds
 * it: the daemon bounds the turn's end (`waitMs`) and the command's start (`startBy`). A stop
 * the machine took and then dropped off with stays running, with its machine offline, until the
 * machine's result settles it at its next connect; the person may cancel it any time.
 *
 * THE SERVER'S OWN STOPS have no record (`record: 'on-request'`): a credential's access stop
 * (`access-stop-command.ts`) and a model switch's interrupt (`switch-credential.ts`) create the
 * command by an id of their own (`interrupt:<uuid>`) through {@link createInterruptCommand}.
 */
import { randomUUID } from 'node:crypto'
import {
  type EffectTarget,
  type MachineId,
  SESSION_INTERRUPT_KIND,
  type SessionId,
  type UserId,
} from '@podium/model'
import { sessionInterruptStatus } from '@podium/protocol/command-status'
import { SessionInterruptCommandBody } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { SessionStore } from '../../store'
import {
  createMachineCommand,
  defineCommandKind,
  type MachineCommandView,
} from '../machine-commands'
import {
  buildSessionInterrupt,
  maySessionInterrupt,
  SESSION_INTERRUPT_DEADLINE_MS,
  SESSION_INTERRUPT_START_WITHIN_MS,
  SessionInterruptInput,
  sessionStopPartition,
} from './interrupt-request'
import { HANDOFF_OPEN_TEXT } from './run-request'

export { SESSION_INTERRUPT_DEADLINE_MS, SESSION_INTERRUPT_START_WITHIN_MS, SessionInterruptInput }

defineCommandKind<SessionInterruptCommandBody>({
  kind: SESSION_INTERRUPT_KIND,
  schema: SessionInterruptCommandBody,
  // A member who lost the machine between the press and the hand-over stops nothing.
  recheck: true,
  // A stop is never refused for a full backlog (POD-7907): a headless session's access stop
  // (POD-7880) is this command, and every one expires unsent after
  // SESSION_INTERRUPT_START_WITHIN_MS, which bounds how many wait.
  neverRefusedForBacklog: true,
  status: {
    view: sessionInterruptStatus,
    record: 'on-request',
    about: (body): EffectTarget => ({ kind: 'session', id: body.sessionId }),
    supersede: true,
    request: {
      input: SessionInterruptInput as unknown as z.ZodType<SessionInterruptInput>,
      allowed: async (target, principal, { store }) =>
        await maySessionInterrupt(store, target, principal),
      build: async (input: SessionInterruptInput, target, principal, context) =>
        await buildSessionInterrupt(context, input, target, principal),
    },
  },
})

export interface CreateInterruptCommandInput {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  /** The turn the stop is for; absent, whatever turn runs when the daemon asks. */
  readonly turn?: string
  readonly onBehalfOf?: UserId
  readonly now?: number
}

/** Create a stop the server decides, with no record, in the caller's transaction or its own. */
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
    waitMs: SESSION_INTERRUPT_DEADLINE_MS,
  }
  const { command } = await createMachineCommand(
    store,
    {
      id: `interrupt:${randomUUID()}`,
      machineId: input.machineId,
      kind: SESSION_INTERRUPT_KIND,
      // ITS OWN PARTITION (POD-8062): a stop never waits behind the session's message deliveries
      // (`session.deliver`, partition `session:<id>`), whose next one may wait for the session.
      partition: sessionStopPartition(input.sessionId),
      body,
      ...(input.onBehalfOf !== undefined ? { onBehalfOf: input.onBehalfOf } : {}),
      startBy: now + SESSION_INTERRUPT_START_WITHIN_MS,
    },
    { now },
  )
  return command
}
