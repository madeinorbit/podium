import { createLogger } from '@podium/logger'
import type { IssueProjection, SessionId } from '@podium/model'
import { firstAdminMemberId, isMachinePathWithinRoot } from '@podium/model'
import { buildAssistantMessages, parseAssistantJson } from '../../../issueAssistant'
import { resolveGitMachine } from '../../git/read'
import { type CompleteInput, type CompleteResult, complete } from '../../inference/complete'
import type { IssueStore } from './core'

/** Podium's own model call, as the machine process makes it (credential management §9). */
export type ModelCall = (input: CompleteInput) => Promise<CompleteResult>

const log = createLogger('server:issues')

/**
 * THE ISSUE ACTIVITY DIGEST — the second job the git-workflow capability was doing.
 *
 * `IssueGitWorkflowModule` owns the git side of an issue: branch/worktree lifecycle,
 * PR/merge actions, and the per-session git projection its debounce coalesces.
 * This module owns something else entirely — asking an LLM what has been
 * happening on an issue and writing its prose onto the row (`activityNotes`,
 * `blockedBy`, `dependencyNote`, and the stage SUGGESTION the user can apply or
 * dismiss).
 *
 * The seam is real rather than cosmetic, and POD-1606 cut here for that reason. The
 * cohesive-owner argument POD-1385 accepted for `workflow.ts` was about its git fields
 * (`gitCommitsBySession`/`gitTouchedBySession`, the accumulations a probe publishes).
 * `assistantTimers` was never part of that: it debounces an LLM call, not a git probe,
 * and nothing here reads or writes the git maps. Two debounces
 * over two subjects were sharing one owner because both happened to be triggered by
 * session activity, which is a trigger they have in common, not state.
 *
 * It reaches the workflow module not at all: the only port is {@link IssueStore}, the
 * single store POD-320's capabilities already compose over. `workflow.ts` keeps
 * one-line delegates so the registry, the session-wiring ports and every existing test
 * call the same method names on the same object.
 */
