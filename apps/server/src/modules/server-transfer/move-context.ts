/**
 * A MOVE'S LIVE CONTEXT, built one way (POD-9201): by the effect that starts a move and by the
 * start of a server that finds one to resume. A context is live plumbing and is never stored, so
 * a resumed move's is built again: its input from the journal, who asked from the operation.
 */

import type { MachineId, UserId, UserRole, WorkspaceId } from '@podium/model'
import type { MachinesService } from '../machines/service'
import type { OperationEngine } from '../operations/engine'
import { serverMoveAuthorization } from './authorization'
import { type ServerMoveContext, serverMoveFaultHook } from './operation'
import { resolvedTransferPort, type ServerTransferService } from './service'
import {
  HOSTED_TRANSFER_CONFIRMATION,
  SERVER_TRANSFER_CONFIRMATION,
  type ServerTransferInput,
  type TransferRecord,
} from './types'

export interface ServerMoveContextParts {
  service: ServerTransferService
  engine: OperationEngine
  machines: MachinesService
  workspaceId: WorkspaceId
  roleOf(userId: UserId): Promise<UserRole | undefined>
}

export function serverMoveContext(
  parts: ServerMoveContextParts,
  move: {
    input: ServerTransferInput
    authorizedBy: string
    transferId: string
    retryOf?: string
  },
): ServerMoveContext {
  const { service, engine } = parts
  const { input, authorizedBy } = move
  const sourceMachineId = service.sourceMachineId()
  // A hosted move is the host machine's to manage.
  let targetMachineId: MachineId = sourceMachineId
  let address: Pick<ServerMoveContext, 'publicUrl' | 'bindHost' | 'port'>
  if (input.target.kind === 'hosted') {
    const url = new URL(input.target.origin)
    address = {
      publicUrl: input.target.origin,
      bindHost: '127.0.0.1',
      port: resolvedTransferPort({}, url.origin),
    }
  } else {
    const machine = input as Extract<ServerTransferInput, { target: { kind: 'machine' } }>
    targetMachineId = machine.target.machineId
    address = {
      publicUrl: machine.publicUrl,
      bindHost: machine.bindHost,
      port: resolvedTransferPort(machine, machine.publicUrl),
    }
  }
  const crash = serverMoveFaultHook()
  return {
    service,
    engine,
    input,
    authorization: serverMoveAuthorization({
      workspaceId: parts.workspaceId,
      authorizedBy,
      targetMachineId,
      machines: parts.machines,
      roleOf: parts.roleOf,
    }),
    authorizedBy,
    transferId: move.transferId,
    sourceMachineId,
    ...address,
    ...(move.retryOf ? { retryOf: move.retryOf } : {}),
    ...(crash ? { crash } : {}),
  }
}

/** The input a journaled move was started with; undefined when the record names no target. */
export function resumedMoveInput(record: TransferRecord): ServerTransferInput | undefined {
  if (record.hosted) {
    const { origin, grantSha256, moverMemberId } = record.hosted
    return {
      target: { kind: 'hosted', origin, grantSha256, moverMemberId },
      confirmation: HOSTED_TRANSFER_CONFIRMATION,
    }
  }
  if (!record.targetMachineId) return undefined
  return {
    target: { kind: 'machine', machineId: record.targetMachineId },
    publicUrl: record.publicUrl,
    bindHost: record.bindHost,
    port: record.port,
    confirmation: SERVER_TRANSFER_CONFIRMATION,
  }
}
