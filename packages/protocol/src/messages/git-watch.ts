/**
 * GIT WATCHING ON THE DAEMON (POD-7677; ADR 15 D2, D5, D6).
 *
 * Three pieces travel between server and daemon:
 *
 * - The SETTING `git-watched-refs` (machine scope): the (repository, ref) pairs this machine
 *   watches, the parent branches and landing bases of the issues placed on it. The daemon looks at
 *   each with its local git on its own timer.
 * - The REPORT `gitRefTip` (a value kind about the reporting machine; key repository and ref):
 *   the tip of one watched ref, reported when it differs from the one last reported and once for a
 *   ref seen for the first time. The server stores it and refreshes the issues that watch the ref
 *   when a known tip moved.
 * - The MACHINE QUERY `git.state`: the whole input of the git
 *   state probe goes down, the whole `IssueGitState` comes back. One request per probe instead of
 *   one per git step.
 */
import { z } from 'zod'

export * from './git-probe'

/** The setting key: the refs this machine watches. */
export const GIT_WATCHED_REFS_SETTING_KEY = 'git-watched-refs' as const

const RepoPath = z.string().min(1).max(4096)
const RefName = z.string().min(1).max(1024)

/** One watched ref of one repository on the machine. */
export const GitWatchedRef = z.object({
  repoPath: RepoPath,
  ref: RefName,
})
export type GitWatchedRef = z.infer<typeof GitWatchedRef>

/** The whole value of the `git-watched-refs` setting. */
export const GitWatchedRefsSetting = z.object({
  refs: z.array(GitWatchedRef),
})
export type GitWatchedRefsSetting = z.infer<typeof GitWatchedRefsSetting>

/** The body of a `gitRefTip` report: one watched ref's tip on the reporting machine. */
export const GitRefTipReport = z.object({
  repoPath: RepoPath,
  ref: RefName,
  /** The commit the ref points at (`rev-parse --verify <ref>^{commit}`). */
  tip: z.string().min(1).max(128),
})
export type GitRefTipReport = z.infer<typeof GitRefTipReport>

/** The key a `gitRefTip` value waits under on the daemon: one per (repository, ref). */
export const gitRefTipKey = (ref: { repoPath: string; ref: string }): string =>
  JSON.stringify([ref.repoPath, ref.ref])
