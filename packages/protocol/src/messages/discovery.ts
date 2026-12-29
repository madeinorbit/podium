import { z } from 'zod'

// The conversation projection and the per-machine repo/worktree/directory wires
// live in @podium/model (POD-300) — the latter as one named group, because
// everything that is a fact ABOUT a machine inherits that machine's scoping
// (docs/multi-user-readiness.md §3.1.1/§3.1.4). What stays here is the FRAMES:
// discovery scans and the constrained repo-op vocabulary. Directory browsing is
// the `dir.browse` machine query (`machine-queries.ts`, POD-8022).

// allowlisted enum (not a shell string) — the daemon maps each op to a fixed
// git invocation.
export const RepoOp = z.enum([
  'status',
  // git-state probes [POD-98] — read-only, safe to run in the background against
  // a checkout agents are actively using. statusProbe differs from 'status' in
  // ONE flag: --no-optional-locks, so a probe can never contend for index.lock
  // with a concurrent `git commit` in the same checkout.
  'statusProbe',
  'revListCount',
  'logHead',
  // Re-derive a task's commits from history by message marker ([POD-98] subject
  // tag or Podium-Issue trailer) — the restart-proof half of attribution.
  'logIssueCommits',
  // Git dock panel [POD-114] — read-only, --no-optional-locks like the probes.
  // logPanel: parseable recent-commit list; diffFile: one file's diff vs HEAD.
  'logPanel',
  'diffFile',
  // Unfolding a commit in that panel [POD-1289]: which files it touched, and
  // one of those files' diff INSIDE the commit. `diffFile` answers about the
  // working tree, which is a different question — after a commit lands it says
  // "nothing changed", the exact answer that made a landed commit unreadable.
  'commitFiles',
  'commitDiffFile',
  // What a task changed, in one answer (POD-9318): a checkout, or a branch, against the merge base
  // with the branch it lands on. changedFiles: each file's kind and added and removed lines;
  // changesDiff: the patch, of one file or of all.
  'changedFiles',
  'changesDiff',
  // Composer @-file autocomplete (POD-412) — the checkout's TRACKED paths, so
  // the picker can rank them without a directory walk. Read-only and
  // --no-optional-locks like the probes above; NUL-separated because a path may
  // legally contain a newline and the alternative (git's quoted C escapes) would
  // put an unquoting step between the index and the ranker.
  'lsFiles',
  'log',
  'branches',
  'revParseVerify',
  'worktreeList',
  'revListUnreachableCount',
  // cleanup (issue #71) — remove a merged issue's worktree + branch. worktreeRemove
  // and branchDelete are deliberately non-forcing (`git worktree remove` / `branch -d`,
  // never --force / -D); isMergedInto = `merge-base --is-ancestor` (exit status only).
  'worktreeRemove',
  'branchDelete',
  'isMergedInto',
  // branchReflog: full reflog shas of a branch, oldest last — its creation
  // point. Lets the git-state probe tell "merged" (branch moved, then landed)
  // apart from "fresh branch still at its start point" [POD-156].
  'branchReflog',
])
export type RepoOp = z.infer<typeof RepoOp>

/** Read operations travel only as machine queries. */
export const GitReadOp = z.enum([
  'status',
  'statusProbe',
  'revListCount',
  'logHead',
  'logIssueCommits',
  'logPanel',
  'diffFile',
  'commitFiles',
  'commitDiffFile',
  'changedFiles',
  'changesDiff',
  'lsFiles',
  'log',
  'branches',
  'revParseVerify',
  'worktreeList',
  'revListUnreachableCount',
  'isMergedInto',
  'branchReflog',
])
export type GitReadOp = z.infer<typeof GitReadOp>
