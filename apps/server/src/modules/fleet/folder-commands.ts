/**
 * FOLDER PICKER WRITES AS MACHINE COMMANDS (POD-8061).
 *
 * Creation reads rows only: an offline machine is accepted. Commands in the same parent folder
 * share a partition, so creates and renames there keep their order without blocking the whole
 * machine. A waiting command expires after 60 s through the background worker; after hand-over
 * the daemon does one filesystem operation (and git initialization for a repository).
 *
 * The member asking is onBehalfOf (the request mechanism), checked for machine use again at
 * hand-over. The record publishes the same parent/name/currentName as before. No personal text
 * or command files are held here. End handlers are imported by every role's ledger composition:
 * repository registration, checkout roots and the settings nudge are rows in the ending transaction.
 */
import { createHash } from 'node:crypto'
import { asMachineId, type EffectTarget, type MachineId, machinePathKey } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import {
  folderCreateStatus,
  folderRenameStatus,
  repoCreateStatus,
} from '@podium/protocol/command-status'
import {
  FolderCommandResult,
  FolderCreateCommandBody,
  FolderRenameCommandBody,
  RepoCreateCommandBody,
} from '@podium/protocol/daemon'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import {
  type CommandRequestContext,
  defineCommandKind,
  effectIdOfCommand,
  type RequestedCommand,
} from '../machine-commands'
import type { RecordEndAmend } from '../machine-commands/command-status'
import type { CommandEndedContext, MachineCommandView } from '../machine-commands/kinds'
import { repoHostRefusal } from '../machines/repo-host'
import { registerClonedRepo } from '../repos/register-cloned'
import { NO_TARGET } from '../sync-write/registry'
import {
  FolderCreateInput,
  FolderRenameInput,
  RepoCreateInput,
  strandedRefusal,
} from './folder-effects'

export const FOLDER_START_BY_MS = 60_000

export function folderCommandPartition(machineId: MachineId, parentPath: string): string {
  const path = machinePathKey(parentPath.trim())
  const key = `path:${machineId}:${path}`
  return key.length <= 512
    ? key
    : `path:${machineId}:#${createHash('sha256').update(path).digest('hex')}`
}

const allowed = async (
  target: EffectTarget,
  principal: Parameters<typeof checkMachineUse>[0],
  ctx: CommandRequestContext,
) => {
  if (target.kind !== 'machine' || principal.kind === 'system') return undefined
  const machineId = asMachineId(target.id)
  const row = await ctx.store.machines.getMachine(machineId)
  const ownership = await ownershipSnapshotFromMachines({
    ownershipRows: () =>
      row
        ? [
            {
              id: row.id,
              name: row.name,
              revokedAt: row.revokedAt,
              daemonAssigned: row.serviceAssignment.agentExecution,
            },
          ]
        : [],
    grantsForMachine: (id) => ctx.store.grants.loadForResource('machine', id),
  })
  return checkMachineUse(principal, asMachineId(target.id), ownership) === undefined
    ? NO_TARGET
    : undefined
}

const about = (_body: unknown, machineId: MachineId): EffectTarget => ({
  kind: 'machine',
  id: machineId,
})
const conflict = (message: string): SyncSubmitRefusal => ({ kind: 'conflict', message })

async function build<Input extends FolderCreateInput>(
  input: Input,
  target: EffectTarget,
  ctx: CommandRequestContext,
  principal: CommandPrincipal,
): Promise<RequestedCommand<Input & { machineId: string }> | SyncSubmitRefusal> {
  if (onBehalfOfUser(principal) === null)
    return conflict('no-accountable-member: An accountable member is required.')
  if (target.kind !== 'machine') return { kind: 'invalid', details: ['target'] }
  const machineId = asMachineId(target.id)
  const machine = await ctx.store.machines.getMachine(machineId)
  if (machine === undefined) return { kind: 'target-not-found' }
  const refusal = repoHostRefusal(machine)
  if (refusal !== undefined) return conflict(refusal)
  if ('currentName' in input) {
    const stranded = strandedRefusal(
      await ctx.store.repos.listRepoPaths(machineId),
      input.parentPath,
      String(input.currentName),
    )
    if (stranded !== undefined) return conflict(`registered: ${stranded}`)
  }
  return {
    machineId,
    partition: folderCommandPartition(machineId, input.parentPath),
    startBy: Date.now() + FOLDER_START_BY_MS,
    body: { ...input, machineId },
  }
}

defineCommandKind({
  kind: 'folder.create',
  schema: FolderCreateCommandBody,
  recheck: 'use',
  status: {
    view: folderCreateStatus,
    about,
    request: {
      input: FolderCreateInput,
      allowed,
      build: (input: FolderCreateInput, target, _principal, ctx) =>
        build(input, target, ctx, _principal),
    },
  },
})
defineCommandKind({
  kind: 'folder.rename',
  schema: FolderRenameCommandBody,
  recheck: 'use',
  status: {
    view: folderRenameStatus,
    about,
    request: {
      input: FolderRenameInput,
      allowed,
      build: (input: FolderRenameInput, target, _principal, ctx) =>
        build(input, target, ctx, _principal),
    },
  },
})
defineCommandKind({
  kind: 'repo.create',
  schema: RepoCreateCommandBody,
  recheck: 'use',
  status: {
    view: repoCreateStatus,
    ended: registerCreatedRepository,
    about,
    request: {
      input: RepoCreateInput,
      allowed,
      build: (input: RepoCreateInput, target, _principal, ctx) =>
        build(input, target, ctx, _principal),
    },
  },
})

export async function registerCreatedRepository(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<RecordEndAmend | undefined> {
  if (command.state !== 'succeeded') return
  const effectId = effectIdOfCommand(command.id)
  // The flow's record may have been removed; there is nothing left to serve.
  if (effectId === undefined || (await ctx.store.effects.get(effectId)) === undefined) return
  const body = RepoCreateCommandBody.safeParse(command.body)
  const result = FolderCommandResult.safeParse(command.result)
  let end = command
  if (!body.success || !result.success || !result.data.path) {
    end = {
      ...command,
      state: 'failed',
      reason: 'dir-op',
      result: { error: 'The machine did not confirm the repository path.' },
    }
  } else {
    const registered = await registerClonedRepo(ctx, {
      machineId: command.machineId,
      path: result.data.path,
      causationId: command.id,
    })
    end =
      registered.outcome === 'refused'
        ? {
            ...command,
            state: 'failed',
            reason: registered.reason,
            result: { path: result.data.path, error: registered.detail },
          }
        : { ...command, result: { path: registered.path, registered: true } }
  }
  return end
}
