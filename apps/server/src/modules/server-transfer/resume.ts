/**
 * A MOVE THAT A RESTART INTERRUPTED BEFORE ITS FENCE (POD-9201). The operation row and the
 * journal say where it was; this is what a start does about it:
 *
 *  - `context` and `reality` are what the engine adopts the operation with, before the server
 *    listens. Every machine is still away then, so a move that can go on is only deferred.
 *  - `start`, once the server listens, waits for the machines the move needs and resumes it.
 *    There is no time limit: a person can cancel a move whose target stays away.
 *  - A move that cannot go on ends here. Its operation failed with the reason, so nothing would
 *    ever run it again: its journal is aborted, and the next move can start.
 *
 * Machines that still hold their reports for a move that ended are released when they connect
 * (`ServerTransferService.machineConnected`).
 */

import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import { isTerminalOperationState } from '@podium/protocol'
import type { OperationRow } from '../operations/store'
import { safelyRecoverableBeforeFence } from './journal'
import { resumedMoveInput, type ServerMoveContextParts, serverMoveContext } from './move-context'
import type { ServerMoveContext, ServerMoveReality } from './operation'
import type { TransferRecord } from './types'

const log = createLogger('server:server-transfer')

/**
 * The pause between two looks. The wait lasts as long as a machine is away, which can be days, and
 * a look can read the machines from the database, or log that it failed. A machine takes seconds
 * to connect again and the move itself takes minutes, so nobody notices one second more. The first
 * look does not wait.
 */
const POLL_MS = 1_000

export interface InterruptedMoveDeps extends ServerMoveContextParts {
  hostMachineId: MachineId | undefined
  /** This process holds the machine's link now. */
  linkedHere(machineId: MachineId): boolean
  /** The machine counts as online: its link is up and the server has recorded it. */
  online(machineId: MachineId): Promise<boolean>
}

export interface InterruptedMove {
  context(row: OperationRow): ServerMoveContext | undefined
  reality(promotion: Pick<ServerMoveReality, 'promoted' | 'promoting'>): ServerMoveReality
  start(): void
  stop(): void
}

export function interruptedMove(deps: InterruptedMoveDeps): InterruptedMove {
  const { service, engine } = deps
  let next: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  /** The journal's move, while it is this server's and stopped before its fence. */
  const interrupted = (): TransferRecord | undefined => {
    const entry = service.status()
    return entry &&
      safelyRecoverableBeforeFence(entry.state) &&
      entry.record.sourceMachineId === deps.hostMachineId
      ? entry.record
      : undefined
  }

  /** The machines the move cannot go on without: its target, and this server's own. */
  const targetOnline = async (record: TransferRecord): Promise<boolean> => {
    const needed: MachineId[] = []
    if (record.targetMachineId) needed.push(record.targetMachineId)
    if (record.targetMachineId || (await service.needsOwnMachine()))
      needed.push(record.sourceMachineId)
    if (!needed.every((id) => deps.linkedHere(id))) return false
    for (const id of needed) if (!(await deps.online(id))) return false
    return true
  }

  const facts = () => ({
    journal: service.status(),
    ...(deps.hostMachineId ? { machineId: deps.hostMachineId } : {}),
    now: Date.now(),
  })

  /** One look at the move: true once it goes on or has ended. */
  const settle = async (record: TransferRecord): Promise<boolean> => {
    const { operationId } = record
    if (engine.isAdoptionDeferred(operationId)) {
      if (!(await targetOnline(record)) || stopped) return false
      await engine.resumeDeferredAdoption(operationId, { ...facts(), targetOnline: true })
      if (engine.isAdoptionDeferred(operationId)) return false
    }
    const row = await engine.get(operationId)
    if (!row || isTerminalOperationState(row.state)) await service.abandon(operationId, 'ended')
    return true
  }

  /** Look until it is settled, each look after the last one ended. */
  const watch = async (record: TransferRecord): Promise<void> => {
    const settled = await settle(record).catch((error: unknown) => {
      log.warn('an interrupted server move could not be settled; trying again', {
        operationId: record.operationId,
        err: error,
      })
      return false
    })
    if (settled || stopped) return
    next = setTimeout(() => void watch(record), POLL_MS)
    next.unref?.()
  }

  return {
    context: (row) => {
      const record = interrupted()
      const authorizedBy = row.operation?.details?.authorizedBy
      if (record?.operationId !== row.id || typeof authorizedBy !== 'string') return undefined
      const input = resumedMoveInput(record)
      return (
        input && serverMoveContext(deps, { input, authorizedBy, transferId: record.transferId })
      )
    },
    // At a start no machine is connected yet, and a hosted move waits for the server to serve:
    // the first answer is always that the move is deferred, or that it cannot go on.
    reality: (promotion) => ({ ...promotion, ...facts(), targetOnline: false }),
    start: () => {
      const record = interrupted()
      if (record) void watch(record)
    },
    stop: () => {
      stopped = true
      clearTimeout(next)
    },
  }
}
