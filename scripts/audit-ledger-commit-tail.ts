/**
 * THE LEDGER-COMMIT TAIL AUDIT (POD-3366; POD-3328, POD-3361; spec §3.3).
 *
 * Run:
 *   bun run audit:ledger-tail           # the gate — exit 1 on any finding
 *   bun run audit:ledger-tail --json
 *   bun run audit:ledger-tail --probe   # prove every check can say YES
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS EXISTS TO STOP, STATED ONCE
 * ---------------------------------------------------------------------------
 *
 * `Ledger.commit` runs its body inside `store.transact`. When the caller already
 * has a span open that `transact` is a SAVEPOINT, and releasing a savepoint is
 * not a commit — the enclosing span can still roll back and take the rows with
 * it. So the statement AFTER `commit()` returns is on the success path of
 * something that has not necessarily succeeded, and an install placed there
 * records a fact the database may throw away.
 *
 * Thirteen of twenty-two call sites did exactly that. POD-3328 and POD-3361
 * fixed one each by hand; POD-3366 moved the remaining eleven and gave the op
 * an `apply` arm plus a shared `StagedProjection` so the right version is the
 * available one.
 *
 * NONE OF THAT STOPS THE FOURTEENTH SITE, which is why this file exists. The
 * epic's first principle is that completeness comes from the compiler and a
 * lint, never from memory, and "install after the commit returns" is not a
 * shape a type can forbid in general. So:
 *
 *   §1  THE ROSTER IS PINNED. Every `.commit({` call site in the server and the
 *       sync package is counted per file against a roster that records what each
 *       file's sites do and why. A NEW site — or a moved one — changes a count
 *       and fails this audit until somebody classifies it. It is a ratchet, not
 *       a rule of thumb: nothing here decides whether a site is correct, it
 *       decides that a human looked.
 *
 *   §2  THE ISSUE ROW MAP STAYS READ-ONLY. `IssueStore.rows` is a
 *       `ReadonlyMap`, which is what turned "do not install into the map after a
 *       commit" from a rule into a compile error — and it is the reason tsgo,
 *       not a checklist, found audit sites 6 and 7. Widening it back would
 *       silently restore the wrong shape at every one of its readers, and no
 *       test would fail. So the declaration is pinned here.
 *
 *   §3  THE OP HAS ONE SPELLING. Seven narrow ledger ports in apps/server used
 *       to restate `{ write, changes }` by hand, so adding the `apply` arm to
 *       the facade left every one of them unable to express it. They now compose
 *       from `LedgerCommitOp`. A port that hand-restates the op again would
 *       silently be unable to carry the NEXT arm, so a re-declaration is a
 *       finding.
 *
 * ---------------------------------------------------------------------------
 * EVERY CHECK CAN SAY YES — `--probe`
 * ---------------------------------------------------------------------------
 *
 * Two of the three checks below are ABSENCE claims, and an absence is exactly
 * what a broken instrument reports. `--probe` runs each check against a planted
 * fixture containing the thing it hunts and fails if the check does not find it,
 * then against a clean fixture and fails if it fires anyway. Both halves: a
 * check that fires on everything is as useless as one that fires on nothing. The
 * probe runs FIRST, always, even without the flag.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface Finding {
  /** Which obligation failed — the acceptance criterion, in one token. */
  check: string
  /** Where, as `file` or `file:line`. */
  where: string
  detail: string
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length

// ---------------------------------------------------------------------------
// 1 — the call-site roster is pinned
// ---------------------------------------------------------------------------

interface RosterEntry {
  /** How many `.commit({` sites this file holds. */
  readonly sites: number
  /** What those sites do about their post-commit work, and why it is right. */
  readonly disposition: string
}

/**
 * THE ROSTER, as POD-3361's audit left it and POD-3366 moved it.
 *
 * `sites` is a COUNT and not a line list on purpose: line numbers churn with
 * every edit above them and a roster nobody can keep green is a roster people
 * delete. A count changes only when a call site is added, removed or moved
 * between files — which is exactly when somebody should be made to think.
 */
