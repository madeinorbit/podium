/**
 * THE `machine.refresh` MACHINE COMMAND, THE SERVER'S HALF (POD-8005).
 *
 * A person's "check again now": the machine looks at what the body names (its inventory) and
 * ends the command succeeded. What it finds arrives as its reports, and only when it changed;
 * the command carries no answer. The server never waits for it.
 *
 * A machine that does not take the command within {@link MACHINE_REFRESH_START_WITHIN_MS} is
 * offline: the command expires unsent, and the machine looks again by itself when it connects.
 */
import { randomUUID } from 'node:crypto'
import type { MachineId, UserId } from '@podium/model'
import {
  MachineRefreshCommandBody as Body,
  type MachineRefreshCommandBody,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import {
  createMachineCommand,
  defineCommandKind,
  type MachineCommandView,
} from '../machine-commands'

/** The latest start of a refresh: one the machine has not taken by then expires unsent. */
export const MACHINE_REFRESH_START_WITHIN_MS = 15_000

defineCommandKind({ kind: 'machine.refresh', schema: Body })

/** Create a refresh, in the caller's transaction or one of its own. */
export async function createRefreshCommand(
  store: SessionStore,
  input: {
    readonly machineId: MachineId
    readonly what: MachineRefreshCommandBody['what']
    readonly onBehalfOf?: UserId
    readonly now?: number
  },
): Promise<MachineCommandView> {
  const now = input.now ?? Date.now()
  const body: MachineRefreshCommandBody = { what: [...input.what] }
  const { command } = await createMachineCommand(
    store,
    {
      id: `refresh:${randomUUID()}`,
      machineId: input.machineId,
      kind: 'machine.refresh',
      partition: 'machine:refresh',
      body,
      ...(input.onBehalfOf !== undefined ? { onBehalfOf: input.onBehalfOf } : {}),
      startBy: now + MACHINE_REFRESH_START_WITHIN_MS,
    },
    { now },
  )
  return command
}
