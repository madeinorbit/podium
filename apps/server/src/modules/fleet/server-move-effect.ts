/**
 * A SERVER MOVE AS AN EFFECT RECORD (ADR 12 D5 E3, POD-6358).
 *
 * `server.move` is the intent to move this Podium server onto another paired
 * machine. Its record is created through `sync.submit` (by the old
 * `machines.moveServer` route today); the Operations engine's `server-move`
 * kind is its executor (`operations/effects.ts`). The engine keeps the whole
 * transfer: its steps, the reauthorization at every apply phase, the sealed
 * handoff to the successor. The successor boots with the transferred database,
 * finds the record still `running`, and its boot sweep follows the operation it
 * adopted to its end.
 *
 *  - TARGET: the destination machine. Who may ask is what `machines.moveServer`
 *    requires: an administrator who may `manage` that machine.
 *  - INPUT: the route's input as it is, confirmation included; nothing secret.
 *  - WHO: `authorizedBy` is the record's actor, which the engine reauthorizes
 *    from durable identity at every phase, never from a request.
 */

import { randomUUID } from 'node:crypto'
import { serverMoveEffectInput } from '@podium/commands'
import { asMachineId, type MachineId, type UserId, type UserRole } from '@podium/model'
import type { z } from 'zod'
import { checkMachineVerb } from '../../machine-access'
import { defineEffectKind } from '../effects/kinds'
import type { EffectExecutorRegistry } from '../effects/registry'
import type { EffectRun } from '../effects/run-parts'
import { decodeOperationActor } from '../operations/actor'
import { OPERATION_EFFECT_DEADLINE_MS, operationEffectExecutor } from '../operations/effects'
import type { OperationEngine } from '../operations/engine'
import { NOT_AVAILABLE_REFUSAL, SERVER_MOVE_EFFECT_KIND } from '../operations/instance-effect-kinds'
import { serverMoveAuthorization } from '../server-transfer/authorization'
import {
  SERVER_MOVE_OPERATION_KIND,
  type ServerMoveContext,
  serverMoveFaultHook,
} from '../server-transfer/operation'
import {
  normalizedHostedOrigin,
  normalizedPublicUrl,
  resolvedTransferPort,
} from '../server-transfer/service'
import { HOSTED_TRANSFER_CONFIRMATION, type ServerTransferInput } from '../server-transfer/types'
import { storedMachineOwnership } from '../sessions/session-gate-rows'
import { NO_TARGET } from '../sync-write/registry'

export { SERVER_MOVE_EFFECT_KIND } from '../operations/instance-effect-kinds'

export type ServerMoveEffectInput = z.infer<typeof serverMoveEffectInput>

/**
 * The `server.move` kind's request half (POD-8161), on the stored machines and grants: an
 * administrator who may `manage` the destination machine.
 */
export const serverMoveKind = defineEffectKind<ServerMoveEffectInput>({
  kind: SERVER_MOVE_EFFECT_KIND,
  input: serverMoveEffectInput,
  deadlineMs: OPERATION_EFFECT_DEADLINE_MS,
  target: async (target, principal, ctx) => {
    if (target.kind !== 'machine' || principal.kind === 'system') return undefined
    if (principal.capability.role !== 'admin') return undefined
    const failure = checkMachineVerb(
      principal,
      asMachineId(target.id),
      await storedMachineOwnership(ctx.store),
      'manage',
    )
    return failure ? undefined : NO_TARGET
  },
  // A move to a machine targets that machine. A move to Podium Cloud targets the server's own
  // machine: moving the server away from it is managing it (POD-9041).
  admit: async (input, target, _principal, ctx) => {
    if ('hosted' in input)
      return target.id === ctx.store.hostMachine?.id
        ? undefined
        : { kind: 'invalid', details: ['target'] }
    return input.targetMachineId === target.id
      ? undefined
      : { kind: 'invalid', details: ['target'] }
  },
})

