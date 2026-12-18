/**
 * THE MACHINE TARGET'S IMPORT (POD-9043; docs/design/workspace-package.md, "A server move to a
 * machine"). The target machine's daemon has received the workspace package of the move; it
 * calls this, in its own process, to make the CANDIDATE: a server's state folder beside its live
 * state (inside the move's stage), which promotion later moves into place file by file.
 *
 *   1. A FRESH DATABASE at this build's schema level: `StoreDatabase.open` on an empty file
 *      migrates it. Migrating seeds the self-hosted workspace (its feed, state, default agent
 *      profiles); `clearSeededWorkspace` removes those rows, so the package's workspace takes
 *      the free id.
 *   2. THE INSTALLATION SECTION (`workspace-package/installation.ts`) on the offline file: the
 *      people and their logins and sign-ins, the Connect identity one generation on, the
 *      installation's keys, the install vault's data key wrapped with this machine's key file.
 *   3. THE WORKSPACE (`importPackage`, told the section is applied), its files into the
 *      candidate's own file roots, its vault key wrapped with this machine's key file.
 *   4. THE SERVER ASSIGNMENT moves to this machine in the candidate database.
 *
 * Each step is safe to run again after a crash: a fresh database opens as it is, the section is
 * marked with the package's digest, the import resumes from its progress row (or is finished),
 * and the assignment is set, not toggled. The handed data keys live only in this call's memory.
 *
 * What it returns goes into the move's proof: the candidate's NEW feed identity (an import
 * always starts a new feed, so every client app reloads from the start on the new server) and
 * its schema.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { asMachineId, asWorkspaceId, SELF_HOSTED_WORKSPACE_ID } from '@podium/model'
import { readWrappedInstallDataKey } from '@podium/runtime/install-vault'
import { openDatabase } from '@podium/runtime/sqlite'
import { fileKeyProvider, vaultCheckValue } from '@podium/runtime/vault-key'
import { StoreDatabase } from '../../store'
import { promoteMachineAssignment } from '../../transfer-machine-assignment'
import { DirectoryPackage } from '../workspace-package/directory'
import { installationCheckContext, WorkspacePackageRefusal } from '../workspace-package/format'
import { type ImportProgress, importPackage, readManifest } from '../workspace-package/importer'
import { clearSeededWorkspace, importInstallationSection } from '../workspace-package/installation'

export interface ServerMoveImportInput {
  /** The candidate's state folder (its `podium.db` and file roots), inside the move's stage. */
  readonly candidateDir: string
  /** The package as received: `manifest.json` and `parts/`. */
  readonly packageDir: string
  readonly sourceMachineId: string
  readonly targetMachineId: string
  /** The move's transfer id: the server assignment's evidence. */
  readonly transferId: string
  /** This machine's vault key file: it wraps both handed data keys. */
  readonly vaultKeyFile: string
  /** The workspace vault's data key; null when the source vault has none. SECRET. */
  readonly vaultDataKey: Buffer | null
  /** The install vault's data key; null when the source install vault has none. SECRET. */
  readonly installVaultDataKey: Buffer | null
  readonly progress?: (progress: ImportProgress) => void
}

export interface ServerMoveImportResult {
  readonly feedId: string
  readonly feedEpoch: string
  /** The candidate database's newest migration. */
  readonly schemaVersion: string
  /** The package's manifest digest. */
  readonly packageDigest: string
}

