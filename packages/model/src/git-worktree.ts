/**
 * Git's worktree list, read the same way on the server and on the daemon (POD-7674): the server
 * still frees worktrees itself for a person's stop, and the daemon frees a closed issue's
 * worktree as a `worktree.free` machine command. Both judge the same list with these helpers.
 */
import { machinePathSeparator, machinePathsEqual, normalizeMachinePath } from './machine-path'

/** A repository or worktree path as it is compared: trimmed, without trailing separators. */
export function normalizeRepoPath(path: string): string {
  const trimmed = path.trim()
  if (machinePathSeparator(trimmed) === '\\') return normalizeMachinePath(trimmed)
  if (/^\/+$/u.test(trimmed)) return '/'
  return trimmed.replace(/\/+$/u, '')
}

/** One entry of `git worktree list --porcelain -z`. The first entry is git's primary tree. */
export interface GitWorktreeRecord {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
}

/** Parse git worktree list --porcelain -z without path quoting. */
export function parseGitWorktreeList(output: string): GitWorktreeRecord[] {
  const records: GitWorktreeRecord[] = []
  let current: GitWorktreeRecord | null = null
  for (const field of output.split('\0')) {
    if (field.startsWith('worktree ')) {
      if (current) records.push(current)
      current = {
        path: normalizeRepoPath(field.slice('worktree '.length)),
        head: null,
        branch: null,
        detached: false,
      }
      continue
    }
    if (!current) continue
    if (field.startsWith('HEAD ')) current.head = field.slice('HEAD '.length)
    else if (field.startsWith('branch refs/heads/')) {
      current.branch = field.slice('branch refs/heads/'.length)
    } else if (field === 'detached') current.detached = true
  }
  if (current) records.push(current)
  return records
}

export function sameWorktreePath(left: string, right: string): boolean {
  return machinePathsEqual(normalizeRepoPath(left), normalizeRepoPath(right))
}
