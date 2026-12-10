/**
 * `machines.uninstall`, THE MACHINE MENU'S "UNINSTALL PODIUM", OVER THE `machine.uninstall`
 * COMMAND (POD-8116).
 *
 * The route keeps its input (`{ id, force? }`) and its answer (`{ machines, outcomes,
 * removesState }`). It creates the `machine.uninstall` record through `sync.submit` as its caller
 * (the kind's request refuses `not-found` and `hosts-server` from rows), then waits for the
 * RECORD in the database: a re-read on each change notice of any process, with no effect runner,
 * no link and no promise of the machine process. An uninstall still waiting for its machine, or
 * sent and not confirmed, when the wait runs out answers what the record says ("Waiting for
 * <machine> (offline)"); the command goes on, and its record shows how it ends. The machine
 * leaves the workspace by the background worker's job once the command succeeded, so the
 * answer's machine list may still hold it for a moment.
 */
import type { MachineId } from '@podium/model'
import type { UninstallEditOutcome } from '@podium/protocol'
import { commandStatusText, machineUninstallStatus } from '@podium/protocol/command-status'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { Context } from '../../trpc'
import { familyState } from '../derived-family'
import { awaitEffectSettled } from '../effects/await'
import { localRefreshOf } from '../local-refresh'
import { refusalAsTrpcError, submitFromRoute } from '../sync-write/route-adapter'
import { newMachineEffectId } from './discovery-effects'
import { MACHINE_UNINSTALL_KIND } from './uninstall-command'

/** How long the route waits for the record: the daemon undoes every recorded edit first. */
export const MACHINE_UNINSTALL_WAIT_MS = 90_000

/** What the route answers once the machine has: each edit's outcome. */
export interface MachineUninstallAnswer {
  outcomes: UninstallEditOutcome[]
  /** False when Podium's files stay on the machine because an edit was not undone. */
  removesState: boolean
}

/** What the record says now, as the person reads it: its line, then its detail. */
export async function uninstallRecordText(store: SessionStore, row: EffectRow): Promise<string> {
  const machine =
    row.machineId === undefined ? undefined : await store.machines.getMachine(row.machineId)
  const text = commandStatusText(machineUninstallStatus, {
    kind: row.kind,
    status: row.status,
    ...(row.stage === undefined ? {} : { stage: row.stage }),
    ...(row.error === undefined ? {} : { error: row.error }),
    ...(row.result === undefined ? {} : { result: row.result }),
    cancelRequested: row.cancelRequested,
    machineOnline: machine?.availability?.daemon,
    ...(machine?.name === undefined ? {} : { machineName: machine.name }),
  })
  return [text.line, ...(text.detail ?? [])].join('\n')
}

/** The answer once the record succeeded; else the route's error with the record's words. */
export async function uninstallAnswer(
  store: SessionStore,
  id: string,
  row: EffectRow | undefined,
): Promise<MachineUninstallAnswer> {
  if (row === undefined) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `machines.uninstall: the uninstall ${id} was not recorded`,
    })
  }
  if (row.status === 'succeeded') {
    const result = (row.result ?? {}) as Partial<MachineUninstallAnswer>
    return { outcomes: result.outcomes ?? [], removesState: result.removesState ?? false }
  }
  const message = await uninstallRecordText(store, row)
  switch (row.status) {
    case 'pending':
    case 'running':
      // Still waiting for its machine, or sent and not confirmed: it goes on.
      throw new TRPCError({ code: 'TIMEOUT', message })
    case 'cancelled':
      throw new TRPCError({ code: 'CONFLICT', message })
    default:
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message })
  }
}

/** `machines.uninstall` through a `machine.uninstall` record, answering as the route always did. */
export async function uninstallThroughCommand(
  ctx: Context,
  input: { readonly id: MachineId; readonly force?: boolean },
): Promise<MachineUninstallAnswer> {
  const id = newMachineEffectId()
  const { reply, cause } = await submitFromRoute(ctx, {
    command: 'effects.create',
    input: {
      id,
      kind: MACHINE_UNINSTALL_KIND,
      target: { kind: 'machine', id: input.id },
      input: input.force ? { force: true } : {},
    },
  })
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('machines.uninstall', reply.refusal)
  }
  const store = familyState(ctx).store
  const row = await awaitEffectSettled(
    { repo: store.effects, localRefresh: localRefreshOf(store) },
    id,
    MACHINE_UNINSTALL_WAIT_MS,
  )
  return await uninstallAnswer(store, id, row)
}
