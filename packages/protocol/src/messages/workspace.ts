import { RepoIdField } from '@podium/model'
import { z } from 'zod'

/**
 * Lazy cross-machine workspace fetch (POD-658), as machine commands (POD-8073): `peek.export`
 * snapshots the source's work folder into a package (this manifest and a git bundle) and writes
 * it as its command file `snapshot`; `peek.import` reads that file on the caller's machine.
 * COPY semantics: the source session stays put; only its working tree is snapshotted (temp
 * index, ref deleted before the export ends).
 */

/** Where fetch materializes peek worktrees, relative to the repo root. Shared
 *  so discovery can exclude peeks from repo scans — a peek is a read-only
 *  artifact, not a workspace, and must never surface in the sidebar or count
 *  as a session home. */
export const WORKSPACE_PEEK_DIR = '.worktrees/.peek'

/** The manifest inside a snapshot package; both ends are daemons. */
export const WorkspaceManifest = z.object({
  format: z.literal(1),
  /** The `peek.export` command that made the package. */
  fetchId: z.string(),
  repoId: RepoIdField,
  branch: z.string(),
  headSha: z.string(),
  snapshotSha: z.string().nullable(),
  worktreeName: z.string(),
  bundleBase: z.array(z.string()),
  exportedAt: z.string(),
})
export type WorkspaceManifest = z.infer<typeof WorkspaceManifest>
