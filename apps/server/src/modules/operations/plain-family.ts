/**
 * The operation engine's writes on the plain path (ADR 12 D8, POD-6593).
 *
 * An operation row is the engine's own journal, not a synced kind: nothing a
 * cancel or an answered ask changes reaches a device's replica. So each is a
 * plain command: the front door, then the engine, as the caller. Declared here
 * because they had no declaration before; their routes keep their schemas and
 * their answers (`trpc.ts`).
 *
 * THE ADMIN GATE stays the handler's, in the engine's own words: cancellation
 * and recovery need an admin account, and a target machine named in the operation's
 * details must be one the caller can manage.
 *
 * THE ENGINE'S WORK IS THE SERVER'S OWN. A cancel, an answered ask or a recovery
 * action can drive the operation in-band (its steps, its cleanup, the effect
 * record it executes), exactly as the engine's own timers do. The command
 * answers or starts that work; it does not write through it. So the engine call
 * runs outside the plain scope (`asSystemWrite`), and the writes it makes are
 * the engine's, under the origins it already has.
 */

import { type CommandDef, defineCommands } from '@podium/commands'
import { asMachineId } from '@podium/model'
import { isTerminalOperationState } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { checkMachineVerb, ownershipSnapshotFromMachines } from '../../machine-access'
import { asSystemWrite } from '../../plain-command-scope'
import type { PlainContext } from '../../write-contexts'
import { familyState } from '../derived-family'
import type { FleetAuthzMachines } from '../fleet/authz'
import {
  type PlainCallSource,
  type PlainDefRegistration,
  trpcRequest,
} from '../plain-command/registry'
import type { ActionDispatchResult, CancelResult } from './engine'
import { SELF_HOSTED_ONLY_MESSAGE } from './instance-effect-kinds'
import type { OperationRow } from './store'

const operationRef = z.object({ id: z.string().max(4096) })
const operationAction = z.object({ id: z.string().max(4096), actionId: z.string().max(4096) })

export const operationCommands = defineCommands('operations', {
  cancel: {
    input: operationRef,
    action: 'write',
    exposure: ['trpc'],
    cli: { summary: 'Cancel the live operation, when its step in flight says it is safe to.' },
  },
  settleAsk: {
    input: operationAction,
    action: 'write',
    exposure: ['trpc'],
    cli: { summary: "Answer an operation's ask and settle it." },
  },
  action: {
    input: operationAction,
    action: 'write',
    exposure: ['trpc'],
    cli: { summary: 'Run a recovery action on an operation.' },
  },
} satisfies Record<'cancel' | 'settleAsk' | 'action', CommandDef>)

/**
 * THE ROWS FIRST, IN ANY PROCESS (POD-8127). Who may act and whether the operation is still
 * live are read from the rows (the data composition's store, the api services' machines), so
 * an api-only process answers a missing or ended operation itself. Only a live operation
 * reaches the engine that drives it: `update` and `server-move` run only on the single-process
 * self-hosted server (POD-8160), where the process that answers the request holds that engine.
 */
async function operationRow(source: PlainCallSource, ctx: PlainContext, operationId: string) {
  return await familyState(trpcRequest(ctx, source)).store.operations.get(operationId)
}

/**
 * The engine of a live operation: the self-hosted server's update rollout's (POD-8190,
 * `updates/update-rollout.ts`); refused with the self-hosted-only answer where there is none.
 */
function operationEngine(source: PlainCallSource, ctx: PlainContext) {
  const rollout = trpcRequest(ctx, source).updateRollout
  if (rollout === undefined) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SELF_HOSTED_ONLY_MESSAGE })
  }
  return rollout.operations.engine
}

/** Cancellation and recovery need an admin; a named target must be one the caller manages. */
export async function assertActionAuthorized(
  machines: FleetAuthzMachines,
  principal: CommandPrincipal,
  row: OperationRow | undefined,
): Promise<void> {
  if (principal.kind !== 'system' && principal.capability.role !== 'admin') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'operation recovery requires an admin account',
    })
  }

  const operation = row?.operation
  const details: Record<string, unknown> =
    operation?.details && typeof operation.details === 'object'
      ? (operation.details as Record<string, unknown>)
      : {}
  const targetMachineId = details.targetMachineId
  if (typeof targetMachineId !== 'string') return

  const failure = checkMachineVerb(
    principal,
    asMachineId(targetMachineId),
    await ownershipSnapshotFromMachines(machines),
    'manage',
  )
  if (!failure) return
  throw new TRPCError({
    code: failure === 'absent' ? 'NOT_FOUND' : 'FORBIDDEN',
    message:
      failure === 'absent'
        ? `unknown machine '${targetMachineId}'`
        : `you cannot manage machine '${targetMachineId}'`,
  })
}

type OperationActionInput = z.infer<typeof operationAction>

const dispatchAs =
  (settleAsk: boolean): PlainDefRegistration['handle'] =>
  async (ctx, input, source): Promise<ActionDispatchResult> => {
    const { id, actionId } = input as OperationActionInput
    const row = await operationRow(source, ctx, id)
    await assertActionAuthorized(source.services.machines, ctx.principal, row)
    if (!row?.operation) return { handled: false, refused: 'not-found' }
    if (isTerminalOperationState(row.state)) return { handled: false, refused: 'already-finished' }
    const engine = operationEngine(source, ctx)
    return await asSystemWrite(
      async () => await engine.dispatchAction(id, actionId, ctx.principal, { settleAsk }),
    )
  }

export const OPERATION_PLAIN_REGISTRATIONS: readonly PlainDefRegistration[] = [
  {
    name: 'operations.cancel',
    def: operationCommands.defs.cancel,
    handle: async (ctx, input, source): Promise<CancelResult> => {
      const { id } = input as z.infer<typeof operationRef>
      const row = await operationRow(source, ctx, id)
      await assertActionAuthorized(source.services.machines, ctx.principal, row)
      if (!row) return { canceled: false, refused: 'not-found' }
      if (isTerminalOperationState(row.state))
        return { canceled: false, refused: 'already-finished' }
      const engine = operationEngine(source, ctx)
      return await asSystemWrite(async () => await engine.cancel(id))
    },
  },
  {
    name: 'operations.settleAsk',
    def: operationCommands.defs.settleAsk,
    handle: dispatchAs(true),
  },
  {
    name: 'operations.action',
    def: operationCommands.defs.action,
    handle: dispatchAs(false),
  },
]
