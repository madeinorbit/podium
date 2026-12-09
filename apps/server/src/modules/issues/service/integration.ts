import { describeError } from '@podium/logger'
import {
  type DescendantTip,
  type IssueId,
  type IssueProjection,
  integrationReceiptMatchesOrder,
  joinMachinePath,
} from '@podium/model'
import type { CommandAttribution, CommandPrincipal } from '../../../command-principal'
import type { IssueRow } from '../../../store'
import type { RootIntegrationReceiptStore } from '../../../store/shipping'
import type { IssueAttentionModule } from './attention'
import type { IssueStore } from './core'
import type { IssueCommentsMailModule } from './mail'

/**
 * EPIC INTEGRATION — the second job the git-workflow capability was still doing.
 *
 * `IssueGitWorkflowModule` owns ONE issue's git life: its branch and worktree from
 * start to cleanup, and the per-session projection ("has this task committed, is it
 * merged?") that its debounce coalesces and publishes. This module owns something
 * else: rebuilding an EPIC's integration branch by replaying its closed children,
 * which is a batch over other issues' branches into a branch and worktree the epic
 * does not own and no session ever runs in.
 *
 * POD-417 cut here for the reason POD-1606 cut the activity digest out. The
 * cohesive-owner argument this family is held to asks which fields a split would
 * force two owners to SHARE — and `integratingEpics` was never one of them. It is
 * the in-flight guard for this run and nothing else reads it; the fields that
 * stayed behind (`gitRefreshes`, `gitCommitsBySession`, `gitTouchedBySession`;
 * `parentTips` moved to the daemon with POD-7677) are the git projection, and no
 * line below touches any of them.
 * The two jobs shared an owner because both spend `repoOp` calls, which is a
 * dependency in common, not state.
 *
 * Its ports are the ones the run actually needs: {@link IssueStore} — the single
 * store POD-320's capabilities compose over — plus the comment writer for its audit
 * summary and the attention setter for a blocked rebuild. `workflow.ts` keeps a
 * one-line delegate so the registry, the capability interface and every existing
 * test call the same method on the same object.
 */
export class IssueEpicIntegrationModule {
  /** Per-epic in-flight guard. Two overlapping runs would interleave resets and
   *  rebases in the SAME integration worktree, so a run holds its epic's id for
   *  its duration and a concurrent second call refuses without spending a repoOp. */
  private readonly integratingEpics = new Set<string>()

  constructor(
    private readonly store: IssueStore,
    private readonly commentsMail: () => Pick<IssueCommentsMailModule, 'addComment'>,
    private readonly attention: () => Pick<IssueAttentionModule, 'setNeedsHuman'>,
    private readonly integrationReceipts: RootIntegrationReceiptStore,
  ) {}

  /**
   * Rebuild an epic's integration branch from its closed children (issue #70).
   *
   * REBUILD semantics: every run resets `integrate/<seq>-<slug>` (in worktree
   * `<repo>/.worktrees/integrate-<seq>-<slug>`) to the epic's parentBranch tip and
   * replays every closed child branch in topological order over the children's
   * blocks-deps (tie-break by seq) — idempotent, no drift. It freezes every child
   * branch to an object id before the first merge, then per child: ff-merge that
   * commit onto the integration head; if not ff, rebase a TEMP copy
   * (`integrate-tmp/<childSeq>`, never the child's own branch) and ff-merge that.
   * On conflict: abort the rebase,
   * leave the integration branch at the last good state, flag the epic needs_human,
   * and stop — no further children attempted, no conflict markers ever committed.
   *
   * NEVER touches the repo ROOT checkout: all mutating git ops run inside the
   * integration worktree (worktreeAddReset runs from the root cwd but only writes
   * the new worktree dir + the integrate/ ref). Promotion to parentBranch stays
   * with the gated merge flow — integrate does NOT merge to main.
   *
   * Audit: ONE summary comment per run (skipped when byte-identical to the previous
   * integrate comment — rebuild-every-run makes per-child "Integrated #N" markers
   * meaningless across resets, so run-summary-only is the correct dedup unit), plus
   * an issue.integration event {epicSeq, integrated, blockedAt?} per run.
   *
   * `principal` is who asked for the integrate (POD-1344). Author stays
   * `system:integrate` (job label / dedup key); actor/onBehalfOf name the caller.
   */
  async integrate(
    id: string,
    principal: CommandPrincipal | CommandAttribution,
  ): Promise<{ ok: boolean; output: string; issue: IssueProjection }> {
    const row = await this.store.rowOrThrow(id)
    // Per-epic in-flight guard: two overlapping runs would interleave resets/rebases
    // in the SAME integration worktree. Re-entry refuses cleanly with zero repoOps.
    if (this.integratingEpics.has(row.id)) {
      return {
        ok: false,
        output: `integration already running for #${row.seq}`,
        issue: await this.store.projection(row),
      }
    }
    this.integratingEpics.add(row.id)
    try {
      return await this.integrateRun(row, principal)
    } finally {
      this.integratingEpics.delete(row.id)
    }
  }

