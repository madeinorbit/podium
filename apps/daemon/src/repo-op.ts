import type { RepoOp } from '@podium/protocol'

export type RepoOpCommand = { bin: 'git'; argv: string[] } | { error: string }

/**
 * Leading-dash guard for argv slots where the subcommand does NOT support a
 * `--` separator (or where `--` changes meaning, e.g. checkout pathspecs) and
 * for option-value slots (-b/-B/--base/--head) that a `--` cannot protect.
 * Issue-row columns are server-generated today (issue/<seq>-<slug>) so this is
 * defense-in-depth: a crafted value like '-D' or '--force' must never parse as
 * a git/gh OPTION. Returns an error string, or null when the value is safe.
 */
export function assertSafeRef(value: string, label: string): string | null {
  if (value.startsWith('-')) return `unsafe ${label}: must not start with '-' (got '${value}')`
  return null
}

export function repoOpCommand(op: RepoOp, args: Record<string, string> = {}): RepoOpCommand {
  switch (op) {
    case 'status':
      return { bin: 'git', argv: ['status', '--porcelain=v1', '-b'] }
    case 'statusProbe':
      // Background git-state probe [POD-98]: --no-optional-locks so a probe can
      // never take index.lock and break an agent's concurrent `git commit`.
      return { bin: 'git', argv: ['--no-optional-locks', 'status', '--porcelain=v1', '-b'] }
    case 'revListCount': {
      // Count commits in `from..to` (merge-axis ahead, unpushed @{u}..HEAD).
      // The range is one token: a dash value fails as an invalid object name,
      // and both halves are validated as defense in depth. `@{u}` and `HEAD`
      // pass the leading-dash guard.
      const { from, to } = args
      if (!from || !to) return { error: 'missing args' }
      const bad = assertSafeRef(from, 'from') ?? assertSafeRef(to, 'to')
      if (bad) return { error: bad }
      return { bin: 'git', argv: ['rev-list', '--count', `${from}..${to}`, '--'] }
    }
    case 'logHead':
      // Head sha + committer date, tab-separated — feeds gitState.lastCommitAt.
      return { bin: 'git', argv: ['log', '-1', '--format=%H%x09%cI'] }
    case 'logIssueCommits': {
      // Shas of commits whose message carries the issue's marker — the
      // restart-proof attribution source on shared checkouts [POD-98]. The
      // pattern is one argv token (execFile, no shell), ERE via -E; the
      // leading-dash guard keeps it from parsing as an option.
      //
      // Optional `since` + `ref` bound the search [POD-1085]. `--grep` walks
      // until it finds `-n` matches or exhausts history, so an issue with NO
      // landing is the expensive case: unbounded it costs 0.12s on a 5k-commit
      // repo, and that is exactly the case the merge fallback asks about.
      // `--since` is the free bound — an issue's landing cannot predate the
      // issue — and needs no merge-base call to compute, which would have cost
      // more than it saved.
      const { grep, since, ref } = args
      if (!grep) return { error: 'missing args' }
      const bad = assertSafeRef(grep, 'grep') ?? (ref ? assertSafeRef(ref, 'ref') : null)
      if (bad) return { error: bad }
      return {
        bin: 'git',
        argv: [
          'log',
          '--reverse',
          '--format=%H',
          '-E',
          '--grep',
          grep,
          '-n',
          '50',
          ...(since ? ['--since', since] : []),
          ...(ref ? [ref] : []),
          '--',
        ],
      }
    }
    case 'logPanel':
      // Git dock panel [POD-114]: recent commits, tab-separated
      // shortSha/sha/committerDate/author/subject (subject last — it may itself
      // contain tabs, so clients split on the first four only).
      return {
        bin: 'git',
        argv: ['--no-optional-locks', 'log', '-50', '--format=%h%x09%H%x09%cI%x09%an%x09%s'],
      }
    case 'diffFile': {
      // Git dock panel [POD-114]: one file's combined (staged+unstaged) diff vs
      // HEAD. The path rides after `--` as a pathspec, so a dash value can
      // never parse as an option; untracked files simply produce empty output.
      const { path } = args
      if (!path) return { error: 'missing args' }
      return { bin: 'git', argv: ['--no-optional-locks', 'diff', 'HEAD', '--', path] }
    }
    /**
     * COMMIT UNFOLD [POD-1289] — read-only, --no-optional-locks like the probes.
     *
     * `-m --first-parent` is what makes a MERGE answer at all: `git show` on a
     * merge prints an empty diff by default, so a merge row would have unfolded
     * to nothing. Against the first parent it says what landing that merge did
     * to this branch, which is the question the row is asking. On an ordinary
     * commit the pair is a no-op, and a root commit still lists its files as
     * added — so one invocation covers every row the log can render.
     *
     * `-M` detects renames, so a moved file reads as one `R` row rather than as
     * an add and a delete the reader has to pair up themselves.
     */
    case 'commitFiles': {
      // `%x09`-free: --name-status is already tab-separated (`M\tpath`,
      // `R100\told\tnew`). --format= empties the commit header, so the output
      // is the file list alone.
      const { sha } = args
      if (!sha) return { error: 'missing args' }
      const bad = assertSafeRef(sha, 'sha')
      if (bad) return { error: bad }
      return {
        bin: 'git',
        argv: [
          '--no-optional-locks',
          'show',
          '--format=',
          '--name-status',
          '-M',
          '-m',
          '--first-parent',
          sha,
          '--',
        ],
      }
    }
    case 'commitDiffFile': {
      // One file's diff INSIDE a commit. The path rides after `--` as a
      // pathspec; the sha is guarded because `show` has no `--` before its rev.
      const { sha, path } = args
      if (!sha || !path) return { error: 'missing args' }
      const bad = assertSafeRef(sha, 'sha')
      if (bad) return { error: bad }
      return {
        bin: 'git',
        argv: [
          '--no-optional-locks',
          'show',
          '--format=',
          '-M',
          '-m',
          '--first-parent',
          sha,
          '--',
          path,
        ],
      }
    }
    /**
     * WHAT A TASK CHANGED (POD-9318), as `git diff` from the merge base of `base` and the work:
     * the checkout with its uncommitted changes, or with `to` that branch or commit. From the
     * merge base, so commits the base got meanwhile are not shown as removed.
     */
    case 'changedFiles':
    case 'changesDiff': {
      const { base, to, path, oldPath } = args
      if (!base) return { error: 'missing args' }
      const bad = assertSafeRef(base, 'base') ?? (to ? assertSafeRef(to, 'to') : null)
      if (bad) return { error: bad }
      return {
        bin: 'git',
        argv: [
          '--no-optional-locks',
          '--literal-pathspecs',
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '-M',
          // NUL-separated: a path may hold a tab or a line break.
          ...(op === 'changedFiles' ? ['--raw', '--numstat', '-z'] : []),
          '--merge-base',
          base,
          ...(to ? [to] : []),
          '--',
          // A renamed file needs both names, or it reads as an added one.
          ...(oldPath ? [oldPath] : []),
          ...(path ? [path] : []),
        ],
      }
    }
    case 'lsFiles':
      // File quick-open and composer autocomplete: every tracked OR untracked,
      // non-ignored path in the checkout. New files from a running agent must be
      // findable before the agent stages them. The server caches this walk for a
      // typing burst; -z preserves unusual names without quoting.
      return {
        bin: 'git',
        argv: [
          '--no-optional-locks',
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ],
      }
    case 'log':
      return { bin: 'git', argv: ['log', '--oneline', '-20'] }
    case 'branches':
      return { bin: 'git', argv: ['branch', '-a', '-v'] }
    case 'revParseVerify': {
      const ref = args.ref
      if (!ref) return { error: 'missing args' }
      const bad = assertSafeRef(ref, 'ref')
      if (bad) return { error: bad }
      return { bin: 'git', argv: ['rev-parse', '--verify', `${ref}^{commit}`] }
    }
    case 'worktreeList':
      return { bin: 'git', argv: ['worktree', 'list', '--porcelain', '-z'] }
    case 'revListUnreachableCount': {
      const { head } = args
      if (!head) return { error: 'missing args' }
      const bad = assertSafeRef(head, 'head')
      if (bad) return { error: bad }
      return {
        bin: 'git',
        argv: ['rev-list', '--count', head, '--not', '--glob=refs/*'],
      }
    }
    case 'worktreeRemove': {
      // Default: no --force — git refuses a dirty/locked worktree and we surface
      // its message. `--force` is ONLY for stop --force, which
      // knowingly discards the working copy after the unsaved-work guard. The
      // path rides after `--` either way.
      const { path, force } = args
      if (!path) return { error: 'missing args' }
      return {
        bin: 'git',
        argv:
          force === '1' || force === 'true'
            ? ['worktree', 'remove', '--force', '--', path]
            : ['worktree', 'remove', '--', path],
      }
    }
    case 'branchDelete': {
      // Lowercase -d only (never -D): git refuses to delete an unmerged branch.
      // `--` makes a dash value a (nonexistent) branch name, never a flag.
      const { branch } = args
      if (!branch) return { error: 'missing args' }
      return { bin: 'git', argv: ['branch', '-d', '--', branch] }
    }
    case 'isMergedInto': {
      // Read-only ancestry test: exit 0 (ok) = branch is fully contained in
      // parentBranch; exit 1 surfaces as ok:false with empty output.
      // merge-base supports `--`: '-D' → "fatal: Not a valid object name -D".
      const { branch, parentBranch } = args
      if (!branch || !parentBranch) return { error: 'missing args' }
      return { bin: 'git', argv: ['merge-base', '--is-ancestor', '--', branch, parentBranch] }
    }
    case 'branchReflog': {
      // Reflog shas for a branch, oldest last (last line = creation point).
      // refs/heads/ prefix neutralizes a leading-dash branch name; trailing
      // `--` keeps the ref from being read as a path.
      const { branch } = args
      if (!branch) return { error: 'missing args' }
      return { bin: 'git', argv: ['log', '-g', '--format=%H', `refs/heads/${branch}`, '--'] }
    }
  }
}