export class IssueAssistantDigestModule {
  /** Per-issue debounce for the digest. Not git state: it holds one pending LLM
   *  call per issue, coalescing a burst of session activity into a single refresh. */
  private assistantTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly store: IssueStore) {}

  /**
   * The last background-LLM failure's actionable text (POD-4805): a refused
   * server-AI call must say why somewhere the operator looks — the server log
   * (one warn line at the catch below) and Settings → Agents → Background model /
   * Accounts (read through the accounts hub). Undefined until the first
   * failure. Never an issue field: `refreshAssistant` stays non-throwing and
   * leaves prior state intact.
   */
  private lastAssistantError: string | undefined

  /** The last background-LLM failure's actionable text, if any has failed. */
  backgroundLastError(): string | undefined {
    return this.lastAssistantError
  }

  /** A member session did something. Debounce a digest refresh for the issue that
   *  owns its worktree — 120s after the LAST activity, not once per event. */
  async onSessionActivity(sessionId: SessionId, modelCall?: ModelCall): Promise<void> {
    if (!(await this.store.d.getSettings()).issues?.assistantEnabled) return
    const sess = await this.store.d.sessionById(sessionId)
    if (!sess) return
    // The live issues whose worktree could contain the session's folder, one
    // indexed read (POD-6192); the first on its machine that does, in repository order.
    const row = (await this.store.deps.store.issues.worktreeOwnerCandidates([sess.cwd])).find(
      (r) =>
        r.machineId === sess.machineId &&
        r.worktreePath &&
        isMachinePathWithinRoot(r.worktreePath, sess.cwd),
    )
    if (!row) return
    const prev = this.assistantTimers.get(row.id)
    if (prev) clearTimeout(prev)
    this.assistantTimers.set(
      row.id,
      setTimeout(() => {
        this.assistantTimers.delete(row.id)
        void this.refreshAssistant(row.id, modelCall).catch(() => {})
      }, 120_000),
    )
  }

  /**
   * `modelCall` is the machine process's (its credential keeper and machine transport,
   * POD-8167); absent, the call runs over HTTP credentials only, on this store.
   */
  async refreshAssistant(id: string, modelCall?: ModelCall): Promise<IssueProjection> {
    // `let`, because this draft does NOT survive the awaits below — the status/log
    // probes and the LLM completion — and is re-cut after them (POD-3375).
    let row = await this.store.draftOrThrow(id)
    if (!row.worktreePath) return await this.store.projection(row)
    const machineId =
      row.machineId ??
      (await resolveGitMachine(this.store.d.store, row.worktreePath).catch(() => undefined))
    if (machineId === undefined) return await this.store.projection(row)
    // WHOSE ROLE, WHOSE KEY (POD-469). The digest has no requesting user, so it
    // acts for the member whose settings name the background role, the first
    // admin. The same member's credential is spent below; nobody else's.
    const store = this.store.d.store
    const actor = await firstAdminMemberId(store)
    const members = (await this.store.sessionsFor(row)).map((s) => ({
      agentKind: s.agentKind,
      phase: s.agentState?.phase ?? 'shell',
      tail: '',
    }))
    const [status, history] = await Promise.all([
      this.store.d
        .readRepo('status', row.worktreePath, undefined, machineId)
        .catch(() => ({ ok: false, output: '' })),
      this.store.d
        .readRepo('log', row.worktreePath, undefined, machineId)
        .catch(() => ({ ok: false, output: '' })),
    ])
    // The repository's other live, unarchived issues, in one SQL listing.
    const scope = (await this.store.deps.store.repos.issueRepoIdResolver())(row.repoPath)
    const others = (
      scope === null
        ? []
        : await this.store.deps.store.issues.listIssueRowsWhere(
            { repo: true, live: true, unarchived: true, order: 'repo-seq' },
            { repoId: scope },
          )
    )
      .filter((r) => r.id !== row.id)
      .map((r) => ({ seq: r.seq, title: r.title, stage: r.stage, branch: r.branch }))
    const ctx = {
      issue: {
        title: row.title,
        description: row.description,
        stage: row.stage,
        branch: row.branch,
        ...(row.prUrl ? { prUrl: row.prUrl } : {}),
      },
      gitStatus: status.output,
      gitLog: history.output,
      members,
      otherIssues: others,
    }
    let result = null as ReturnType<typeof parseAssistantJson>
    try {
      // Podium's own model call (credential management §9): the background
      // role names the credential, the resolver decides whether the actor may
      // use it, and nobody else's key or login is ever spent.
      const input = {
        role: 'background' as const,
        messages: buildAssistantMessages(ctx),
        actingUserId: actor,
      }
      const resp = modelCall ? await modelCall(input) : await complete({ store }, input)
      result = parseAssistantJson(resp.text)
    } catch (err) {
      // A refused server-AI call must not vanish (POD-4805): one warn line
      // with the backend's error text, plus the last-error slot Settings
      // reads. The digest itself still returns the issue untouched.
      log.warn('background LLM call failed', { err })
      this.lastAssistantError = err instanceof Error ? err.message : String(err)
      result = null
    }
    /**
     * RE-DRAFT: THE DIGEST'S AWAITS ARE THE LONGEST IN THE MODULE [POD-3375].
     *
     * A draft is a copy pinned to the revision it was cut from and may not span a
     * write to its own row (`IssueRegistry`, spec §3.6 (b)). Everything above this
     * line is evidence-gathering — two `repoOp` round trips and one LLM completion,
     * neither of which touches the issue row — but both suspend, and once the store
     * is async that suspension is a point where another request commits this row.
     * The draft cut at the top would then persist a copy that predates that write:
     * every field this method does not set reverts, and the stale pin makes
     * `upsertIssue`'s expectedRevision precondition refuse the write outright.
     *
     * So the digest fields are applied to a draft cut AFTER the last await. The
     * reads above (`row.title`, `row.stage`, …) stay on the older copy deliberately:
     * they are the prompt's snapshot of the issue as it was when the probes ran, and
     * re-reading them here would describe an issue the model never saw.
     *
     * Placed before the `!result` return so the early exit also reports the current
     * row rather than a wire built from a spent draft.
     */
    row = await this.store.draftOrThrow(id)
    if (!result) return await this.store.projection(row) // leave prior state intact on any LLM/parse failure
    const previousState = await this.store.deps.store.issues.panel.state(row.id)
    const state = {
      id: row.id,
      text: result.activityNotes || previousState?.text || '',
      updatedAt: this.store.now(),
    }
    row.blockedBy = result.blockedBy
    row.dependencyNote = result.dependencyNote || null
    // Trust the model's stage when valid and different from current; else clear the suggestion.
    const digestStage = result.suggestedStage
    row.suggestedStage = digestStage && digestStage !== row.stage ? digestStage : null
    row.suggestedReason = row.suggestedStage ? result.suggestedReason : null
    return await this.store.persistWith(this.store.serverWriter, row, async (scope) => {
      await this.store.deps.store.issues.panel.save(scope, 'issuePanelState', state)
    })
  }
}