/** Steps 1 to 4: the candidate, complete. Refuses with a {@link WorkspacePackageRefusal}. */
export async function importServerMove(
  input: ServerMoveImportInput,
): Promise<ServerMoveImportResult> {
  await mkdir(input.candidateDir, { recursive: true, mode: 0o700 })
  const databasePath = join(input.candidateDir, 'podium.db')
  const reader = new DirectoryPackage(input.packageDir)
  const { manifest, digest } = await readManifest(reader)
  if (manifest.workspaceId !== SELF_HOSTED_WORKSPACE_ID) {
    throw new WorkspacePackageRefusal(
      'installation',
      `a server move to a machine carries the self-hosted workspace, not ${manifest.workspaceId}`,
    )
  }
  const targetMachine = { id: asMachineId(input.targetMachineId) }
  const options = { vaultKeyFile: input.vaultKeyFile }

  // 1. A fresh database: migrated, no workspace.
  await (await StoreDatabase.open(databasePath, targetMachine, options)).close()

  // 2. The installation section, on the offline file.
  const provider = await fileKeyProvider(input.vaultKeyFile)
  const installKey = input.installVaultDataKey
  let wrappedInstallKey: { keyId: string; wrapped: Buffer } | null = null
  if (installKey !== null) {
    // The first wrap creates the key file; its id is known only after it.
    const wrapped = await provider.wrap(installKey)
    wrappedInstallKey = { keyId: provider.keyId, wrapped }
  }
  const raw = openDatabase(databasePath)
  try {
    // Migrating the new file seeded the self-hosted workspace; the import needs its id free.
    clearSeededWorkspace(raw, manifest.workspaceId)
    await importInstallationSection({
      db: raw,
      reader,
      manifest,
      digest,
      installKey,
      wrappedInstallKey,
    })
    // The stored install key opens to the handed one.
    if (installKey !== null) {
      const stored = readWrappedInstallDataKey(raw)
      if (stored === null || stored.keyId !== provider.keyId) {
        throw new WorkspacePackageRefusal('verify', 'the install vault key was not stored')
      }
      const opened = await provider.unwrap(stored.wrapped, stored.keyId)
      const context = installationCheckContext(manifest.packageId)
      const same = vaultCheckValue(opened, context) === vaultCheckValue(installKey, context)
      opened.fill(0)
      if (!same) {
        throw new WorkspacePackageRefusal(
          'verify',
          'the stored install vault key does not open to the handed one',
        )
      }
    }
  } finally {
    raw.close()
  }

  // 3. The workspace, unless a run before this one finished it.
  const workspaceId = asWorkspaceId(manifest.workspaceId)
  const database = await StoreDatabase.open(databasePath, targetMachine, options)
  try {
    const state = await database.workspaceLifecycle.stateOf(workspaceId)
    const finished = state.exists && !state.suspensions.some((s) => s.kind === 'importing')
    if (!finished) {
      await importPackage({
        database,
        reader,
        // The self-hosted workspace's files sit in the state folder itself (`file-storage.ts`).
        files: new LocalBlobStorage({ stateDir: input.candidateDir }).forWorkspace(workspaceId),
        vaultKey: input.vaultDataKey,
        installation: 'applied',
        by: 'server-move',
        ...(input.progress === undefined ? {} : { progress: input.progress }),
      })
    }
  } finally {
    await database.close()
  }

  // 4. The server assignment, in the candidate.
  await promoteMachineAssignment({
    sourceMachineId: input.sourceMachineId,
    targetMachineId: input.targetMachineId,
    requestId: input.transferId,
    databasePath,
    vaultKeyFile: input.vaultKeyFile,
  })

  // The proof's facts, read from the candidate as the new server will read them.
  const check = openDatabase(databasePath, { readOnly: true })
  try {
    const feed = check
      .prepare('SELECT feed_id, epoch FROM sync_feed WHERE workspace_id = ?')
      .get(workspaceId) as { feed_id: string; epoch: string | number } | undefined
    const schema = check
      .prepare('SELECT name FROM __drizzle_migrations ORDER BY name DESC LIMIT 1')
      .get() as { name?: string } | undefined
    if (feed === undefined || !schema?.name) {
      throw new WorkspacePackageRefusal('verify', 'the candidate database has no feed or schema')
    }
    return {
      feedId: feed.feed_id,
      feedEpoch: String(feed.epoch),
      schemaVersion: schema.name,
      packageDigest: digest,
    }
  } finally {
    check.close()
  }
}
