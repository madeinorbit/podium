import { z } from 'zod'

/**
 * THIS DAEMON CHECKS A ROOT AGAINST ITS REPOSITORY ON DISK (POD-7503).
 *
 * The server matches a caller's root against the registered repositories as
 * text; a symlink inside a repository passes that match and points anywhere.
 * A daemon offering this resolves `repoRoot` and the root and refuses a root
 * outside the repository, on root-addressed file requests and on repo ops that
 * carry `repoRoot`, and refuses a listing without `repoRoot`. An older daemon
 * drops the field unseen, so the server sends root-addressed file and repo-op
 * requests only to a daemon that accepted this.
 */
export const CAP_REPO_ROOT_CHECK = 'files.repoRoot.v1'

export const FileReadAnswer = z.object({
  ok: z.boolean(),
  path: z.string(),
  content: z.string().optional(),
  /** `${mtimeMs}:${size}` snapshot, echoed back on write to detect conflicts. */
  baseHash: z.string().optional(),
  tooLarge: z.boolean().optional(),
  binary: z.boolean().optional(),
  error: z.string().optional(),
})
export type FileReadAnswer = z.infer<typeof FileReadAnswer>

/** Text reads keep the file viewer's existing 2 MiB limit, within the 4 MiB query cap. */
export const FILE_READ_MAX_BYTES = 2 * 1024 * 1024
export const FILE_READ_TOO_LARGE = 'File is too large to show (max 2 MiB).'

export const DirEntry = z.object({ name: z.string(), isDir: z.boolean() })
export type DirEntry = z.infer<typeof DirEntry>

/** A folder's entries: the answer of the `file.list` machine query (POD-8024). */
export const DirListAnswer = z.object({
  ok: z.boolean(),
  /** The resolved directory that was listed (realpath of the request path). */
  path: z.string(),
  entries: z.array(DirEntry).default([]),
  error: z.string().optional(),
})
export type DirListAnswer = z.infer<typeof DirListAnswer>
