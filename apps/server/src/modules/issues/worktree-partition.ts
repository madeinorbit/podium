/**
 * The partition of a worktree's machine commands (`worktree.free`, `worktree.ensure`): one at a
 * time per folder. Its own file so a kind defined at module load in every role imports nothing
 * else of the issue module.
 */
export const worktreePartition = (worktreePath: string): string => `worktree:${worktreePath}`

/** The folder of a worktree partition, or undefined for another partition. */
export const folderOfWorktreePartition = (partition: string): string | undefined =>
  partition.startsWith('worktree:') ? partition.slice('worktree:'.length) : undefined
