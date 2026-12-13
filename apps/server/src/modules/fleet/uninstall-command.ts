/**
 * UNINSTALLING PODIUM FROM A MACHINE IS THE MACHINE COMMAND `machine.uninstall` (POD-8116;
 * managed installs §12 item 14).
 *
 * A person asks with `effects.create` of the kind `machine.uninstall` on the machine (`target:
 * { kind: 'machine', id }`, input `{ force? }`); the `machines.uninstall` route is an adapter over
 * it (`handlers.ts`). The record and its command are stored in that unit of work. The daemon does
 * the whole uninstall itself and reports one result (`apps/daemon/src/machine-commands/
 * uninstall.ts`): it undoes Podium's edits, schedules its own removal a few seconds later, and
 * answers `succeeded` `{ scheduled: true, outcomes, removesState }`.
 *
 * - BODY: `{ force? }`, today's input without the machine. Published whole: it holds no person's
 *   text and no secret.
 * - PARTITION `machine:<machine id>`: one uninstall of a machine at a time; nothing else of the
 *   machine needs to wait for it.
 * - NO LATEST START: it waits for an offline machine ("Waiting for <machine> (offline)") and may
 *   be cancelled while it waits (`before-start`). Once the machine has it, no server timer
 *   decides: when the result never arrives (the machine was gone before its outbox sent it), the
 *   record stays running and says "Sent to <machine>. It has not confirmed. If the machine is
 *   gone, remove it from the list"; removing the machine ends it `machine-deleted`.
 * - WHO: `manage` on the machine; `on_behalf_of` is that member (an ask with no accountable member
 *   is refused), and the hand-over checks `manage` again (`recheck: 'manage'`): a member who lost
 *   it, even one who kept `use`, ends the command `access-ended`.
 * - REFUSED AT CREATION, from rows: a machine that is gone or revoked (`not-found`), and the
 *   machine that runs this server (`hosts-server`, today's name and sentence). What only the
 *   daemon knows it answers itself: `desktop-supervised`, `server-mode`.
 * - THE END ({@link scheduleRevokeOnSuccess}), database only, in whichever process ended the
 *   command: a succeeded uninstall schedules ONE job `machine.revoke-after-uninstall` (key: the
 *   machine id) in the ending transaction; the background worker revokes the machine in its own
 *   transaction (`revoke-after-uninstall-job.ts`). Not here: revoking ends the machine's commands,
 *   and this transaction is the end of one of them. Any other end leaves the machine; the record
 *   carries the reason.
 *
 * THIS MODULE IS LOADED BY THE LEDGER COMPOSITION (`ledger-composition.ts`), which every role
 * builds (api, machine, background worker). It reads rows only; it never reads a session object or
 * a link.
 */
import { asMachineId, type EffectTarget, type MachineId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { MachineUninstallCommandBody } from '@podium/protocol'
import {
  machineUninstallStatus,
  UNINSTALL_HOSTS_SERVER_TEXT,
} from '@podium/protocol/command-status'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineVerb, ownershipSnapshotFromMachines } from '../../machine-access'
import type {
  CommandBuildContext,
  CommandRequestContext,
  RequestedCommand,
} from '../machine-commands/command-status'
import {
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands/kinds'
import { NO_TARGET, refuseTarget, type SyncWriteTarget } from '../sync-write/registry'
import { scheduleRevokeAfterUninstall } from './revoke-after-uninstall-refs'

export const MACHINE_UNINSTALL_KIND = 'machine.uninstall' as const

/** The partition of a machine's uninstall. */
export const uninstallPartition = (machineId: MachineId): string => `machine:${machineId}`

/** What a client app sends: today's input without the machine. */
export const MachineUninstallInput = MachineUninstallCommandBody
export type MachineUninstallInput = MachineUninstallCommandBody

/**
 * Who may ask for an uninstall of the machine `target` names, and act on its record: `manage` on
 * the machine, decided from the machine rows and grants now. A missing machine and one the caller
 * cannot see answer alike. An ask with no accountable member is refused.
 */
export async function uninstallCommandTarget(
  target: EffectTarget,
  principal: CommandPrincipal,
  context: Pick<CommandRequestContext, 'services'>,
): Promise<SyncWriteTarget> {
  if (target.kind !== 'machine' || principal.kind === 'system') return undefined
  if (onBehalfOfUser(principal) === null) {
    return refuseTarget({
      kind: 'unauthorized',
      message: 'no-accountable-member: no member is accountable for this ask.',
    })
  }
  const ownership = await ownershipSnapshotFromMachines(context.services.machines)
  const failure = checkMachineVerb(principal, asMachineId(target.id), ownership, 'manage')
  if (failure === 'absent') return undefined
  if (failure !== undefined) {
    return refuseTarget({
      kind: 'unauthorized',
      message: 'You cannot uninstall Podium from this machine.',
    })
  }
  return NO_TARGET
}

/** The command for the machine `target` names, or today's refusal, read from rows now. */
export async function buildUninstallCommand(
  input: MachineUninstallInput,
  target: EffectTarget,
  context: Pick<CommandBuildContext, 'store'>,
): Promise<RequestedCommand<MachineUninstallCommandBody> | SyncSubmitRefusal> {
  if (target.kind !== 'machine') return { kind: 'invalid', details: ['target'] }
  const machineId = asMachineId(target.id)
  const machine = await context.store.machines.getMachine(machineId)
  if (machine === undefined || machine.revokedAt) {
    return { kind: 'target-not-found', message: 'not-found: machine not found' }
  }
  if (machineId === context.store.hostMachine?.id) {
    return { kind: 'conflict', message: `hosts-server: ${UNINSTALL_HOSTS_SERVER_TEXT}` }
  }
  return {
    machineId,
    partition: uninstallPartition(machineId),
    body: input.force ? { force: true } : {},
  }
}

/**
 * THE END OF AN UNINSTALL: a succeeded one schedules the machine's revoke, in the ending
 * transaction. Database only; the schedule is one row per machine (a second end joins it), so it
 * answers every case as a value and never throws for one it can expect.
 */
export async function scheduleRevokeOnSuccess(
  command: MachineCommandView,
  ctx: Pick<CommandRequestContext, 'store'>,
): Promise<void> {
  if (command.state !== 'succeeded') return
  await scheduleRevokeAfterUninstall(ctx.store, {
    machineId: command.machineId,
    commandId: command.id,
  })
}

defineCommandKind<MachineUninstallCommandBody>({
  kind: MACHINE_UNINSTALL_KIND,
  schema: MachineUninstallCommandBody,
  recheck: 'manage',
  status: {
    view: machineUninstallStatus,
    // The record is about the machine: whoever may manage it acts on the record.
    about: (_body, machineId): EffectTarget => ({ kind: 'machine', id: machineId }),
    request: {
      input: MachineUninstallInput,
      allowed: uninstallCommandTarget,
      build: async (input: MachineUninstallInput, target, _principal, context) =>
        await buildUninstallCommand(input, target, context),
    },
  },
})

onCommandEnded(MACHINE_UNINSTALL_KIND, scheduleRevokeOnSuccess)
