/** Folder command inputs shared with the existing picker route adapters (POD-8061). */
import { FLEET_CONTRACTS } from '@podium/commands'
import { isMachinePathWithinRoot, joinMachinePath, machinePathsEqual } from '@podium/model'
import type { z } from 'zod'
import { normalizeRepoPath } from '../../store/repos'

export const FOLDER_CREATE_KIND = 'folder.create'
export const FOLDER_RENAME_KIND = 'folder.rename'
export const REPO_CREATE_KIND = 'repo.create'
export const DIR_OP_FAILED = 'dir-op'
export const FOLDER_EFFECT_WAIT_MS = 60_000
export const FolderCreateInput = FLEET_CONTRACTS['repos.createFolder'].input
  .omit({ machineId: true })
  .strict()
export type FolderCreateInput = z.infer<typeof FolderCreateInput>
export const FolderRenameInput = FLEET_CONTRACTS['repos.renameFolder'].input
  .omit({ machineId: true })
  .strict()
export type FolderRenameInput = z.infer<typeof FolderRenameInput>
export const RepoCreateInput = FLEET_CONTRACTS['repos.createRepo'].input
  .omit({ machineId: true })
  .strict()
export type RepoCreateInput = z.infer<typeof RepoCreateInput>
export interface FolderEffectResult {
  readonly path: string
}

/** Why a rename would strand registered rows, or `undefined` (POD-1295). */
export function strandedRefusal(
  registered: readonly string[],
  parentPath: string,
  currentName: string,
): string | undefined {
  // Match the daemon's normalizeSegment and parent directory trimming before joining.
  const segment = currentName.trim()
  const source = normalizeRepoPath(joinMachinePath(parentPath.trim(), segment))
  // The folder itself, or anything registered BELOW it: both sets of rows point
  // at paths the rename would invalidate.
  const stranded = registered.filter((repo) => isMachinePathWithinRoot(source, repo))
  if (stranded.length === 0) return undefined
  return machinePathsEqual(stranded[0]!, source)
    ? `${segment} is registered in Podium. Remove it from your repositories first, then rename it.`
    : `${segment} holds a repository Podium has registered (${stranded[0]}). Remove it from your repositories first, then rename it.`
}
