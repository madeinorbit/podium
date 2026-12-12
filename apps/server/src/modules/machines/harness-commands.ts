/**
 * INSTALLING, CHECKING AND REMOVING AN AGENT PROGRAM ON A MACHINE ARE MACHINE COMMANDS
 * (POD-8074; ADR 15 D2, D4, D5).
 *
 * A person asks with `effects.create` of the kind `harness.<action>` on the machine
 * (`target: { kind: 'machine', id }`, input `{ harness, confirmedConversations? }`). The record
 * and its command are stored in that unit of work; the command waits for the machine, however
 * long it is offline, and the daemon does the whole action itself and reports one result
 * (`apps/daemon/src/installs/commands.ts`). No route and no server process waits for it: a
 * client app reads the record from its feed, the command line app with `effects.wait`.
 *
 * - KINDS: one per action, so each has its own restart rule on the daemon.
 * - PARTITION `harness:<machine>:<harness>`: the actions on one agent program run one at a time,
 *   in the order asked; actions on two programs run side by side. Nothing else must be
 *   excluded: the install lock of the machine's ledger orders installs of different programs.
 * - NO LATEST START: the command waits for an offline machine; the record says "Waiting for
 *   <machine>" (the machine's saved online value, `commandStatusText`).
 * - WHO: `manage` on the machine, as before. `on_behalf_of` is that member (for an agent, the
 *   member it acts for; with none the ask is refused), and the hand-over checks `manage` again
 *   (`recheck: 'manage'`): a member who lost it, even one who kept `use`, ends the command
 *   `access-ended`.
 * - WHO SEES IT: the record is on the feed of the member who asked (a creator's record on a
 *   machine); its wait, cancel and dismiss take the same `manage` check.
 * - END HANDLERS WRITE NOTHING beyond the record's settlement, which the mechanism writes in the
 *   ending transaction (`command-status.ts`). What an action changed on the machine reaches the
 *   server by the machine's inventory report, and the install's phases (`download`, `verify`,
 *   `setup`) by its overlay: progress has that one channel.
 *
 * THIS MODULE IS LOADED BY THE LEDGER COMPOSITION (`ledger-composition.ts`), which every role
 * builds (api, machine, background worker): the kinds are defined wherever a command of theirs
 * can be created or ended. It reads rows only; it never reads a session object or a link.
 */
import { asMachineId, type EffectTarget, type MachineId } from '@podium/model'
import {
  HARNESS_COMMAND_KINDS,
  HARNESS_CONFIRMED_CONVERSATIONS_MAX,
  HarnessCommandBody,
  type HarnessInstallAction,
  InstallHarness,
} from '@podium/protocol'
import {
  type AnyCommandStatus,
  harnessBackStatus,
  harnessCheckStatus,
  harnessInstallStatus,
  harnessPauseStatus,
  harnessRemoveChangesStatus,
  harnessRemoveHomeStatus,
  harnessRemoveStatus,
  harnessResumeStatus,
  harnessTakeSettingsStatus,
} from '@podium/protocol/command-status'
import { z } from 'zod'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineVerb, ownershipSnapshotFromMachines } from '../../machine-access'
import type { CommandRequestContext, RequestedCommand } from '../machine-commands/command-status'
import { defineCommandKind } from '../machine-commands/kinds'
import { NO_TARGET, refuseTarget, type SyncWriteTarget } from '../sync-write/registry'

/** The partition of a machine's commands about one agent program. */
export const harnessPartition = (machineId: MachineId, harness: string): string =>
  `harness:${machineId}:${harness}`

/** What a client app sends: the agent program, and the conversations a home removal deletes. */
export const HarnessCommandInput = z
  .object({
    harness: InstallHarness,
    confirmedConversations: z
      .array(z.string().min(1).max(512))
      .max(HARNESS_CONFIRMED_CONVERSATIONS_MAX)
      .optional(),
  })
  .strict()
export type HarnessCommandInput = z.infer<typeof HarnessCommandInput>

const STATUS_OF: Readonly<Record<HarnessInstallAction, AnyCommandStatus>> = {
  install: harnessInstallStatus,
  check: harnessCheckStatus,
  back: harnessBackStatus,
  pause: harnessPauseStatus,
  resume: harnessResumeStatus,
  'take-settings': harnessTakeSettingsStatus,
  'remove-changes': harnessRemoveChangesStatus,
  remove: harnessRemoveStatus,
  'remove-home': harnessRemoveHomeStatus,
}

/**
 * Who may ask for a harness action on the machine `target` names, and act on its record:
 * `manage` on the machine, decided from the machine rows and grants now. A missing machine and
 * one the caller cannot see answer alike. An ask with no accountable member is refused: the
 * hand-over could not check anyone again.
 */
export async function harnessCommandTarget(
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
      message: 'You cannot manage agent programs on this machine.',
    })
  }
  return NO_TARGET
}

/** The command a person's ask builds: the body is the input, the machine the target's. */
function buildCommand(
  action: HarnessInstallAction,
  input: HarnessCommandInput,
  target: EffectTarget,
): RequestedCommand<HarnessCommandBody> | { kind: 'invalid'; message: string } {
  if (action === 'remove-home' && input.confirmedConversations === undefined) {
    return {
      kind: 'invalid',
      message: 'Look at the conversations in the home and confirm them before deleting it.',
    }
  }
  const machineId = asMachineId(target.id)
  return {
    machineId,
    partition: harnessPartition(machineId, input.harness),
    body: {
      harness: input.harness,
      // Only a home removal deletes conversations; no other action carries the list.
      ...(action === 'remove-home' && input.confirmedConversations !== undefined
        ? { confirmedConversations: input.confirmedConversations }
        : {}),
    },
  }
}

for (const action of Object.keys(HARNESS_COMMAND_KINDS) as HarnessInstallAction[]) {
  defineCommandKind<HarnessCommandBody>({
    kind: HARNESS_COMMAND_KINDS[action],
    schema: HarnessCommandBody,
    recheck: 'manage',
    status: {
      view: STATUS_OF[action],
      // The record is about the machine: whoever may manage it acts on the record.
      about: (_body, machineId): EffectTarget => ({ kind: 'machine', id: machineId }),
      request: {
        input: HarnessCommandInput,
        allowed: harnessCommandTarget,
        build: async (input: HarnessCommandInput, target) => buildCommand(action, input, target),
      },
    },
  })
}
