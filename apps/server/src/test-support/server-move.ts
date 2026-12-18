/**
 * A SERVER MOVE TO A MACHINE, BOTH ENDS IN THIS PROCESS (POD-9043): the source's fenced export
 * of the self-hosted workspace with its installation section, and the target's import of that
 * package into a candidate state folder (`importServerMove`). What the target daemon adds (the
 * stream, the stage, moving the candidate into place) is tested in the daemon's own tests.
 */
import { join } from 'node:path'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { asMachineId, firstAdminMemberId, type MachineId } from '@podium/model'
import {
  importServerMove,
  type ServerMoveImportResult,
} from '../modules/server-transfer/target-import'
import { DirectoryPackage } from '../modules/workspace-package/directory'
import { exportWorkspace } from '../modules/workspace-package/exporter'
import type { PackageManifest } from '../modules/workspace-package/format'
import type { SessionStore } from '../store'

export const MOVE_TARGET_MACHINE = asMachineId('machine-move-target')

/** The machine the store was opened as: a move's source is always opened as one. */
function hostMachineOf(store: SessionStore): MachineId {
  const host = store.hostMachine
  if (!host) throw new Error('the source store was opened without a host machine')
  return host.id
}

/** Enrol `id` in the source workspace unless it is there already. */
export async function enrolMachine(store: SessionStore, id: MachineId): Promise<void> {
  if (await store.machines.getMachine(id)) return
  await store.machines.upsertMachine({
    id,
    name: id,
    hostname: id,
    tokenHash: `token-${id}`,
    ownerUserId: firstAdminMemberId(),
    assignment: { server: id === hostMachineOf(store), agentExecution: true },
  })
}

export interface MovedCandidate {
  /** The target's candidate state folder: its `podium.db` and file roots. */
  readonly candidateDir: string
  readonly packageDir: string
  readonly manifest: PackageManifest
  readonly result: ServerMoveImportResult
}

/**
 * Export `source` (fenced for the export, as the move fences it) and import it as the target
 * machine would. The target wraps the handed keys with its own key file, `targetKeyFile`.
 */
export async function moveToCandidate(input: {
  source: SessionStore
  /** The source's state folder: its self-hosted files sit there (`file-storage.ts`). */
  sourceStateDir: string
  /** Where the package and the candidate go; not inside the source's state folder. */
  directory: string
  targetKeyFile: string
  targetMachineId?: MachineId
}): Promise<MovedCandidate> {
  const { source } = input
  const targetMachineId = input.targetMachineId ?? MOVE_TARGET_MACHINE
  const sourceMachineId = hostMachineOf(source)
  await enrolMachine(source, sourceMachineId)
  await enrolMachine(source, targetMachineId)
  const packageDir = join(input.directory, 'package')
  // What the job `secrets.seal` does on a running server: an upgraded database's install secrets
  // are sealed before a move exports them (the exporter refuses one in plain text).
  await source.database.sealInstallSecrets()
  await source.beginTransferFence()
  let manifest: PackageManifest
  try {
    ;({ manifest } = await exportWorkspace({
      database: source.database,
      workspaceId: source.workspaceId,
      files: new LocalBlobStorage({ stateDir: input.sourceStateDir }).forWorkspace(
        source.workspaceId,
      ),
      vault: { exportDataKey: () => source.vault.exportDataKey() },
      installation: {
        exportInstallDataKey: () => source.database.installSecrets.installVault.exportDataKey(),
      },
      writer: new DirectoryPackage(packageDir),
    }))
  } finally {
    await source.endTransferFence()
  }
  const vaultDataKey = source.vault.exportDataKey()
  const installVaultDataKey = source.database.installSecrets.installVault.exportDataKey()
  const candidateDir = join(input.directory, 'candidate')
  try {
    const result = await importServerMove({
      candidateDir,
      packageDir,
      sourceMachineId,
      targetMachineId,
      transferId: '00000000-0000-4000-8000-00000000a043',
      vaultKeyFile: input.targetKeyFile,
      vaultDataKey,
      installVaultDataKey,
    })
    return { candidateDir, packageDir, manifest, result }
  } finally {
    vaultDataKey?.fill(0)
    installVaultDataKey?.fill(0)
  }
}
