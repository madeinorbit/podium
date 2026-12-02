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
 * - The MACHINE QUERY `gitStateProbeRequest` / `gitStateProbeResult`: the whole input of the git
 *   state probe goes down, the whole `IssueGitState` comes back. One request per probe instead of
 *   one per git step.
 */
import { type GitProbeTarget, IssueGitState } from '@podium/model'
import { z } from 'zod'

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

/**
 * The probe's whole input on the wire (`GitProbeTarget` of `@podium/model`, with the touched
 * files as a list). See that type for what each field means.
 */
export const GitProbeTargetWire = z.object({
  cwd: z.string().min(1),
  shared: z.boolean(),
  parentBranch: z.string(),
  branch: z.string().nullable(),
  landingBranch: z.string().optional(),
  commits: z.array(z.string()).optional(),
  touched: z.array(z.string()).optional(),
  refsPattern: z.string().optional(),
  landedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  finished: z.boolean().optional(),
})
export type GitProbeTargetWire = z.infer<typeof GitProbeTargetWire>

/** A probe target as the query carries it: the touched files as a list, no machine (the query
 *  goes to it). */
export function gitProbeTargetToWire(target: GitProbeTarget): GitProbeTargetWire {
  return {
    cwd: target.cwd,
    shared: target.shared,
    parentBranch: target.parentBranch,
    branch: target.branch,
    ...(target.landingBranch !== undefined ? { landingBranch: target.landingBranch } : {}),
    ...(target.commits !== undefined ? { commits: [...target.commits] } : {}),
    ...(target.touched !== undefined ? { touched: [...target.touched] } : {}),
    ...(target.refsPattern !== undefined ? { refsPattern: target.refsPattern } : {}),
    ...(target.landedAt !== undefined ? { landedAt: target.landedAt } : {}),
    ...(target.createdAt !== undefined ? { createdAt: target.createdAt } : {}),
    ...(target.finished !== undefined ? { finished: target.finished } : {}),
  }
}

/** The probe's input from the wire: the touched files become a set again. */
export function gitProbeTargetFromWire(wire: GitProbeTargetWire): GitProbeTarget {
  const { touched, ...rest } = wire
  return { ...rest, ...(touched !== undefined ? { touched: new Set(touched) } : {}) }
}

/** server → daemon: probe one checkout's whole git state now (a machine query). */
export const GitStateProbeRequestMessage = z.object({
  type: z.literal('gitStateProbeRequest'),
  requestId: z.string(),
  target: GitProbeTargetWire,
  /** The time the state is stamped with (`IssueGitState.updatedAt`), the server's clock. */
  now: z.string(),
})
export type GitStateProbeRequestMessage = z.infer<typeof GitStateProbeRequestMessage>

/** daemon → server: the whole state, or why there is none. */
export const GitStateProbeResultMessage = z.object({
  type: z.literal('gitStateProbeResult'),
  requestId: z.string(),
  ok: z.boolean(),
  state: IssueGitState.optional(),
  error: z.string().optional(),
})
export type GitStateProbeResultMessage = z.infer<typeof GitStateProbeResultMessage>