export function registerServerMoveEffect(deps: {
  readonly executors: EffectExecutorRegistry
  readonly engine: OperationEngine
  /** The machine process's live part, read per call (registered before it is complete). */
  live: EffectRun['live']
  roleOf(userId: UserId): Promise<UserRole | undefined>
}): void {
  // The server move is the installation's (POD-8148): absent on a server without its own
  // machine, where the record fails with `not_available_on_this_server`.
  deps.executors.register(
    operationEffectExecutor<ServerMoveEffectInput, ServerMoveContext>(deps.engine, {
      kind: SERVER_MOVE_EFFECT_KIND,
      operationKind: SERVER_MOVE_OPERATION_KIND,
      prepare: async (record, input) => {
        const modules = deps.live()
        const serverTransfer = modules.serverTransfer
        if (serverTransfer === undefined) return { refused: NOT_AVAILABLE_REFUSAL }
        if (!modules.machines.hostMachine)
          return {
            refused: {
              code: 'not-available',
              message: 'Server move is unavailable on this server: it has no host machine.',
            },
          }
        const authorizedBy = record.actor ?? `system:effect:${record.id}`
        const crash = serverMoveFaultHook()
        const retryOf = (await deps.engine.history(SERVER_MOVE_OPERATION_KIND, 1)).find(
          (row) => row.state === 'failed' || row.state === 'canceled',
        )?.id
        const sourceMachineId = serverTransfer.sourceMachineId()
        const target = serverMoveTargetOf(input, authorizedBy)
        return {
          context: {
            service: serverTransfer,
            engine: deps.engine,
            input: target.input,
            authorization: serverMoveAuthorization({
              workspaceId: modules.workspaceId,
              authorizedBy,
              // A hosted move is the host machine's to manage.
              targetMachineId: target.machineId ?? sourceMachineId,
              machines: modules.machines,
              roleOf: deps.roleOf,
            }),
            authorizedBy,
            transferId: randomUUID(),
            sourceMachineId,
            publicUrl: target.publicUrl,
            bindHost: target.bindHost,
            port: target.port,
            ...(retryOf ? { retryOf } : {}),
            ...(crash ? { crash } : {}),
          },
          createdBy: authorizedBy,
        }
      },
    }),
  )
}

/**
 * The driver's input for a stored `server.move` input (POD-9041): a machine target as before, or
 * the hosted origin with the held grant's SHA-256 and the member who asked.
 */
export function serverMoveTargetOf(
  input: ServerMoveEffectInput,
  authorizedBy: string,
): {
  input: ServerTransferInput
  machineId?: MachineId
  publicUrl: string
  bindHost: '127.0.0.1' | '0.0.0.0'
  port: number
} {
  if ('hosted' in input) {
    const origin = normalizedHostedOrigin({
      origin: input.hosted.origin,
      confirmation: input.confirmation,
    })
    const url = new URL(origin)
    return {
      input: {
        target: {
          kind: 'hosted',
          origin,
          grantSha256: input.hosted.grantSha256,
          moverMemberId: memberOfActor(authorizedBy),
        },
        confirmation: HOSTED_TRANSFER_CONFIRMATION,
      },
      publicUrl: origin,
      bindHost: '127.0.0.1',
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    }
  }
  const publicUrl = normalizedPublicUrl(input)
  const port = resolvedTransferPort(input, publicUrl)
  const machineId = asMachineId(input.targetMachineId)
  return {
    input: {
      target: { kind: 'machine', machineId },
      publicUrl,
      bindHost: input.bindHost,
      port,
      confirmation: input.confirmation,
    },
    machineId,
    publicUrl,
    bindHost: input.bindHost,
    port,
  }
}

/** The member id in an operation actor (`user:<id>`), or the actor as it is. */
function memberOfActor(authorizedBy: string): string {
  const actor = decodeOperationActor(authorizedBy)
  return actor?.kind === 'user' ? actor.userId : authorizedBy
}