const COMMIT_SITE_ROSTER: ReadonlyMap<string, RosterEntry> = new Map([
  [
    'apps/server/src/modules/messages/characterization-support.ts',
    {
      sites: 1,
      disposition:
        "Test support only: writes the person's last-sent time of a task for message tests whose writers have no ledger; nothing is installed after the write returns.",
    },
  ],
  [
    'apps/server/src/test-support/chat-items.ts',
    {
      sites: 1,
      disposition:
        "Test-support fixture writes a session's items through the system commit; no process projection is installed after the write returns.",
    },
  ],
  [
    'packages/sync/src/conformance/model-records.ts',
    {
      sites: 1,
      disposition:
        'Conformance fixture only: save mutates the model-record transaction fixture, whose commit boundary supplies its rollback behavior; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/store/change-log-commit.ts',
    {
      sites: 1,
      disposition:
        'The repository change-log mechanism joins an open commit or delegates the write to the ledger; no projection is owned by this facade.',
    },
  ],
  [
    'apps/server/src/live/relay.ts',
    {
      sites: 1,
      disposition:
        'The interaction insertion callback forwards a scoped write through the chosen writer and returns its result; no composition-root state is installed.',
    },
  ],
  [
    'apps/server/src/modules/workflows/records.ts',
    {
      sites: 1,
      disposition:
        'The workflow wrapper joins the existing operation scope or commits a new write; only durable records are returned.',
    },
  ],
  [
    'apps/server/src/modules/user-records/records.ts',
    {
      sites: 3,
      disposition:
        'Pin and tab-order writes persist personal records. issuePinChanged appends a durable issue event in the ambient transaction, not a process-owned install.',
    },
  ],

  [
    'apps/server/src/modules/settings/service.ts',
    {
      sites: 1,
      disposition:
        'Preference patch writes return stored settings; reactions follow the preference record’s change in the machine process, and no live state is installed here.',
    },
  ],
  [
    'apps/server/src/modules/settings/instance-record.ts',
    {
      sites: 1,
      disposition:
        'Instance preference writes join an existing change-log unit or open one. The wrapper installs nothing and returns no material.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-teardown.ts',
    {
      sites: 1,
      disposition:
        'The parked-session mail failure write changes durable delivery rows; queued-message cleanup is also a durable write. Runtime teardown follows its existing lifetime boundary.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-state/service.ts',
    {
      sites: 3,
      disposition:
        'Versioned draft persist, clear-if-text and restore-if-empty writes store the document and echo the stored draft over the live draft stream; the live draft is owned by the runtime and no process projection is installed here.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-meta-ops.ts',
    {
      sites: 1,
      disposition:
        'The direct commit clears an offer on a parked session with no resident object to mutate. Resident sessions use the repository write and baseline-fold mechanism; setOffer lives in session-column-writes.ts.',
    },
  ],

  [
    'apps/server/src/modules/chat-history/service.ts',
    {
      sites: 1,
      disposition:
        "The history result handler commits the session's stored chat-history state and returns whether the row changed; no process projection is installed on return.",
    },
  ],
  [
    'apps/server/src/modules/messages/writer.ts',
    {
      sites: 1,
      disposition:
        'The message writer is a typed ledger wrapper returning its write result; its caller owns any afterCommit delivery.',
    },
  ],
  [
    'apps/server/src/modules/machines/records.ts',
    {
      sites: 1,
      disposition:
        'Nested machine record comparisons share their commit. recordReach writes durable checkout reach in the enclosing store transaction, not a process-owned map.',
    },
  ],
  [
    'apps/server/src/modules/layout/service.ts',
    {
      sites: 2,
      disposition:
        'Set and clear write the personal layout rows and return the stored snapshot; no layout projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/mail.ts',
    {
      sites: 2,
      disposition:
        'Pull/read receipts and claim update both durable mail substrates in the write span; the tail reads the stored result and installs nothing.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/attention.ts',
    {
      sites: 3,
      disposition:
        'Subscription create/remove/enable write and read subscription rows only; no live subscription map is installed.',
    },
  ],
  [
    'apps/server/src/modules/effects/sync-write.ts',
    {
      sites: 4,
      disposition:
        'Create, command-record cancel, requestCancel and dismiss persist effect and machine-command state and return their durable result. A command-record cancel flags the effect and cancels its machine command in the ambient transaction; execution belongs to the separately claimed runner, not the commit tail.',
    },
  ],
  [
    'apps/server/src/modules/checkouts/service.ts',
    {
      sites: 1,
      disposition:
        'The scan writes its checkout diff and the derived capture in the same commit; there is no in-memory checkout copy to install.',
    },
  ],
  [
    'apps/server/src/modules/approvals/service.ts',
    {
      sites: 2,
      disposition:
        'Approval request and decision write effect rows, then append durable issue events and denial mail through the writer; no live state is installed on return. Settlement of a machine operation lives in approvals/machine-operations.ts.',
    },
  ],
  [
    'apps/server/src/modules/agent-profiles/service.ts',
    {
      sites: 3,
      disposition:
        'Three record commands persist profile create/edit/remove and return stored results; no process-owned projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/automations/service.ts',
    {
      sites: 6,
      disposition:
        'UNAFFECTED. All six read and write the database and return a value; no process-owned ' +
        'map is touched on the success path, so there is no install to defer [POD-3361 audit].',
    },
  ],
  [
    'apps/server/src/modules/funnel.ts',
    {
      sites: 1,
      disposition:
        'THE MECHANISM, not a site: `WriteFunnel.run` opens the span the others nest inside.',
    },
  ],
  [
    'apps/server/src/modules/issues/authority-arbitration.ts',
    {
      sites: 1,
      disposition:
        'UNAFFECTED. A pass-through wrapper that adds an `arbitrate` clause and installs nothing. ' +
        'It composes from `LedgerCommitOp`, so it carries a caller’s `apply` arm through.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/core.ts',
    {
      sites: 8,
      disposition:
        'Personal markers, participation, git observation, panel and repo writes, and single/batch issue persistence. Issues have no process-owned row map since POD-6158; worktree announcements defer through afterCommit, and repinning mutates only the caller-owned draft.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/crud.ts',
    {
      sites: 1,
      disposition:
        'MOVED [POD-3366 Group E, audit site 5]. The whole-map `reload()` became a staged targeted ' +
        'removal plus the in-memory cascade; `reconcileAndPublish` stays in the span because it ' +
        'appends change rows durably.',
    },
  ],
  [
    'apps/server/src/modules/memory/service.ts',
    {
      sites: 4,
      disposition:
        'Conversation discovery removals, restated-epoch deletion, indexing and metadata edits write only durable conversation/registry rows inside their commits; no in-memory conversation list or projection is installed here.',
    },
  ],
  [
    'apps/server/src/modules/sessions/interrupt-request.ts',
    {
      sites: 1,
      disposition:
        "POD-8016: a stop's create flags the cancel of the session's older open stop records inside the create's own unit of work; nothing is installed after the commit.",
    },
  ],
  [
    'apps/server/src/modules/sessions/repository.ts',
    {
      sites: 2,
      disposition:
        'Session persistence commits column writes and tracks live installs against the baseline fold so a rolled-back parent repairs only its fields. commitWithoutRow (POD-7678) commits runtime-event writes that change no session field, installs nothing and hands the committed changes to the projection listeners as the persist path does.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-kill.ts',
    {
      // POD-7681: a daemon-reported retirement adds the second durable tombstone and teardown.
      sites: 2,
      disposition:
        'MOVED [POD-3366 Group D, audit site 8; POD-7681 machine retirement]. Both irreversible runtime teardowns run in the ' +
        '`apply` arm; the broadcast and the death notification are mechanism 3.',
    },
  ],
  [
    'packages/sync/src/ledger.ts',
    {
      sites: 1,
      disposition: 'THE FACADE ITSELF: `Ledger.commit` delegating to `Authority.commit`.',
    },
  ],
  [
    'apps/server/src/api-services.ts',
    {
      sites: 1,
      disposition:
        'The effects.create helper writes an effect row only and returns its stored result; its caller owns delivery and no projection is installed.',
    },
  ],
  [
    'apps/server/src/live/effects-runner.ts',
    {
      sites: 2,
      disposition:
        'MOVED from modules/effects/runner.ts [POD-3366]: the runner and sweeper write through the ledger facade; callbacks persist effect rows and return their result without a projection install.',
    },
  ],
  [
    'apps/server/src/modules/approvals/machine-operations.ts',
    {
      sites: 2,
      disposition:
        'Approved machine-operation decisions start the effect and store its machine command in one commit; command ends settle the effect record. Both only append durable events and issue mail after the commit and install no live state.',
    },
  ],
  [
    'apps/server/src/modules/credentials/chatgpt-plan/renew-job.ts',
    {
      sites: 1,
      disposition:
        'A ChatGPT credential renewal writes the attention flag, credential event and durable notice inside its commit; no process state is installed.',
    },
  ],
  [
    'apps/server/src/modules/credentials/expiry-job.ts',
    {
      sites: 1,
      disposition:
        'Credential expiry and notice writes persist the attention flag, credential event and durable notice in one commit; no process state is installed.',
    },
  ],
  [
    'apps/server/src/modules/credentials/sign-in-attempts.ts',
    {
      sites: 1,
      disposition:
        'Sign-in cleanup commits command cancellations, session row tombstones and queued-message deletion together; the machine follower tears down from the rows and no server projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/files/upload-move-job.ts',
    {
      sites: 1,
      disposition:
        'The upload-move job commits the final claim and issue-panel artifact row; the panel feed event is deferred through afterCommit and no in-memory projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/files/upload-move.ts',
    {
      sites: 1,
      disposition:
        'Releasing uploads commits issue-panel artifact removals; job scheduling follows as a durable row write and no process projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/cloud/machines.ts',
    {
      sites: 1,
      disposition:
        'Cancelling a waiting sandbox start withdraws its rows under the workspace lock and returns the machine id; nothing is installed.',
    },
  ],
  [
    'apps/server/src/modules/cloud/return.ts',
    {
      sites: 1,
      disposition:
        'The shared system write of a returning sandbox parks or changes session rows; no process keeps a copy.',
    },
  ],
  [
    'apps/server/src/modules/cloud/sandbox-starts.ts',
    {
      sites: 2,
      disposition:
        'Failing the starts that wait for a sandbox and repeating the failed ones write session and command rows; a refusal thrown inside undoes the whole retry. Nothing is installed.',
    },
  ],
  [
    'apps/server/src/modules/sessions/daemon-lifecycle.ts',
    {
      sites: 2,
      disposition:
        "A late report of a stopped session moves the row's final state or activity time. The announcement is returned to the caller, which runs it after its own commit.",
    },
  ],
  [
    'apps/server/src/modules/sessions/login-start.ts',
    {
      sites: 1,
      disposition:
        'The shared system write that releases or fails starts waiting for a login or a setup: session and command rows only.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-run.ts',
    {
      sites: 2,
      disposition:
        'Repeating a first start that never ran, and holding a run for its login, write session and command rows; the broadcast is registered through afterCommit.',
    },
  ],
  [
    'apps/server/src/modules/housekeeping/jobs.ts',
    {
      sites: 4,
      disposition:
        'Message expiry, queued-message expiry and connect-scan jobs write their durable rows and events inside commits (the connect scan also records its run key in the outer job commit); they install no process-owned projection. The fourth, the expiry of input queued for a session, writes the queue and message rows the same way.',
    },
  ],
  [
    'apps/server/src/modules/issue-session-rows.ts',
    {
      sites: 3,
      disposition:
        'MOVED from modules/issue-session-lifecycle.ts [POD-3366]: delete and restore write session rows plus the issue plan in one commit and defer the plan broadcast through afterCommit; no live state is installed on return. The third releases input queued for stopped sessions when their issue ends: queue and message rows only.',
    },
  ],
  [
    'apps/server/src/modules/issues/branch-transfer.ts',
    {
      sites: 1,
      disposition:
        'The system writer helper commits transfer, session and command rows inside the ending transaction; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/issue-git-commands.ts',
    {
      sites: 1,
      disposition:
        'The system writer helper commits issue worktree-end fields inside the ending transaction; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/creation.ts',
    {
      sites: 2,
      disposition:
        'Issue creation commits the issue row and text revisions, then appends the durable creation event; the second commit seeds creator and owner participation rows. Both are durable rows only with no process projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/sort-keys.ts',
    {
      sites: 1,
      disposition:
        'Sort-key compaction commits the updated issue rows; no post-commit work and no projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/service/worktree-gc.ts',
    {
      sites: 1,
      disposition:
        'The worktree-GC event helper commits a durable issue event row; no post-commit work and no projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/worktree-command-end.ts',
    {
      sites: 3,
      disposition:
        'Shell removal, worktree free and worktree remove all write session and issue rows, comments and durable events inside their commits; no process-owned projection is installed after return.',
    },
  ],
  [
    'apps/server/src/modules/issues/worktree-ensure-command.ts',
    {
      sites: 1,
      disposition:
        'The worktree-ensure command commits applied issue worktree fields and session cwd columns together; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/issues/worktree-free-command.ts',
    {
      sites: 1,
      disposition:
        'The refused worktree-free record is created and settled failed inside one commit; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/machine-commands/command-status.ts',
    {
      sites: 3,
      disposition:
        'The system writer, writer-path record insert and answered-record insert persist effect and machine-command rows only; no projection is installed after return.',
    },
  ],
  [
    'apps/server/src/modules/records/session-lifecycle-record.ts',
    {
      sites: 1,
      disposition:
        'The session wish commit writes the desired lifecycle state; the machine link probe is deferred through ctx.afterCommit and no process projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/repos/register-cloned.ts',
    {
      sites: 1,
      disposition:
        'Repository registration commits the repo row and machine nudge inside the system write; no process projection is installed after return.',
    },
  ],
  [
    'apps/server/src/modules/sessions/clone-start.ts',
    {
      sites: 1,
      disposition:
        'Clone-of-start completion writes the session row, planned run and failure state inside one system commit; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/handoff/move-open.ts',
    {
      sites: 2,
      disposition:
        'Opening a handoff commits the session target, cancelled commands, repo ensure and move advance together; no post-commit projection install. The second starts a planned session on another machine, or withdraws it from a waiting sandbox: rows only, and a refusal thrown inside undoes them.',
    },
  ],
  [
    'apps/server/src/modules/sessions/handoff/move.ts',
    {
      sites: 1,
      disposition:
        'The system writer helper commits move, session and command transitions inside the ending transaction; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/lifecycle.ts',
    {
      sites: 1,
      disposition:
        'Lifecycle acknowledgement commits the session observed-revision and failure columns and returns the outcome; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/model-commands.ts',
    {
      sites: 1,
      disposition:
        'The model and effort change command commits session requested columns and returns the write kind; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/naming.ts',
    {
      sites: 1,
      disposition:
        'Agent naming commits the session agent-name row and returns the precedence outcome; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/rename-target-path.ts',
    {
      sites: 1,
      disposition:
        'Human session rename commits the session name row and returns the outcome; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/run-end.ts',
    {
      sites: 1,
      disposition:
        'Session-run end writes the session and command end rows in one commit; follow-ups are deferred through afterCommit and no live projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-column-writes.ts',
    {
      sites: 6,
      disposition:
        'Work state, concertmaster, issue attachment, offer set and clear and offer dismissal each write only their session rows; setIssue may commit participant state after attach, and no process projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-handoff-effect.ts',
    {
      sites: 1,
      disposition:
        'Cancelling a handoff effect commits the move cancellation and returns the stored effect row or refuses; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-launch-effect.ts',
    {
      sites: 1,
      disposition:
        'Spawn settlement commits the applied issue worktree end for an unreached launch and returns the outcome; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-launch-kind.ts',
    {
      sites: 1,
      disposition:
        'A pending wake cancellation commits effect cancel and wake-spawn-failed writes together and returns the durable result; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-start.ts',
    {
      sites: 1,
      disposition:
        'Session start commits the session row, ref allocation, planned run and transfer commands and credential event; issue participation follows as a separate durable write and no live session object is installed on the server (the machine follower builds from rows).',
    },
  ],
  [
    'apps/server/src/modules/sessions/session-user-state.ts',
    {
      sites: 8,
      disposition:
        'Read and unread, snooze and read/unread reset commits write only per-user session-state rows and return the stored result; no live mirror or projection is installed.',
    },
  ],
  [
    'apps/server/src/modules/sessions/stop-rows.ts',
    {
      sites: 2,
      disposition:
        'Stop and archive commits write session rows, parked commands and related durable state inside the write span; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/switch-credential.ts',
    {
      sites: 2,
      disposition:
        'Credential switch commits the session credential plan, switch event and restart or interrupt command rows together; taking a switch back commits the earlier credential, the cleared plan and its switch event together. No post-commit projection install.',
    },
  ],
  [
    'apps/server/src/modules/sessions/turn-rows.ts',
    {
      sites: 3,
      disposition:
        'Clearing snoozes for an inbox send commits the per-user snooze rows before the send writes its own message and event rows; no post-commit projection install. The two others restart a planned start and hold a run for its sandbox or login: rows only; what the waiting messages learn is sent after the commit.',
    },
  ],
  [
    'apps/server/src/modules/sessions/workspace-peek.ts',
    {
      sites: 2,
      disposition:
        'Peek settlement and creation commits write effect and machine-command rows; creation record and first leg share the enclosing transaction and no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/system-notices.ts',
    {
      sites: 1,
      disposition:
        'System notice queuing commits the message, durable event and issue-message rows in one writer commit; no post-commit projection install.',
    },
  ],
  [
    'apps/server/src/test-support/api-process-proof/seed-records.ts',
    {
      sites: 5,
      disposition:
        'Test-support API-proof fixture seeding only: each commit writes fixture sessions, issues, effects or repos; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/core-test-api-alone.ts',
    {
      sites: 2,
      disposition:
        'Test-support core-api-alone fixture seeding: commits issue suggested-stage and user-state rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/core-test-delivery.ts',
    {
      sites: 2,
      disposition:
        'Test-support delivery fixture seeding and touch: commits fixture issue, session and message rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/core-test-git-watch.ts',
    {
      sites: 3,
      disposition:
        'Test-support git-watch fixture setup: commits repo parent/default branch and repo registration rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/core-test-job-kinds.ts',
    {
      sites: 1,
      disposition:
        'Test-support job-kind fixture: commits an issue parent-branch fixture row; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/core-test-process.ts',
    {
      sites: 2,
      disposition:
        'Test-support core-process fixture setup: commits an added repo and mail-move seed rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/credential-restart-scenarios.ts',
    {
      sites: 1,
      disposition:
        'Test-support credential-restart fixture: commits the seeded live session row; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/dock-shell-scenarios.ts',
    {
      sites: 2,
      disposition:
        'Test-support dock-shell fixture: one commit seeds dock and effect rows and the injected createShell writer commits an effect row; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/effect-once-scenarios.ts',
    {
      sites: 2,
      disposition:
        'Test-support effect-once fixture seeding: commits seeded session and message rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/lifecycle-pass-scenarios.ts',
    {
      sites: 2,
      disposition:
        'Test-support lifecycle-pass fixture seeding: commits session rows with pending stop wishes; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/mail-move.ts',
    {
      sites: 1,
      disposition:
        'Test-support mail-move fixture: commits the issue or session row move; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/message-duplicate-guards.ts',
    {
      sites: 2,
      disposition:
        'Test-support message-guard fixture: commits seeded session and retract-request rows; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/message-hop.ts',
    {
      sites: 3,
      disposition:
        'Test-support message-hop fixture: commits seeded or updated session rows and a fixture message; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/message-retract-scenarios.ts',
    {
      sites: 2,
      disposition:
        'Test-support retract fixture: seeds a session row, and one commit deliberately rolls back its cancel write to prove retraction atomicity; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/message-spawn.ts',
    {
      sites: 2,
      disposition:
        'Test-support spawn fixture: commits a spawned session row inside the hand-off span and a seeded message; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/message-wake-cooldown.ts',
    {
      sites: 2,
      disposition:
        'Test-support wake-cooldown fixture: commits seeded issue and session rows and the racing fixture message; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/queued-wake.ts',
    {
      sites: 1,
      disposition:
        'Test-support queued-wake fixture: commits the seeded session row; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/send-once-scenarios.ts',
    {
      sites: 1,
      disposition:
        'Test-support send-once fixture: commits the seeded live session row; no product projection is installed.',
    },
  ],
  [
    'apps/server/src/test-support/session-move.ts',
    {
      sites: 1,
      disposition:
        'Test-support session-move fixture: commits the deleted session rows and tombstones and then flushes its follower in the helper; no product projection is installed by the commit.',
    },
  ],
  [
    'apps/server/src/test-support/session-name.ts',
    {
      sites: 1,
      disposition:
        'Test-support session-name helper: commits the rename row and then awaits follower catch-up; no product projection is installed by the commit.',
    },
  ],
])

const SCANNED_DIRS = ['apps/server/src', 'packages/sync/src'] as const

/** Every non-test `.ts` under the scanned trees, as repo-relative paths. */
function sourceFiles(dirs: readonly string[] = SCANNED_DIRS): string[] {
  const out: string[] = []
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      const child = join(abs, entry)
      if (statSync(child).isDirectory()) {
        if (entry === 'node_modules') continue
        walk(child)
        continue
      }
      if (!entry.endsWith('.ts')) continue
      if (entry.includes('.test.')) continue
      out.push(relative(ROOT, child))
    }
  }
  for (const dir of dirs) walk(join(ROOT, dir))
  return out.sort()
}

/** How many `.commit({` call sites a source text holds. */
export function commitSiteCount(source: string): number {
  return source.split('.commit({').length - 1
}

export function rosterFindings(sources: ReadonlyMap<string, string>): Finding[] {
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const [file, source] of sources) {
    const count = commitSiteCount(source)
    if (count === 0) continue
    seen.add(file)
    const entry = COMMIT_SITE_ROSTER.get(file)
    if (!entry) {
      findings.push({
        check: 'commit-site-roster',
        where: file,
        detail:
          `${count} unclassified \`.commit({\` call site(s). A ledger commit's post-commit work ` +
          'runs on the success path of a possibly-nested commit, and a released savepoint is not ' +
          'a commit. Decide what this site installs and where it belongs — the `apply` arm, a ' +
          '`StagedProjection`, or nothing — then add it to COMMIT_SITE_ROSTER in this file with ' +
          'the reason (POD-3366).',
      })
      continue
    }
    if (entry.sites !== count) {
      findings.push({
        check: 'commit-site-roster',
        where: file,
        detail:
          `the roster records ${entry.sites} \`.commit({\` site(s); the file now has ${count}. ` +
          'Classify the change and update the roster entry (POD-3366).',
      })
    }
  }
  for (const file of COMMIT_SITE_ROSTER.keys()) {
    if (seen.has(file)) continue
    findings.push({
      check: 'commit-site-roster',
      where: file,
      detail:
        'the roster records commit sites here and the file has none. Delete the stale entry so ' +
        'the roster keeps describing this checkout (POD-3366).',
    })
  }
  return findings
}

// ---------------------------------------------------------------------------
// 2 — the issue row map stays read-only
// ---------------------------------------------------------------------------

const ROW_GETTER = /get rows\(\)\s*:\s*ReadonlyMap<string, IssueRow>/

export function rowMapReadOnly(source: string, file: string): Finding[] {
  // The assistant's connection repository has an unrelated private accessor.
  source = source.replace(
    /private get rows\(\)\s*\{\s*return this\.deps\.store\.assistantConnections\s*\}/,
    (getter) => getter.replace('rows', '    '),
  )
  if (!source.includes('get rows()')) return []
  if (ROW_GETTER.test(source)) return []
  const index = source.indexOf('get rows()')
  return [
    {
      check: 'issue-rows-readonly',
      where: `${file}:${lineOf(source, index)}`,
      detail:
        '`IssueStore.rows` must stay a `ReadonlyMap<string, IssueRow>`. That is what makes ' +
        '"do not install into the map after a commit" a COMPILE error rather than a rule — it is ' +
        'how tsgo found the two lifecycle sites POD-3366 had not reached yet. Widening it back ' +
        'restores the wrong shape at every reader with no test failing. Install through ' +
        '`installRow`, which stages and waits for the outermost commit (POD-3366).',
    },
  ]
}

// ---------------------------------------------------------------------------
// 3 — the op has one spelling
// ---------------------------------------------------------------------------

/** A hand-restated `commit` op: `commit<T>(op: { write: …` rather than `LedgerCommitOp`. */
const RESTATED_OP = /commit<[A-Za-z]+>\(\s*\w+\s*:\s*\{\s*write\s*:/g

export function restatedCommitOp(source: string, file: string): Finding[] {
  const findings: Finding[] = []
  for (const match of source.matchAll(RESTATED_OP)) {
    findings.push({
      check: 'one-commit-op',
      where: `${file}:${lineOf(source, match.index)}`,
      detail:
        'this port hand-restates `Ledger.commit`’s op instead of composing from ' +
        '`LedgerCommitOp<T>`. Seven ports did that before POD-3366, and adding the `apply` arm ' +
        'left every one of them unable to express it — the first converted site failed with ' +
        '"‘apply’ does not exist in type". Use `LedgerCommitOp<T>` / ' +
        '`LedgerCommitResult<T>`, or `Omit<LedgerCommitOp<T>, ‘apply’>` to refuse the ' +
        'arm deliberately.',
    })
  }
  return findings
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export function auditLedgerCommitTail(): Finding[] {
  const sources = new Map<string, string>()
  for (const file of sourceFiles()) sources.set(file, read(file))
  const findings = rosterFindings(sources)
  for (const [file, source] of sources) {
    findings.push(...rowMapReadOnly(source, file))
    // The facade DECLARES the op; it is not a port restating it.
    if (file !== 'packages/sync/src/ledger.ts') {
      findings.push(...restatedCommitOp(source, file))
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// The probe — every check must be able to say YES and to stay quiet
// ---------------------------------------------------------------------------

function probe(): Finding[] {
  const broken: Finding[] = []
  const expectFinds = (check: string, found: Finding[], what: string): void => {
    if (found.length === 0) {
      broken.push({ check, where: '<probe>', detail: `did not find a planted ${what}` })
    }
  }
  const expectClean = (check: string, found: Finding[]): void => {
    if (found.length > 0) {
      broken.push({
        check,
        where: '<probe>',
        detail: `fired on a clean fixture: ${found[0]?.detail}`,
      })
    }
  }

  expectFinds(
    'commit-site-roster',
    rosterFindings(
      new Map([['apps/server/src/modules/planted/service.ts', 'x.commit({ write: 1 })']]),
    ),
    'commit site in an unrostered file',
  )
  expectFinds(
    'commit-site-roster',
    rosterFindings(new Map([['apps/server/src/modules/funnel.ts', '.commit({\n.commit({\n']])),
    'changed site count in a rostered file',
  )
  expectFinds(
    'commit-site-roster',
    rosterFindings(new Map([['apps/server/src/modules/funnel.ts', 'nothing here']])),
    'stale roster entry for a file with no sites',
  )
  expectClean(
    'commit-site-roster',
    rosterFindings(
      new Map([...COMMIT_SITE_ROSTER].map(([file, e]) => [file, '.commit({\n'.repeat(e.sites)])),
    ),
  )

  expectFinds(
    'issue-rows-readonly',
    rowMapReadOnly(
      '  get rows(): Map<string, IssueRow> {\n    return this.hydrated\n  }',
      '<probe>',
    ),
    'a writable rows getter',
  )
  expectClean(
    'issue-rows-readonly',
    rowMapReadOnly(
      '  get rows(): ReadonlyMap<string, IssueRow> {\n    return this.hydrated\n  }',
      '<probe>',
    ),
  )
  expectClean('issue-rows-readonly', rowMapReadOnly('no getter here at all', '<probe>'))

  expectFinds(
    'one-commit-op',
    restatedCommitOp('  commit<T>(op: { write: () => T; changes: (r: T) => S[] }): R', '<probe>'),
    'a hand-restated commit op',
  )
  expectClean('one-commit-op', restatedCommitOp('  commit<T>(op: LedgerCommitOp<T>): R', '<probe>'))
  expectClean(
    'one-commit-op',
    restatedCommitOp("  commit<T>(op: Omit<LedgerCommitOp<T>, 'apply'>): R", '<probe>'),
  )
  return broken
}

function main(): void {
  const argv = process.argv.slice(2)
  const wants = (flag: string): boolean => argv.includes(flag)

  const probeFailures = probe()
  if (probeFailures.length > 0) {
    console.error('Ledger-tail audit: THE INSTRUMENT IS BROKEN — a check cannot say YES or NO.\n')
    for (const f of probeFailures) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
    process.exit(2)
  }
  if (wants('--probe')) {
    console.log('ledger-tail audit: every check found its planted fixture and spared the clean one')
    return
  }

  const findings = auditLedgerCommitTail()
  if (wants('--json')) {
    console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2))
    if (findings.length > 0) process.exit(1)
    return
  }
  if (findings.length > 0) {
    console.error(
      `Ledger-tail audit: ${findings.length} finding(s). POD-3366's claims are:\n` +
        '  · every `.commit({` call site is classified, because a released savepoint is not a commit\n' +
        '  · `IssueStore.rows` stays a ReadonlyMap, so a map install after a commit cannot compile\n' +
        "  · `Ledger.commit`'s op has ONE spelling, so a port cannot silently lose an arm\n",
    )
    for (const f of findings) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
    process.exit(1)
  }
  const sites = [...COMMIT_SITE_ROSTER.values()].reduce((sum, e) => sum + e.sites, 0)
  console.log(
    `ledger-tail audit OK — ${sites} commit sites across ${COMMIT_SITE_ROSTER.size} files, all ` +
      'classified; the issue row map is read-only; one spelling of the op',
  )
}

if (import.meta.main) main()