  private async integrateRun(
    row: IssueRow,
    principal: CommandPrincipal | CommandAttribution,
  ): Promise<{ ok: boolean; output: string; issue: IssueProjection }> {
    const refuse = async (
      output: string,
    ): Promise<{ ok: boolean; output: string; issue: IssueProjection }> => ({
      ok: false,
      output,
      issue: await this.store.projection(row),
    })
    // Preconditions: the target must have children, ≥1 of them closed with a branch.
    const children = await this.store.childRows(row.id)
    if (children.length === 0) {
      return await refuse(`refusing integrate: #${row.seq} has no children`)
    }
    const closed = children.filter(
      (c): c is IssueRow & { branch: string } => this.store.isClosed(c) && !!c.branch,
    )
    if (closed.length === 0) {
      return await refuse(
        `refusing integrate: no closed child of #${row.seq} has a recorded branch (close ≥1 started child first)`,
      )
    }
    const ordered = await this.topoOrderChildren(closed)
    // One checkout owns the entire rebuild, including input refs and recovery.
    const machineId = await this.store.resolveWorktreeMachine(row.machineId, row.repoPath)
    // Branch/worktree names share the `<seq>-<slug>` stem with issue branches.
    const stem = this.store.slug(row.seq, row.title).replace(/^issue\//, '')
    const intBranch = `integrate/${stem}`
    const worktree = joinMachinePath(row.repoPath, '.worktrees', `integrate-${stem}`)
    // Freeze every mutable source ref before the first integration effect. Git
    // consumes these exact object ids below, and the receipt is minted from the
    // same snapshot, so a branch advancing during the rebuild cannot be falsely
    // attested. Nested tips are used only to bind an already-immutable child
    // receipt; the proven receipt descendants, not the mutable refs, are carried
    // into the parent proof.
    const frozenInputs: Array<{
      issue: IssueRow & { branch: string }
      approvedHeadSha: string
      provenDescendants: DescendantTip[]
    }> = []
    for (const child of ordered) {
      const tip = await this.store.d.readRepo(
        'revParseVerify',
        row.repoPath,
        {
          ref: child.branch,
        },
        machineId,
      )
      if (!tip.ok) {
        return await refuse(
          `integrate: cannot resolve descendant #${child.seq} head: ${this.gitSummary(tip.output)}`,
        )
      }
      const approvedHeadSha = tip.output.trim()
      const nested = await this.descendantsOf(child.id)
      let provenDescendants: DescendantTip[] = []
      if (nested.length > 0) {
        const nestedTips: DescendantTip[] = []
        for (const descendant of nested) {
          if (!this.store.isClosed(descendant) || !descendant.branch) {
            return await refuse(
              `integrate: cannot mint receipt: nested descendant #${descendant.seq} is not a closed branch-backed integration input`,
            )
          }
          const nestedTip = await this.store.d.readRepo(
            'revParseVerify',
            row.repoPath,
            {
              ref: descendant.branch,
            },
            machineId,
          )
          if (!nestedTip.ok) {
            return await refuse(
              `integrate: cannot resolve nested descendant #${descendant.seq} head: ${this.gitSummary(nestedTip.output)}`,
            )
          }
          nestedTips.push({ issueId: descendant.id, approvedHeadSha: nestedTip.output.trim() })
        }
        const childReceipt = await this.integrationReceipts.rootIntegrationReceipt(
          child.id,
          approvedHeadSha,
        )
        if (
          !childReceipt ||
          !integrationReceiptMatchesOrder(childReceipt, {
            issueId: child.id,
            approvedHeadSha,
            descendantManifest: nestedTips,
          })
        ) {
          return await refuse(
            `integrate: cannot mint receipt: child #${child.seq} has no current integration receipt for its exact nested descendant tips`,
          )
        }
        provenDescendants = [...childReceipt.descendants]
      }
      frozenInputs.push({ issue: child, approvedHeadSha, provenDescendants })
    }

    // Reset-or-create the integration worktree at the parentBranch tip only
    // after the complete input/provenance snapshot has succeeded.
    const st = await this.store.d.readRepo('status', worktree, undefined, machineId)
    if (!st.ok && /cannot change to .*: no such file or directory/i.test(st.output)) {
      const add = await this.store.d.repoOp(
        'worktreeAddReset',
        row.repoPath,
        {
          path: worktree,
          branch: intBranch,
          startPoint: row.parentBranch,
        },
        machineId,
      )
      if (!add.ok) return await refuse(`integrate: worktree add failed: ${add.output}`)
    } else if (!st.ok) {
      return await refuse(`integrate: cannot inspect integration worktree: ${st.output}`)
    } else {
      // Self-healing: if a previous run's conflict recovery itself failed (its
      // rebaseAbort errored), the worktree is stuck mid-rebase and checkoutReset
      // would refuse with a raw git error. A defensive abort first (result ignored
      // — "no rebase in progress" is the normal healthy outcome) un-wedges it.
      await this.store.d.repoOp('rebaseAbort', worktree, undefined, machineId)
      const reset = await this.store.d.repoOp(
        'checkoutReset',
        worktree,
        {
          branch: intBranch,
          startPoint: row.parentBranch,
        },
        machineId,
      )
      if (!reset.ok) return await refuse(`integrate: branch reset failed: ${reset.output}`)
    }

    // Replay children in order; stop at the first conflict/failure.
    const integrated: number[] = []
    let blockedAt: number | undefined
    let blockedWhy = ''
    for (const input of frozenInputs) {
      const child = input.issue
      const ff = await this.store.d.repoOp(
        'mergeFfOnly',
        worktree,
        {
          branch: input.approvedHeadSha,
        },
        machineId,
      )
      if (ff.ok) {
        integrated.push(child.seq)
        continue
      }
      // Not ff: rebase a TEMP copy of the child branch onto the integration head.
      const temp = `integrate-tmp/${child.seq}`
      const co = await this.store.d.repoOp(
        'checkoutReset',
        worktree,
        {
          branch: temp,
          startPoint: input.approvedHeadSha,
        },
        machineId,
      )
      if (!co.ok) {
        blockedAt = child.seq
        blockedWhy = this.gitSummary(co.output)
        break
      }
      const rb = await this.store.d.repoOp(
        'rebase',
        worktree,
        { parentBranch: intBranch },
        machineId,
      )
      if (!rb.ok) {
        // Conflict: abort cleanly, return to the last good integration head, drop
        // the temp ref. Never commits conflict markers (rebase stopped mid-way).
        await this.store.d.repoOp('rebaseAbort', worktree, undefined, machineId)
        await this.store.d.repoOp('checkout', worktree, { branch: intBranch }, machineId)
        await this.store.d.repoOp('branchDeleteForce', worktree, { branch: temp }, machineId)
        blockedAt = child.seq
        blockedWhy = this.gitSummary(rb.output)
        break
      }
      await this.store.d.repoOp('checkout', worktree, { branch: intBranch }, machineId)
      const mg = await this.store.d.repoOp('mergeFfOnly', worktree, { branch: temp }, machineId)
      await this.store.d.repoOp('branchDeleteForce', worktree, { branch: temp }, machineId)
      if (!mg.ok) {
        blockedAt = child.seq
        blockedWhy = this.gitSummary(mg.output)
        break
      }
      integrated.push(child.seq)
    }
    const landed = integrated.length ? integrated.map((s) => `#${s}`).join(', ') : '(none)'
    const summary =
      blockedAt == null
        ? `integrate: rebuilt '${intBranch}' from '${row.parentBranch}'; integrated ${landed}`
        : `integrate: rebuilt '${intBranch}' from '${row.parentBranch}'; integrated ${landed}; integration blocked at #${blockedAt}: ${blockedWhy}`
    // A successful git rebuild becomes admissible proof only after the exact
    // root and descendant commit tips are durably recorded. This deliberately
    // precedes comments/events: their listeners must never announce a receipt
    // that did not commit. Failed/partial rebuilds retain their existing audit
    // summary but never mint proof.
    if (blockedAt == null) {
      const rootHead = await this.store.d.readRepo(
        'revParseVerify',
        worktree,
        { ref: intBranch },
        machineId,
      )
      if (!rootHead.ok) {
        return await refuse(
          `integrate: cannot resolve rebuilt root head: ${this.gitSummary(rootHead.output)}`,
        )
      }
      const descendantTips = frozenInputs.flatMap((input): DescendantTip[] => [
        { issueId: input.issue.id, approvedHeadSha: input.approvedHeadSha },
        ...input.provenDescendants,
      ])
      try {
        await this.integrationReceipts.recordRootIntegrationReceipt({
          rootIssueId: row.id,
          approvedHeadSha: rootHead.output.trim(),
          descendants: descendantTips,
        })
      } catch (error) {
        return await refuse(`integrate: receipt persistence failed: ${this.errorSummary(error)}`)
      }
    }
    // Comment dedup: rebuild runs are idempotent, so an unchanged outcome must not
    // spam a new comment — skip when the latest integrate comment is identical.
    const prior = (await this.store.d.store.issues.listIssueComments(row.id))
      .filter((c) => c.author === 'system:integrate')
      .at(-1)
    if (prior?.body !== summary)
      await this.commentsMail().addComment(
        this.store.serverWriter,
        row.id,
        'system:integrate',
        summary,
        principal,
      )
    if (blockedAt != null) {
      await this.attention().setNeedsHuman(
        this.store.serverWriter,
        row.id,
        `integration blocked at #${blockedAt}: ${blockedWhy}`,
      )
    }
    await this.store.emitEvent('issue.integration', row.id, {
      epicSeq: row.seq,
      integrated,
      ...(blockedAt != null ? { blockedAt } : {}),
    })
    return { ok: blockedAt == null, output: summary, issue: await this.store.projection(row) }
  }

  /** Current non-deleted descendant closure. Tips from this traversal are never
   * attested directly: they only validate a matching immutable child receipt,
   * whose proven descendants are then flattened into the new root receipt. */
  private async descendantsOf(rootIssueId: IssueId): Promise<IssueRow[]> {
    // Depth first, each level by sequence, from the database (POD-6192).
    return await this.store.descendantRows(rootIssueId, { live: true })
  }

  /** Topological order over blocks-deps AMONG the given children (a dep on an issue
   *  outside the set is ignored), ties broken by seq. `X blocks-dep→ Y` means X is
   *  blocked by Y, so Y integrates first. Kahn's algorithm; any leftover (cycle —
   *  addDep prevents them, defensive only) appends in seq order. */
  private async topoOrderChildren<T extends IssueRow>(children: T[]): Promise<T[]> {
    const inSet = new Map(children.map((c) => [c.id, c]))
    const indeg = new Map(children.map((c) => [c.id, 0]))
    const dependents = new Map<IssueId, IssueId[]>() // blocker id -> ids it unblocks
    for (const c of children) {
      for (const d of await this.store.d.store.issues.listIssueDeps(c.id)) {
        if (d.type !== 'blocked-by' || !inSet.has(d.toId)) continue
        indeg.set(c.id, (indeg.get(c.id) ?? 0) + 1)
        dependents.set(d.toId, [...(dependents.get(d.toId) ?? []), c.id])
      }
    }
    const bySeq = (a: T, b: T): number => a.seq - b.seq
    const ready = children.filter((c) => indeg.get(c.id) === 0).sort(bySeq)
    const out: T[] = []
    while (ready.length) {
      const next = ready.shift() as T
      out.push(next)
      for (const depId of dependents.get(next.id) ?? []) {
        const left = (indeg.get(depId) ?? 0) - 1
        indeg.set(depId, left)
        if (left === 0) {
          ready.push(inSet.get(depId) as T)
          ready.sort(bySeq)
        }
      }
    }
    for (const c of children.sort(bySeq)) if (!out.includes(c)) out.push(c)
    return out
  }

  /** First non-empty line of a git failure, for comments/needs_human questions. */
  private gitSummary(output: string): string {
    const line = output.split('\n').find((l) => l.trim() !== '')
    return (line ?? 'git operation failed').trim().slice(0, 200)
  }

  /**
   * A THROWN failure's whole cause chain, bounded like {@link gitSummary}.
   *
   * Not `gitSummary` itself (POD-3824): that keeps the FIRST LINE, and a store
   * driver whose own message spans lines — Drizzle prints the statement, then
   * its params — would take the ` ← ` chain away with the rest, which is the
   * exact context this call site exists to keep. Folding the whitespace keeps
   * the chain on the one line a comment renders, and the same 200-character
   * bound keeps a runaway message out of an issue comment.
   */
  private errorSummary(error: unknown): string {
    return describeError(error).replace(/\s+/g, ' ').trim().slice(0, 200)
  }
}
