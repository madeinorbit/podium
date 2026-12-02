import type { IssueGitState } from './entities/issue-vocabulary'
import type { MachineId } from './ids/brands'
import type { IssueProjection } from './projections/issue-projection'

/**
 * Git-state probe [POD-98] — the pure half of the "has this task committed,
 * and on which branch?" feature. Composes read-only RepoOps (statusProbe /
 * revListCount / logHead / isMergedInto — all lock-free or exit-status-only)
 * into one IssueGitState. Attribution inputs (commit shas the harness captured
 * for the task's sessions, the task's touched-file set) are passed in; this
 * module never guesses them from checkout state.
 *
 * SHARED BY SERVER AND DAEMON (POD-7677; ADR 15 D5). The git access is a port
 * ({@link GitProbeIo}), so the same function runs on the daemon over its local
 * git, answering the server's ONE machine query (`gitStateProbeRequest`) with
 * the whole state, instead of the server asking for each git step.
 */

export interface GitProbeIo {
  repoOp(
    op: string,
    cwd: string,
    args?: Record<string, string>,
    machineId?: MachineId,
  ): Promise<{ ok: boolean; output: string }>
}

/**
 * What the probe needs about an issue's checkout.
 *
 * The three workspace members — `parentBranch`, `branch`, `machineId` — are the
 * issue's own fields and are PICKED from `IssueProjection` (POD-367) rather than
 * restated; their docs live there. Note the visibility consequence recorded in
 * POD-364's inventory: every member of this port is a MACHINE fact, so its
 * visibility is INHERITED from the machine (ADR 9 D3 rule 3, owned-compute), not
 * carried here. `machineId` rides the POD-318 carve-out through the pick and is
 * deliberately still unbranded.
 *
 * The rest are probe-local inputs with no issue field behind them: where to look,
 * whether the checkout is shared, the branch work lands on (POD-576), and the
 * harness-supplied attribution inputs this module never guesses from checkout
 * state.
 */
export interface GitProbeTarget extends Pick<IssueProjection, 'parentBranch' | 'machineId'> {
  branch: string | null
  /** Checkout to probe: the issue worktree, or the session cwd on shared work. */
  cwd: string
  /** True = multi-task checkout (no issue-owned worktree): merge axis off. */
  shared: boolean
  /**
   * Branch work actually lands on (usually `main` / `defaultParentBranch`).
   * Distinct from {@link parentBranch}, which is where the issue was CUT from.
   * For a stacked issue whose cut parent has itself landed, the cut parent is a
   * dead ref forever; the landing base is what moved and is the authoritative
   * merge-axis ancestry target [POD-576].
   */
  landingBranch?: string
  /** HEAD-delta commit shas observed around this task's shell calls. Exact in
   *  an issue-owned worktree; shared checkouts use message markers instead. */
  commits?: string[]
  /** Harness-observed files this task's sessions touched (repo-relative). */
  touched?: ReadonlySet<string>
  /** ERE matching the issue's commit-message markers ([POD-98] subject tag /
   *  Podium-Issue trailer) — the restart-proof attribution source on shared
   *  checkouts: history remembers what the in-memory ledger forgets. */
  refsPattern?: string
  /** Set when Podium's own ff-merge landed this branch [POD-1085]. Authoritative
   *  and FREE: it settles the merge axis without asking git anything, and it is
   *  right in the one case ancestry is wrong — after the landing branch is itself
   *  rebased, which rewrites already-landed commits under new shas and makes
   *  every branch that landed before it read as unmerged again. */
  landedAt?: string | null
  /** Issue creation time — the `--since` floor for the marker fallback. A landing
   *  cannot predate its own issue, and this bound costs no extra git call. */
  createdAt?: string
  /** Issue is closed or in review: the ONLY state where the marker fallback runs.
   *  An in-progress branch fails ancestry every probe by design; paying a
   *  fallback for it on every landing-branch move is the whole cost risk. */
  finished?: boolean
}

/** Build the message-marker pattern for `logIssueCommits` from an issue's
 *  human ref (e.g. `POD-98` or `#98`). ERE special chars in the ref are
 *  escaped so `[POD-98]` matches literally. */
export function issueRefsPattern(ref: string): string {
  const esc = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `Podium-Issue: ${esc}|\\[${esc}\\]`
}

/** Parse `git status --porcelain=v1 -b`: header `## branch...upstream` +
 *  one line per dirty path. Detached HEAD / unborn branches → branch null. */
export function parsePorcelainStatus(output: string): {
  branch: string | null
  dirtyPaths: string[]
} {
  const lines = output.split('\n').filter((l) => l.trim() !== '')
  const header = lines.find((l) => l.startsWith('## '))
  let branch: string | null = null
  if (header) {
    const name = header.slice(3).split('...')[0]?.trim() ?? ''
    // `## HEAD (no branch)` = detached; `## No commits yet on x` = unborn x.
    if (name.startsWith('No commits yet on ')) branch = name.slice('No commits yet on '.length)
    else if (name !== '' && !name.startsWith('HEAD')) branch = name
  }
  const dirtyPaths = lines
    .filter((l) => !l.startsWith('## '))
    .map((l) => {
      // Porcelain v1: `XY <path>` or `XY <from> -> <to>` for renames — the
      // post-rename path is the one that exists in the working tree.
      const p = l.slice(3)
      const arrow = p.indexOf(' -> ')
      return arrow >= 0 ? p.slice(arrow + 4) : p
    })
  return { branch, dirtyPaths }
}

/** Count of the task's touched files still dirty. Porcelain paths are relative
 *  to the repo root; touched paths may be absolute (harness cwd + file_path) —
 *  match on suffix so both spellings intersect. */
