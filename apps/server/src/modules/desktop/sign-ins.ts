/**
 * A PERSON'S BROWSER SIGN-INS ON A MACHINE (POD-7732): THE SUMMARY IS A MACHINE QUERY, THE CLEAR
 * A MACHINE COMMAND (POD-8075).
 *
 * Each person's Concertmaster desktops on a machine share one kept browser profile in their own
 * desktop home there. The Browser row of the machine's settings shows how many sites they are
 * signed in to, and offers "Clear sign-ins".
 *
 * - THE SUMMARY, `desktop.sign-in-summary`: asked by the client app through `machineQueries.ask`
 *   (any api process passes it to the process that holds the machine's link). The asker must
 *   `use` the machine; the person key is the server's (`forMachine`), made from the asker's own
 *   member id, never taken from the request, so nobody can name another person's home.
 * - THE CLEAR, `desktop.clear-sign-ins`: a person's own ask (`effects.create` of the kind on the
 *   machine, input `{}`), with the same gate. The record and its command are stored in that unit
 *   of work; the client app reads the summary after the clear from the record's result. The
 *   command must start within 60 s (a person waits in settings; clearing later, after they may
 *   have signed in again, would surprise them): a machine that is offline that long ends it
 *   `expired`, "<machine> is not connected". Once handed over, the daemon ends it itself after
 *   60 s, `timed-out`. Partition `desktop-home:<person>`: one clear of a person's home at a time.
 *
 * Nothing here is stored about the sign-ins: the count is the machine's fact, a number, never a
 * site's name. This module is loaded by the ledger composition, so every role defines the kind
 * and the query.
 */
import { asMachineId, type EffectTarget } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { desktopClearSignInsStatus } from '@podium/protocol/command-status'
import { DesktopClearSignInsCommandBody } from '@podium/protocol/daemon'
import { z } from 'zod'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineVerb, ownershipSnapshotFromMachines } from '../../machine-access'
import type { CommandRequestContext, RequestedCommand } from '../machine-commands/command-status'
import { defineCommandKind } from '../machine-commands/kinds'
import { defineQueryKind } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { NO_TARGET, type SyncWriteTarget } from '../sync-write/registry'
import { desktopPersonKey } from './service'

export const DESKTOP_CLEAR_SIGN_INS_KIND = 'desktop.clear-sign-ins' as const

/** How long a clear may wait for its machine before it ends `expired`. */
export const DESKTOP_CLEAR_START_BY_MS = 60_000

/** The partition of a person's desktop home's commands on a machine. */
export const desktopHomePartition = (person: string): string => `desktop-home:${person}`

defineQueryKind({
  kind: MACHINE_QUERY_KINDS.desktopSignInSummary,
  mayAsk: async ({ member, machineId, mayUseMachine }) => {
    if (!(await mayUseMachine(member, machineId))) {
      throw new MachineQueryRefused('forbidden', `unknown machine '${machineId}'`)
    }
  },
  serverFields: ['person'],
  // The asker's own home, always: a member asks this kind, so a member is named.
  forMachine: (_request, { member }) =>
    member === undefined ? {} : { person: desktopPersonKey(member) },
})

/** A person's "Clear sign-ins": the machine is the target, so there is nothing else. */
const ClearSignInsInput = z.object({}).strict()

/**
 * Who may clear sign-ins on the machine `target` names, and act on the record: a person (never
 * an agent) who may `use` the machine. Anyone else, an admin included, is answered as for an
 * unknown machine.
 */
export async function clearSignInsTarget(
  target: EffectTarget,
  principal: CommandPrincipal,
  context: Pick<CommandRequestContext, 'services'>,
): Promise<SyncWriteTarget> {
  if (target.kind !== 'machine' || principal.kind !== 'user') return undefined
  const ownership = await ownershipSnapshotFromMachines(context.services.machines)
  if (checkMachineVerb(principal, asMachineId(target.id), ownership, 'use') !== undefined) {
    return undefined
  }
  return NO_TARGET
}

/** The command a person's clear builds: their own home, on the target machine. */
export function buildClearSignIns(
  target: EffectTarget,
  principal: CommandPrincipal,
  now: number,
): RequestedCommand<DesktopClearSignInsCommandBody> | { kind: 'unauthorized' } {
  const member = onBehalfOfUser(principal)
  if (member === null || principal.kind !== 'user') return { kind: 'unauthorized' }
  const person = desktopPersonKey(member)
  return {
    machineId: asMachineId(target.id),
    partition: desktopHomePartition(person),
    body: { person },
    startBy: now + DESKTOP_CLEAR_START_BY_MS,
  }
}

defineCommandKind<DesktopClearSignInsCommandBody>({
  kind: DESKTOP_CLEAR_SIGN_INS_KIND,
  schema: DesktopClearSignInsCommandBody,
  status: {
    view: desktopClearSignInsStatus,
    about: (_body, machineId): EffectTarget => ({ kind: 'machine', id: machineId }),
    request: {
      input: ClearSignInsInput,
      allowed: clearSignInsTarget,
      build: async (_input, target, principal) => buildClearSignIns(target, principal, Date.now()),
    },
  },
})
