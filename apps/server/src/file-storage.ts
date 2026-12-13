/**
 * THE SERVER'S FILE STORAGE [POD-6963 design 2.2 and 2.8].
 *
 * Built once by the composition root from the resolved `fileStorage` config:
 * `local` is the state directory (today's paths, writes inside the transfer
 * fence); `s3` is one S3-compatible bucket with a prefix per workspace. Each
 * workspace's service graph takes its own handle through `forWorkspace`, so a
 * caller can never name another workspace's files.
 */

import { join } from 'node:path'
import type { BlobStorage, PortableStateWriteFence } from '@podium/blob-store'
import { type LeftoverTempFileOptions, LocalBlobStorage } from '@podium/blob-store/local'
import { S3BlobStorage } from '@podium/blob-store/s3'
import type { WorkspaceId } from '@podium/model'
import type { FileStorageConfig } from '@podium/runtime/config'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'

export interface ServerFileStorage {
  storage: BlobStorage
  /** Which backend holds the files: the state directory or a bucket. */
  backend: FileStorageConfig['backend']
  /**
   * Remove the temp files a crashed local put left behind, so they do not pile
   * up or reach a later transfer snapshot. The server runs it once it listens
   * (POD-7541). Nothing to do on a bucket.
   */
  removeLeftoverTempFiles(options?: LeftoverTempFileOptions): Promise<number>
  /**
   * Forget the folder object of a workspace that left the process (POD-8103). Its files stay;
   * the next use makes a new one. A bucket keeps nothing per workspace.
   */
  forget(workspaceId: WorkspaceId): void
  /** How many workspace folder objects are kept (the 300-cycle test reads it). */
  readonly keptWorkspaces: number
}

export function createServerFileStorage(
  config: FileStorageConfig,
  local: { stateDir: string; fence: PortableStateWriteFence },
): ServerFileStorage {
  if (config.backend === 'local') {
    const root = new LocalBlobStorage({ stateDir: local.stateDir, fence: local.fence })
    // ONE FOLDER PER WORKSPACE ON A LOCAL DISK (POD-8102): a hosted process loads many
    // workspaces, and a local store's folder holds one workspace's keys. The self-hosted
    // workspace keeps the state folder itself (today's paths); any other has its own folder
    // under `workspaces/`. Both the server and its background worker derive the same folder.
    const others = new Map<WorkspaceId, LocalBlobStorage>()
    const storage: BlobStorage = {
      forWorkspace(workspaceId) {
        if (workspaceId === SELF_HOSTED_WORKSPACE_ID) return root.forWorkspace(workspaceId)
        let own = others.get(workspaceId)
        if (!own) {
          if (!/^[A-Za-z0-9_-]+$/.test(workspaceId))
            throw new Error(`a workspace id that is no folder name: ${JSON.stringify(workspaceId)}`)
          own = new LocalBlobStorage({
            stateDir: join(local.stateDir, 'workspaces', workspaceId),
            fence: local.fence,
          })
          others.set(workspaceId, own)
        }
        return own.forWorkspace(workspaceId)
      },
    }
    return {
      storage,
      backend: 'local',
      // The state folder's own file roots; a hosted workspace's folder is swept by no one yet.
      removeLeftoverTempFiles: (options) => root.removeLeftoverTempFiles(options),
      forget: (workspaceId) => {
        others.delete(workspaceId)
      },
      get keptWorkspaces() {
        return others.size
      },
    }
  }
  const storage = new S3BlobStorage({
    endpoint: config.endpoint,
    bucket: config.bucket,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  })
  return {
    storage,
    backend: config.backend,
    removeLeftoverTempFiles: async () => 0,
    forget: () => undefined,
    keptWorkspaces: 0,
  }
}