export function countDirtyOwn(dirtyPaths: string[], touched: ReadonlySet<string>): number {
  if (touched.size === 0) return 0
  const suffixes = [...touched]
  return dirtyPaths.filter((p) => suffixes.some((t) => t === p || t.endsWith(`/${p}`))).length
}

export async function probeGitState(
  io: GitProbeIo,
  target: GitProbeTarget,
  nowIso: string,
): Promise<IssueGitState> {
  const op = async (
    name: string,
    args?: Record<string, string>,
  ): Promise<{ ok: boolean; output: string }> =>
    io.repoOp(name, target.cwd, args, target.machineId).catch(() => ({ ok: false, output: '' }))

  const [status, head, unpushedRes, aheadRes, refCommitsRes] = await Promise.all([
    op('statusProbe'),
    op('logHead'),
    // No upstream configured → rev-list fails → counter absent, never zero-lies.
    op('revListCount', { from: '@{u}', to: 'HEAD' }),
    target.shared
      ? Promise.resolve({ ok: false, output: '' })
      : op('revListCount', { from: target.parentBranch, to: 'HEAD' }),
    target.shared && target.refsPattern
      ? op('logIssueCommits', { grep: target.refsPattern })
      : Promise.resolve({ ok: false, output: '' }),
  ])

  const { branch, dirtyPaths } = parsePorcelainStatus(status.output)
  const ahead = !target.shared && aheadRes.ok ? Number.parseInt(aheadRes.output, 10) : Number.NaN
  const unpushed = unpushedRes.ok ? Number.parseInt(unpushedRes.output, 10) : Number.NaN

  // Merge-axis "landed" check [POD-576]. Ancestry is the authoritative answer;
  // `ahead` is only a derived proxy measured against parentBranch (the cut
  // base). Gating this on ahead === 0 made the verdict unreachable precisely
  // when a stacked issue's cut parent had landed and frozen: the tip can be an
  // ancestor of the landing base (main) while still counting N commits ahead of
  // that dead sibling ref. Run the check always, against both the cut parent and
  // the landing base when they differ.
  //
  // Containment alone can't tell "landed" from "fresh branch still sitting AT
  // its start point" (both are ancestors of main), so also require the tip to
  // have moved off the branch's creation point — the oldest reflog entry. No
  // reflog (unlikely on locally-created worktrees) → fall back to the
  // containment answer rather than never reporting merged.
  let merged = false
  if (!target.shared && target.branch !== null) {
    if (target.landedAt) {
      // We landed it ourselves and wrote it down [POD-1085]. Nothing git can say
      // improves on that, and after a rebase of the landing branch ancestry
      // actively DISAGREES with it. So don't ask — which also skips BOTH git
      // calls the ancestry path costs, making the settled case the cheap one.
      merged = true
    } else {
      const mergeParents = [
        ...new Set(
          [target.parentBranch, target.landingBranch]
            .map((b) => b?.trim() ?? '')
            .filter((b) => b !== ''),
        ),
      ]
      let contained = false
      for (const parent of mergeParents) {
        const res = await op('isMergedInto', {
          branch: target.branch,
          parentBranch: parent,
        })
        if (res.ok) {
          contained = true
          break
        }
      }
      if (contained) {
        const reflog = await op('branchReflog', { branch: target.branch })
        const shas = reflog.output.split('\n').filter(Boolean)
        const creationSha = shas[shas.length - 1]
        const tipSha = head.ok ? head.output.split('\t')[0]?.trim() : undefined
        merged = !reflog.ok || !creationSha || !tipSha || tipSha !== creationSha
      } else if (target.finished && target.refsPattern && target.landingBranch) {
        // Ancestry says no — but ancestry cannot see a landing whose commits were
        // rewritten under it: a hand-merge outside Podium, followed by a rebase of
        // the landing branch. The commit marker survives that, because it rides in
        // the message rather than in the sha.
        //
        // Gated hard on `finished`: an in-progress branch is legitimately not an
        // ancestor, and would otherwise pay this on EVERY landing-branch move —
        // that fan-out is the real cost, not the single call. `--since` the
        // issue's own creation keeps the miss (the expensive case) at ~0.01s.
        const found = await op('logIssueCommits', {
          grep: target.refsPattern,
          ref: target.landingBranch,
          ...(target.createdAt ? { since: target.createdAt } : {}),
        })
        merged = found.ok && found.output.split('\n').filter(Boolean).length > 0
      }
    }
  }

  const lastCommitAt = head.ok ? head.output.split('\t')[1]?.trim() : undefined
  // Task-axis commits: a HEAD delta is exact in an issue-owned worktree, but a
  // shared checkout lets another session advance HEAD inside this session's
  // shell-call bracket. Shared counts therefore come only from authoritative
  // issue markers in history. Keep the ledger for private worktrees.
  const markerShas = refCommitsRes.ok ? refCommitsRes.output.split('\n').filter(Boolean) : []
  const commits = [
    ...new Set(target.shared ? markerShas : [...(target.commits ?? []), ...markerShas]),
  ]
  const attributed =
    target.commits !== undefined || target.touched !== undefined || markerShas.length > 0

  return {
    updatedAt: nowIso,
    branch,
    shared: target.shared,
    dirtyFiles: dirtyPaths.length,
    ...(target.shared && target.touched !== undefined
      ? { dirtyOwn: countDirtyOwn(dirtyPaths, target.touched) }
      : {}),
    ...(target.shared && attributed ? { commits } : {}),
    ...(!target.shared && Number.isFinite(ahead) ? { ahead } : {}),
    ...(Number.isFinite(unpushed) ? { unpushed } : {}),
    ...(lastCommitAt ? { lastCommitAt } : {}),
    ...(merged ? { merged } : {}),
    ...(target.shared && !attributed ? { fallback: true } : {}),
  }
}
