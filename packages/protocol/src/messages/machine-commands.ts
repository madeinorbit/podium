/**
 * MACHINE COMMANDS ON THE WIRE (POD-7688; ADR 15 D5; design POD-7667 section 4).
 *
 * A machine command is a piece of work the server wants done once on one machine. The server
 * stores it, hands the whole command to the daemon, and the daemon stores it, runs every step
 * itself and reports one result. Both sides keep their half in a database, so a broken link or a
 * restart of either side loses nothing and repeats nothing.
 *
 * Server to daemon:
 * - `machineCommand`: one command. `seq` is its running number on this machine; `after` is the
 *   number the daemon's mark must hold for it to be stored (the previous command handed to this
 *   machine). A command at or below the mark is a repeat; one whose `after` is not the mark is a
 *   gap, and the daemon states its mark again.
 * - `machineCommandCancel`: stop the named command. Sent again after every connect until the
 *   command has ended.
 * - `machineCommandsResume`: the server started a new epoch for this machine's history; the
 *   daemon takes the epoch and continues after `after`.
 *
 * Daemon to server:
 * - `machineCommandsReceived`: the daemon's database id, epoch and mark, after every connect and
 *   after every stored command.
 * - the `machineCommandStarted` and `machineCommandResult` reports: kinds of machine report
 *   (`machine-reports.ts`, POD-7725), stored in the daemon's database until the server says it
 *   saved them, each carrying the command's epoch.
 *
 * Both sides send these only once the other side accepted {@link CAP_MACHINE_COMMANDS_V1}.
 * `kind` is plain text on the wire on purpose: a daemon that does not know a kind still stores
 * the command and ends it as `failed` with {@link MACHINE_COMMAND_UNKNOWN_KIND}, where a closed
 * enum would make an older daemon drop the frame and stop its mark for good.
 */

import {
  AgentKind,
  Attribution,
  boundedArray,
  IssueIdField,
  RepoIdField,
  ResumeRef,
  SessionIdField,
} from '@podium/model'
import { InteractionAnsweredBy } from '@podium/model/pending-interaction'
import { z } from 'zod'
import { ApprovalChannelTarget } from './approvals'
import { DesktopBrowserSummary, DesktopPerson } from './desktop'
import {
  HandoffBindingExportInstruction,
  HandoffBindingImportInstruction,
  HandoffBindingTransfer,
} from './handoff'
import { HomeHarness, parseHomeId } from './homes'
import { RuntimeAttachmentRef, TurnReceipt } from './runtime'
import { ObservationInputOrigin } from './runtime-state'
import {
  IssueWorkFolderPlan,
  IssueWorktreeWrite,
  WORK_FOLDER_FAILURE_REASONS,
  WorkFolderFailureDetail,
} from './session-run'

/** The daemon understands machine commands: handshake capability and build-report capability. */
export const CAP_MACHINE_COMMANDS_V1 = 'machine.commands.v1' as const

/**
 * Every kind of machine command, a fixed list; new kinds are appended. `test.probe` is the one
 * kind the tests register on both sides; `session.interrupt` stops an agent's turn (POD-7675);
 * `session.park` ends a session's process for a park the server stored (POD-7756);
 * `session.run` makes a parked session run again (POD-7680, `session-run.ts`);
 * `worktree.free` removes an unused issue working copy and keeps its branch (POD-7674);
 * `file.write` saves a file from the editor (POD-8060);
 * `harness.*` install, check and remove an agent program on the machine (POD-8074, `installs.ts`);
 * `repo.clone` clones a repository onto the machine (POD-8082);
 * `folder.create`, `folder.rename`, `repo.create` are the folder picker's writes (POD-8061);
 * `machine.uninstall` removes Podium from the machine (POD-8116, `uninstall.ts`);
 * `machine.update`, `machine.channel`, `machine.stop` and `machine.set-server` run an operation
 * on the machine a person approved (POD-8076);
 * `upload.place` writes a staged shell attachment (POD-8063);
 * `login.remove` and `home.remove` remove a login file and a harness home Podium placed, and
 * `desktop.clear-sign-ins` clears a person's browser sign-ins on the machine (POD-8075);
 * `session.configure` changes a running session's model or effort, and `session.compact`
 * compacts its context now (POD-8065);
 * `worktree.ensure` makes or adopts an issue's worktree for the sessions it has (POD-8068);
 * `session.deliver` hands one queued message to the session's agent, `session.retract` pulls one
 * back before it is typed (POD-8062);
 * `home.ensure` makes the harness home a sign-in on the machine signs in to (POD-8117);
 * `session.remove` ends a deleted session's process and, for a standalone delete, retires its
 * binding (POD-8066);
 * `handoff.prepare`, `handoff.export`, `handoff.import`, `handoff.commit` and `handoff.abort` are
 * the legs of moving a session to another machine (POD-8072);
 * `chatgpt.listen` listens on the machine's loopback address for the browser's return of a
 * "sign in with ChatGPT" (POD-8189);
 * `issue.rebase`, `issue.pr` and `issue.merge` are an issue's git actions, each run whole by the
 * machine (POD-8067).
 */
export const MACHINE_COMMAND_KINDS = [
  'test.probe',
  'session.interrupt',
  'cloud.prepareSleep',
  'sandbox.restore',
  'cloud.projectSetup',
  'cloud.projectResume',
  'session.park',
  'session.run',
  'worktree.free',
  'file.write',
  'harness.install',
  'harness.check',
  'harness.back',
  'harness.pause',
  'harness.resume',
  'harness.take-settings',
  'harness.remove-changes',
  'harness.remove',
  'harness.remove-home',
  'repo.clone',
  'folder.create',
  'folder.rename',
  'repo.create',
  'machine.uninstall',
  'machine.update',
  'machine.channel',
  'machine.stop',
  'machine.set-server',
  'upload.place',
  'login.remove',
  'home.remove',
  'desktop.clear-sign-ins',
  'session.configure',
  'session.compact',
  'worktree.ensure',
  'session.deliver',
  'session.retract',
  'session.custody',
  'peek.bases',
  'peek.export',
  'peek.import',
  'peek.clean',
  'home.ensure',
  'session.remove',
  'branch.tips',
  'branch.export',
  'branch.import',
  'issue.cleanup',
  'handoff.prepare',
  'handoff.export',
  'handoff.import',
  'handoff.commit',
  'handoff.abort',
  'chatgpt.listen',
  'session.answer',
  'issue.rebase',
  'issue.pr',
  'issue.merge',
] as const
// The starting session carries setup progress. Its task links the project receipt and log.
export const ProjectHookBody = z.object({
  sessionId: SessionIdField,
  repoId: RepoIdField,
  path: z.string().min(1).max(4096),
})
export type ProjectHookBody = z.infer<typeof ProjectHookBody>
export const ProjectHookReport = z.object({
  ran: z.boolean(),
  failed: z.boolean(),
  log: z.string().max(8192),
  logPath: z
    .string()
    .max(4096)
    .regex(/^[^\r\n\0]+$/)
    .optional(),
})
export type ProjectHookReport = z.infer<typeof ProjectHookReport>

export type MachineCommandKind = (typeof MACHINE_COMMAND_KINDS)[number]

/**
 * THE BODY OF A `session.interrupt` COMMAND (POD-7675; ADR 15 D2, D5): stop the turn `turn` of
 * the session and wait up to `waitMs` for it to end. `turn` is the `turnStartedAt` of the agent
 * state the person saw; absent, the stop is for whatever turn runs. `waitMs` is sent by the
 * server so both sides use one number. The partition is the session.
 *
 * `rowId` names a message of the person who pressed Stop, by its delivery row (POD-9602): the stop
 * is for that message's work too, whatever the person's screen knew of its turn. `queued`: the
 * server still holds its row, so a machine that has not typed it withdraws it. A daemon that does
 * not know them judges by `turn` alone.
 */
export const SessionInterruptCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  turn: z.string().min(1).max(64).optional(),
  rowId: z.string().min(1).max(512).optional(),
  queued: z.boolean().optional(),
  waitMs: z
    .number()
    .int()
    .positive()
    .max(10 * 60_000),
})
export type SessionInterruptCommandBody = z.infer<typeof SessionInterruptCommandBody>

/**
 * How a `session.interrupt` command ended, as the daemon judged it with its own agent state:
 * - `already`: the named turn was over; nothing was sent to the agent (`succeeded`);
 * - `stopped`: the stop was asked for and the turn ended, the session's process is gone, or the
 *   named message was withdrawn before it was typed (`succeeded`);
 * - `refused`: the driver refused, or nothing runs; `reason` is the driver's (`failed`);
 * - `deadline`: the turn still ran when the wait ran out (`failed`).
 */
export const SESSION_INTERRUPT_RESULTS = ['already', 'stopped', 'refused', 'deadline'] as const
export type SessionInterruptResultKind = (typeof SESSION_INTERRUPT_RESULTS)[number]

export const SessionInterruptCommandResult = z.object({
  ended: z.enum(SESSION_INTERRUPT_RESULTS),
})
export type SessionInterruptCommandResult = z.infer<typeof SessionInterruptCommandResult>

/**
 * THE BODY OF A `session.park` COMMAND (POD-7756; ADR 15 D4, D5): end the session's process. The
 * server has already stored the park (the row reads `hibernated` or `exited`); the daemon stops
 * holding the session and ends its process, the durable host under `durableLabel` included. The
 * partition is the session. The command waits for an offline machine: it has no latest start.
 */
export const SessionParkCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  durableLabel: z.string().min(1).max(512),
  /** A stop frees its worktree only after the daemon has parked the session. */
  freeWorktree: z
    .object({
      issueId: z.string().min(1).max(512),
      forced: z.boolean().optional(),
      job: z.string().min(1).max(128).optional(),
      actor: z.string().min(1).max(1024).optional(),
      onBehalfOf: z.string().min(1).max(512).optional(),
      shellHeld: z.boolean().optional(),
    })
    .optional(),
  /**
   * AN ACCESS STOP (POD-7880): the person the session runs for left, or its credential was
   * withdrawn. The row still runs: the server parks it when the command ends. `for` names what
   * the stop is for, and for a credential the refusal that withdrew it (the flag's wording);
   * only the server reads it. With `afterTurn` the daemon lets the turn that
   * runs when the command starts end first, but no later than `afterTurn.by` (an ISO time);
   * without it the turn is cut. A daemon from before this part parks at once.
   */
  stop: z
    .object({
      for: z.union([
        z.object({ member: z.string().min(1).max(256) }),
        z.object({
          credential: z.string().min(1).max(256),
          refusal: z.string().min(1).max(64).optional(),
        }),
      ]),
      afterTurn: z.object({ by: z.string().min(1).max(64) }).optional(),
    })
    .optional(),
})
export type SessionParkCommandBody = z.infer<typeof SessionParkCommandBody>

/**
 * How an access stop waited before it ended the process: `turn-end`, the turn it found ended;
 * `deadline`, its `afterTurn.by` passed while the turn still ran. Absent: it did not wait.
 */
export const SESSION_STOP_WAITS = ['turn-end', 'deadline'] as const
export type SessionStopWait = (typeof SESSION_STOP_WAITS)[number]

/**
 * How a `session.park` command ended: `wasRunning` says whether the daemon ran a process of the
 * session when the command started. A session with no process and no held row is a success too.
 */
export const SessionParkCommandResult = z.object({
  wasRunning: z.boolean(),
  waited: z.enum(SESSION_STOP_WAITS).optional(),
})
export type SessionParkCommandResult = z.infer<typeof SessionParkCommandResult>

/**
 * THE BODY OF A `session.remove` COMMAND (POD-8066): the server stored the session's delete; the
 * daemon stops holding the session and ends its process, the durable host under `durableLabel`
 * included. With `retire` (a standalone delete, which no restore undoes) it also retires the
 * session's binding, at `retiredAt`; without it (an issue's delete, which a restore undoes) the
 * binding stays. Every field is read from the session's row before its tombstone. The partition
 * is the session. The command waits for an offline machine: it has no latest start.
 */
export const SessionRemoveCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  durableLabel: z.string().min(1).max(512).optional(),
  retire: z.object({ retiredAt: z.string().min(1).max(64) }).optional(),
})
export type SessionRemoveCommandBody = z.infer<typeof SessionRemoveCommandBody>

/**
 * How a `session.remove` ended: `wasRunning`, a process of the session ran when the command
 * started; `retired`, the binding was retired (always false without `retire`). A session with no
 * process and no held row is a success too.
 */
export const SessionRemoveCommandResult = z.object({
  wasRunning: z.boolean(),
  retired: z.boolean(),
})
export type SessionRemoveCommandResult = z.infer<typeof SessionRemoveCommandResult>

/**
 * How long a `session.remove` waits on the daemon for the session's process to end before it
 * ends itself `failed` `still-running`.
 */
export const SESSION_REMOVE_LIMIT_MS = 30_000

/** The most sessions a `worktree.free` body names. */
export const WORKTREE_FREE_SESSIONS_MAX = 500

/**
 * THE BODY OF A `worktree.free` COMMAND (POD-7674; ADR 15 D2, D4, D5): remove the working copy at
 * `worktreePath`, a linked worktree of the repository at `repoPath`, and keep its branch. The
 * server stores one when a closed issue's worktree has no session left in it; the daemon makes
 * every check itself and never forces. `branch` is the branch the issue records, if any. The
 * partition is the worktree path. The command waits for an offline machine: it has no latest
 * start.
 */
export const WorktreeFreeCommandBody = z.object({
  issueId: z.string().min(1).max(512),
  repoPath: z.string().min(1).max(4096),
  worktreePath: z.string().min(1).max(4096),
  branch: z.string().min(1).max(1024).optional(),
  forced: z.boolean().optional(),
  job: z.string().min(1).max(128).optional(),
  actor: z.string().min(1).max(1024).optional(),
  shellHolds: z
    .array(z.object({ sessionId: z.string().min(1).max(512), held: z.boolean() }))
    .max(WORKTREE_FREE_SESSIONS_MAX)
    .optional(),
  /**
   * The sessions whose folder is in the worktree, by the server's rows, whatever their status.
   * While one of them has a `session.run` that has not ended on the machine, the free ends
   * `skipped`: a session being started there keeps its folder.
   */
  sessionIds: z.array(z.string().min(1).max(512)).max(WORKTREE_FREE_SESSIONS_MAX),
})
export type WorktreeFreeCommandBody = z.infer<typeof WorktreeFreeCommandBody>

/**
 * THE BODY OF A `worktree.ensure` COMMAND (POD-8068): make or adopt the worktree `plan` names, by
 * the daemon's one work-folder function (POD-8176), for an issue started while it has sessions
 * already. Nobody runs; the end handler moves those sessions' folders onto the path once it
 * succeeded. `issueWorktree` is what the start wrote to the issue, for that end. The partition is
 * the worktree path, `worktree.free`'s: a free and an ensure of one folder never run side by side.
 * No latest start: it waits for its machine.
 */
export const WorktreeEnsureCommandBody = z.object({
  plan: IssueWorkFolderPlan,
  issueWorktree: IssueWorktreeWrite,
  /**
   * The issue's open sessions on the machine and their folders when the start was stored: each
   * moves onto the worktree when the command succeeded, only while it is still in that folder.
   */
  sessions: z
    .array(z.object({ id: z.string().min(1).max(512), cwd: z.string().min(1).max(4096) }))
    .max(WORKTREE_FREE_SESSIONS_MAX),
})
export type WorktreeEnsureCommandBody = z.infer<typeof WorktreeEnsureCommandBody>

/**
 * How a `worktree.ensure` ended. Succeeded: the worktree's `path` and `branch`, and whether it was
 * added (`created`) or adopted. Failed: `reason` from `WORK_FOLDER_FAILURE_REASONS` (also the
 * command's reason) and its `detail`.
 */
export const WorktreeEnsureCommandResult = z.object({
  path: z.string().max(4096).optional(),
  branch: z.string().max(4096).optional(),
  created: z.boolean().optional(),
  reason: z.enum(WORK_FOLDER_FAILURE_REASONS).optional(),
  detail: WorkFolderFailureDetail.optional(),
})
export type WorktreeEnsureCommandResult = z.infer<typeof WorktreeEnsureCommandResult>

/**
 * How a `worktree.free` command ended, as the daemon judged it on the machine:
 * - `freed`: the working copy was removed; `branch` is the branch it had, or `head` its detached
 *   HEAD, already held by another ref (`succeeded`);
 * - `gone`: the folder was not there (`succeeded`);
 * - `in-use`: a session this daemon holds runs in it; nothing was touched (`succeeded`);
 * - `kept-dirty`: it has unsaved changes, listed in `changes` (cut to fit); nothing was touched
 *   (`succeeded`);
 * - `refused`: git's primary working tree, not a linked worktree of the repository, unreadable,
 *   or a detached HEAD whose commits no other ref holds; `reason` says which (`succeeded`).
 * Every one of these is the command doing its whole job; a `failed` command is one that could
 * not run its checks at all. A command `skipped` touched nothing: a `session.run` of a session in
 * the worktree had not ended on the machine.
 */
export const WORKTREE_FREE_RESULTS = ['freed', 'gone', 'in-use', 'kept-dirty', 'refused'] as const
export type WorktreeFreeResultKind = (typeof WORKTREE_FREE_RESULTS)[number]

export const WorktreeFreeCommandResult = z.object({
  outcome: z.enum(WORKTREE_FREE_RESULTS),
  branch: z.string().max(1024).optional(),
  head: z.string().max(128).optional(),
  changes: z.array(z.string().max(4096)).max(200).optional(),
  reason: z.string().max(4096).optional(),
})
export type WorktreeFreeCommandResult = z.infer<typeof WorktreeFreeCommandResult>

/** Closed-issue cleanup: one repeat-safe run, serialized with frees and ensures of this path. */
export const WorktreeRemoveCommandBody = z.object({
  issueId: z.string().min(1).max(512),
  repoPath: z.string().min(1).max(4096),
  worktreePath: z.string().min(1).max(4096).optional(),
  branch: z.string().min(1).max(1024).optional(),
  parentBranch: z.string().min(1).max(1024),
  sessionIds: z.array(z.string().min(1).max(512)).max(WORKTREE_FREE_SESSIONS_MAX),
  closedAt: z.string().min(1).max(64),
  job: z.string().min(1).max(128).optional(),
  actor: z.string().min(1).max(1024).optional(),
})
export type WorktreeRemoveCommandBody = z.infer<typeof WorktreeRemoveCommandBody>

export const WorktreeRemoveCommandResult = z.object({
  outcome: z.enum(['removed', 'gone', 'in-use', 'kept-dirty', 'not-merged', 'detached', 'refused']),
  worktreeRemoved: z.boolean(),
  branchDeleted: z.boolean(),
  branch: z.string().max(1024).optional(),
  head: z.string().max(128).optional(),
  changes: z.array(z.string().max(4096)).max(200).optional(),
  reason: z.string().max(4096).optional(),
  truncated: z.boolean().optional(),
})
export type WorktreeRemoveCommandResult = z.infer<typeof WorktreeRemoveCommandResult>

/**
 * AN ISSUE'S GIT ACTIONS (POD-8067): rebase, pull request and merge are each one machine command
 * the machine runs whole, every git step and check its own, and reports one result. All three are
 * in the partition `repo:<machine>:<repository path>`.
 *
 * - `issue.rebase`: rebase the worktree's branch onto `parentBranch`. A conflict is left in
 *   progress for the agent to resolve.
 * - `issue.pr`: the pull request of `branch` into `parentBranch`: an existing one is found and
 *   answered, else one is created. The branch must already be on the remote; nothing is pushed.
 * - `issue.merge`: fast-forward `parentBranch` in the repository's own folder to `branch`, after
 *   a rebase when `autoRebase` and the worktree is there. The folder is never switched.
 */
export const IssueRebaseCommandBody = z.object({
  issueId: z.string().min(1).max(512),
  worktreePath: z.string().min(1).max(4096),
  parentBranch: z.string().min(1).max(1024),
})
export type IssueRebaseCommandBody = z.infer<typeof IssueRebaseCommandBody>

export const IssuePrCommandBody = z.object({
  issueId: z.string().min(1).max(512),
  worktreePath: z.string().min(1).max(4096),
  branch: z.string().min(1).max(1024),
  parentBranch: z.string().min(1).max(1024),
})
export type IssuePrCommandBody = z.infer<typeof IssuePrCommandBody>

/** A commit as a caller names it: whole, or its first 7 characters and more, in lower case. */
export const CommitNameField = z.string().regex(/^[0-9a-f]{7,64}$/)

/**
 * `expectedHead`: the commit the caller looked at (POD-9320). A branch at any other commit is
 * `head-moved` and nothing is rebased or merged. The command carries the same value as its
 * `run_if` ({@link IssueMergeRunIf}), so a daemon that does not know the field refuses the
 * command instead of merging unchecked.
 */
export const IssueMergeCommandBody = z.object({
  issueId: z.string().min(1).max(512),
  repoPath: z.string().min(1).max(4096),
  /** Absent when the worktree was freed: the merge needs only the repository and the branch. */
  worktreePath: z.string().min(1).max(4096).optional(),
  branch: z.string().min(1).max(1024),
  parentBranch: z.string().min(1).max(1024),
  autoRebase: z.boolean(),
  expectedHead: CommitNameField.optional(),
})
export type IssueMergeCommandBody = z.infer<typeof IssueMergeCommandBody>

/** The condition of a merge that names a commit: "only if you can check this". */
export const IssueMergeRunIf = z.object({ expectedHead: CommitNameField }).strict()
export type IssueMergeRunIf = z.infer<typeof IssueMergeRunIf>

/** The most bytes of git output an issue git result keeps (the last 32 KB, `truncated`). */
export const ISSUE_GIT_OUTPUT_MAX_BYTES = 32 * 1024

/**
 * What an issue git command reports, succeeded or failed. `output` is git's (or the GitHub
 * CLI's) words, cut to their last 32 KB. `head`: the rebased branch's commit, or
 * on `head-moved` the commit the branch is at. `prUrl`: the pull
 * request, `prExisted` when it was there already. `landedSha`: the commit the parent branch now
 * holds; `alreadyLanded` when the branch was in the parent before the merge. `rebased` and
 * `rebaseSkipped`: whether the merge rebased first, and why not. `currentBranch`: the branch the
 * repository's own folder is on when it is not the parent. `lockFile`: a git lock file a restart
 * check found left behind (never deleted).
 */
export const IssueGitCommandResult = z.object({
  output: z
    .string()
    .max(ISSUE_GIT_OUTPUT_MAX_BYTES * 2)
    .optional(),
  truncated: z.literal(true).optional(),
  head: z.string().max(128).optional(),
  prUrl: z.string().max(2048).optional(),
  prExisted: z.literal(true).optional(),
  landedSha: z.string().max(128).optional(),
  alreadyLanded: z.literal(true).optional(),
  rebased: z.boolean().optional(),
  rebaseSkipped: z.enum(['off', 'no-worktree', 'worktree-missing']).optional(),
  currentBranch: z.string().max(1024).optional(),
  lockFile: z.string().max(4096).optional(),
})
export type IssueGitCommandResult = z.infer<typeof IssueGitCommandResult>

/** The largest text a `file.write` command saves, in bytes of its UTF-8. */
export const FILE_WRITE_MAX_BYTES = 10 * 1024 * 1024

/** The name of a `file.write` command's one file: the text to save. */
export const FILE_WRITE_TEXT_FILE = 'text'

/**
 * THE BODY OF A `file.write` COMMAND (POD-8060): save the text of the command's file
 * {@link FILE_WRITE_TEXT_FILE} at `path`, inside `cwd`. The body holds no text: the daemon reads
 * it from the server while the command runs. For a repository root, `repoRoot` is the registered
 * repository the server matched it to, and the daemon checks the real path against it. With
 * `baseHash` (`"<mtimeMs>:<size>"` of the file the editor opened) a file that changed since is
 * not written. `size` is the text's size in bytes. The partition is the file (`file:<cwd>/<path>`):
 * two saves of one file run in order.
 */
export const FileWriteCommandBody = z.object({
  sessionId: z.string().min(1).max(512).optional(),
  cwd: z.string().min(1).max(4096),
  repoRoot: z.string().min(1).max(4096).optional(),
  path: z.string().min(1).max(4096),
  baseHash: z.string().min(1).max(128).optional(),
  size: z.number().int().nonnegative().max(FILE_WRITE_MAX_BYTES),
})
export type FileWriteCommandBody = z.infer<typeof FileWriteCommandBody>

/**
 * What a `file.write` command ends with: the file's `"<mtimeMs>:<size>"` after the save (or, on a
 * conflict, now), and on a refusal or a failed write the machine's own words in `error`.
 */
export const FileWriteCommandResult = z.object({
  baseHash: z.string().max(128).optional(),
  error: z.string().max(2000).optional(),
})
export type FileWriteCommandResult = z.infer<typeof FileWriteCommandResult>

/** The name of a `session.deliver` command's file that holds the message's text (UTF-8). */
export const SESSION_DELIVER_TEXT_FILE = 'text'

/** The most files one message carries (the send's own limit). */
export const SESSION_DELIVER_ATTACHMENTS_MAX = 20

/**
 * The name of the command file that holds the `index`th attachment of a `session.deliver` body,
 * for an attachment that is not on the machine yet (a chat upload held on the server).
 */
export const sessionDeliverUploadFile = (index: number): string => `upload-${index}`

/**
 * THE BODY OF A `session.deliver` COMMAND (POD-8062): hand the queued row `rowId` to the
 * session's delivery queue on the machine, under the row id as its turn id. The body holds no
 * text and no bytes: the daemon reads the text from the command file
 * {@link SESSION_DELIVER_TEXT_FILE} and each attachment that has no `path` from
 * {@link sessionDeliverUploadFile}(its index), into the session's upload folder. The server
 * completes the body at hand-over; until then it names the session, the row, its origin and mode.
 *
 * - `recovery`: the row was handed to a delivery queue before; the queue answers it by id and
 *   never types it twice. `held: 'durable'`: the agent program holds it durably (POD-4886).
 * - `deliveryJournal`: the `database_id` of the daemon database the row was first handed to
 *   (POD-7957).
 * - `attempts`: the row's delivery attempts before this hand-over; only the server reads it.
 *
 * The partition is the session: a delivery runs after the session's `session.run` and before a
 * later park. The command ends when the delivery queue holds the row, not when the agent reads it;
 * the queue's delivery events settle the row (`runtimeEvent`), as before.
 */
export const SessionDeliverCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  rowId: z.string().min(1).max(512),
  origin: ObservationInputOrigin,
  delivery: z.enum(['when-ready', 'interrupt', 'steer']),
  recovery: z.boolean().optional(),
  held: z.literal('durable').optional(),
  initialPrompt: z.boolean().optional(),
  setupNotice: z.string().max(4200).optional(),
  deliveryJournal: z.string().min(1).max(512).optional(),
  attempts: z.number().int().nonnegative().optional(),
  attachments: z.array(RuntimeAttachmentRef).max(SESSION_DELIVER_ATTACHMENTS_MAX).optional(),
})
export type SessionDeliverCommandBody = z.infer<typeof SessionDeliverCommandBody>

/** A driver's queue receipt, or a driverless shell's confirmed raw retry write. */
export const SessionDeliverCommandResult = z.union([
  z.object({ receipt: TurnReceipt }),
  z.object({ shellInput: z.literal('typed') }),
])
export type SessionDeliverCommandResult = z.infer<typeof SessionDeliverCommandResult>

/**
 * THE BODY OF A `session.retract` COMMAND (POD-8062): pull the row `rowId` back from the session's
 * delivery queue before it is typed. The partition is the session, so it runs after the row's own
 * `session.deliver`.
 */
export const SessionRetractCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  rowId: z.string().min(1).max(512),
})
export type SessionRetractCommandBody = z.infer<typeof SessionRetractCommandBody>

/**
 * How a `session.retract` command ended: `withdrawn`, the row will never be typed; otherwise
 * `tooLate` says how far it got (`typing`, `delivered`, `failed`).
 */
export const SessionRetractCommandResult = z.object({
  withdrawn: z.boolean(),
  tooLate: z.enum(['typing', 'delivered', 'failed']).optional(),
})
export type SessionRetractCommandResult = z.infer<typeof SessionRetractCommandResult>

/** The most rows one `session.custody` names. */
export const SESSION_CUSTODY_ROWS_MAX = 500

/**
 * THE BODY OF A `session.custody` COMMAND (POD-9031): which of the session's rows does the machine
 * hold? The partition is the session, so it runs after every earlier `session.deliver` of it: a
 * row handed over before it is in the delivery queue's answer unless the queue lost it.
 *
 * - Without `release`: the server names the open rows it handed over (`rowIds`). The daemon
 *   answers the row ids its live delivery queue holds (`held`: waiting, being typed, or typed and
 *   held by the program), and the named rows whose outcome it journaled. A named row the answer
 *   lacks was lost; the server hands it over again as a recovery.
 * - With `release` (the session's issue ended, or the row expired): the rows `rowIds` will never be
 *   handed over again. The daemon answers which of them its journal says typing started for
 *   (`started`), and forgets the journal records of every one its live queue does not hold.
 */
export const SessionCustodyCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  release: z.boolean().optional(),
  rowIds: boundedArray(z.string().min(1).max(512), SESSION_CUSTODY_ROWS_MAX).optional(),
  /** Why a release ends its rows; only the server reads it. */
  ending: z.enum(['issue-ended', 'expired']).optional(),
  /** The issue that ended, for an `issue-ended` release; only the server reads it. */
  issueId: z.string().min(1).max(512).optional(),
})
export type SessionCustodyCommandBody = z.infer<typeof SessionCustodyCommandBody>

/** What a `session.custody` answers: the rows the live delivery queue holds, and, for a release,
 *  the named rows whose typing started. */
export const SessionCustodyCommandResult = z.object({
  held: boundedArray(z.string().min(1).max(512), 10_000),
  started: boundedArray(z.string().min(1).max(512), SESSION_CUSTODY_ROWS_MAX).optional(),
})
export type SessionCustodyCommandResult = z.infer<typeof SessionCustodyCommandResult>

/** The longest driver's detail a `session.answer` result keeps. */
export const SESSION_ANSWER_DETAIL_MAX = 2_000

/**
 * THE BODY OF A `session.answer` COMMAND (POD-8064): the driver of the session applies the
 * answer `answer` to its ask `interactionId` (the driver's own id of the ask). The server creates
 * it in the transaction that claims the question row `rowId`; `answeredAt` and `answeredBy` name
 * that claim, so the command's end changes the row only while the claim is still this one.
 * `principal` is who the driver says answered; `attribution` names them on the session's
 * answer event. The answer may hold a person's text: the body is emptied when the command ends.
 * The partition is the session.
 */
export const SessionAnswerCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  interactionId: z.string().min(1).max(512),
  rowId: z.string().min(1).max(512),
  answeredAt: z.string().min(1).max(64),
  answeredBy: InteractionAnsweredBy,
  answer: z.record(z.string(), z.unknown()),
  principal: z.object({ kind: z.enum(['user', 'agent', 'system']), ref: z.string().max(512) }),
  attribution: Attribution,
})
export type SessionAnswerCommandBody = z.infer<typeof SessionAnswerCommandBody>

/**
 * How a `session.answer` command ended on the machine. A refusal is the command's reason (the
 * driver's own name: `delivery-failed`, `not-yet-supported`, `already-answered`, `expired`,
 * `unknown-interaction`, `partial-delivery`); `detail` is the driver's words, cut to
 * {@link SESSION_ANSWER_DETAIL_MAX} characters.
 */
export const SessionAnswerCommandResult = z.object({
  detail: z.string().max(SESSION_ANSWER_DETAIL_MAX).optional(),
})
export type SessionAnswerCommandResult = z.infer<typeof SessionAnswerCommandResult>

/** A GitHub repository as `owner/name`, the form `gh repo clone` takes. */
export const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u

/** The folder under a machine's home folder that holds the managed clones (`destination.managed`). */
export const MANAGED_CLONES_FOLDER = 'podium-repos'

/** One folder name: no separator, not `.` or `..`. */
const CloneFolderName = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !/[\\/]/u.test(name) && name !== '.' && name !== '..', 'one folder name')

/**
 * THE BODY OF A `repo.clone` COMMAND (POD-8082): clone `repository` onto the machine.
 *
 * - `repository`: `{ github: 'owner/name' }`, cloned with the machine's own GitHub CLI login
 *   (`gh repo clone`), or `{ originUrl }`, cloned with `git clone`. The server refuses an address
 *   that holds a password or a token before it stores the command.
 * - `destination`: `{ parentPath, name }`, the folder `<parentPath>/<name>`; or
 *   `{ managed: { name, suffix } }`, the folder `<home>/podium-repos/<name>-<suffix>`, where only
 *   the daemon knows `<home>`. The server computes `name` and `suffix` from the repository's row,
 *   so two managed clones of one repository name the same folder.
 * - `prefix`: the task prefix the registration takes, when the caller names one.
 *
 * The partition is the folder (`path:<machine>:<folder>`), or for a managed folder the repository
 * (`clone:<machine>:<repo id or origin>`). The command waits for an offline machine.
 */
export const RepoCloneCommandBody = z.object({
  machineId: z.string().min(1).max(512),
  repository: z.union([
    z.object({ github: z.string().max(512).regex(GITHUB_REPOSITORY_NAME) }),
    z.object({ originUrl: z.string().min(1).max(4096) }),
  ]),
  destination: z.union([
    z.object({ parentPath: z.string().min(1).max(4096), name: CloneFolderName }),
    z.object({
      managed: z.object({
        name: CloneFolderName,
        suffix: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[A-Za-z0-9]+$/u),
      }),
    }),
  ]),
  prefix: z
    .string()
    .regex(/^[A-Za-z]{2,5}$/u)
    .optional(),
  /** The machine is a cloud sandbox (POD-9341): clone over https, git's logins from Podium. */
  sandbox: z.literal(true).optional(),
  /** Preferred checkout of the sandbox's main folder. The task branch gets its own worktree. */
  checkoutBranch: z.string().min(1).max(4096).optional(),
})
export type RepoCloneCommandBody = z.infer<typeof RepoCloneCommandBody>

/**
 * What a `repo.clone` command ends with.
 * - `succeeded`: `path`, the clone's `originUrl` and `head` read from its own config, and
 *   `existed` when a clone of the repository was already there (nothing was cloned).
 * - `failed`: `path` where it applies; `output`, the last 32 KB of git's output (`truncated`
 *   when cut); `error`, the daemon's own words. The server adds `detail` when it could not
 *   register the clone.
 */
export const RepoCloneCommandResult = z.object({
  path: z.string().max(4096).optional(),
  originUrl: z.string().max(4096).optional(),
  head: z.string().max(128).optional(),
  existed: z.boolean().optional(),
  output: z.string().max(40_000).optional(),
  truncated: z.literal(true).optional(),
  error: z.string().max(2000).optional(),
  detail: z.string().max(2000).optional(),
})
export type RepoCloneCommandResult = z.infer<typeof RepoCloneCommandResult>
/** A shell attachment keeps the previous 10 MiB base64 limit (7.5 MiB of bytes). */
export const UPLOAD_PLACE_MAX_BYTES = (10 * 1024 * 1024 * 3) / 4
export const UPLOAD_PLACE_BYTES_FILE = 'bytes'

/**
 * Place a shell attachment on its machine. The bytes are a staged command file; the body
 * contains only metadata. `fileId` is minted once by the server, so a repeated run uses the
 * same destination. A session's uploads run in order in `upload:<session id>`.
 */
export const UploadPlaceCommandBody = z.object({
  sessionId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^/\\]+$/)
    .refine((id) => id !== '.' && id !== '..')
    .optional(),
  filename: z.string().max(4096),
  mimeType: z.string().max(256),
  size: z.number().int().nonnegative().max(UPLOAD_PLACE_MAX_BYTES),
  fileId: z.string().uuid(),
})
export type UploadPlaceCommandBody = z.infer<typeof UploadPlaceCommandBody>

/** The path is ready before the client app sends the message with this attachment. */
export const UploadPlaceCommandResult = z.object({ path: z.string().min(1).max(4096) })
export type UploadPlaceCommandResult = z.infer<typeof UploadPlaceCommandResult>

/**
 * THE BODY OF A `session.configure` COMMAND (POD-8065): change the running session's model or
 * effort, a patch (a field left out stays as it is). `notAfter` (epoch ms, creation + 60 s) is
 * the latest moment the daemon may still ask the driver: a change applied later would land on
 * another turn than the one the person chose it for, so a handler that starts after it ends
 * `failed` `too-late` without acting. The partition is the session.
 */
export const SessionConfigureCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(64).optional(),
  notAfter: z.number().int().positive(),
})
export type SessionConfigureCommandBody = z.infer<typeof SessionConfigureCommandBody>

/**
 * A granted `session.configure`: when the change bites (`immediate`, or from the `next-turn`),
 * straight from the driver holding the session, and the patch the driver granted, which the
 * server's end handler writes as the session's requested model and effort.
 */
export const SessionConfigureCommandResult = z.object({
  ok: z.literal(true),
  effective: z.enum(['immediate', 'next-turn']),
  granted: z.object({
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(64).optional(),
  }),
})
export type SessionConfigureCommandResult = z.infer<typeof SessionConfigureCommandResult>

/**
 * THE BODY OF A `session.compact` COMMAND (POD-8065): compact the session's context now, the way
 * the harness's own compaction command would. `notAfter` as for `session.configure`. A
 * `succeeded` result (`{ ok: true }`) means the driver accepted it; the compaction itself is seen
 * on the session's stream.
 */
export const SessionCompactCommandBody = z.object({
  sessionId: z.string().min(1).max(512),
  notAfter: z.number().int().positive(),
})
export type SessionCompactCommandBody = z.infer<typeof SessionCompactCommandBody>

export const SessionCompactCommandResult = z.object({ ok: z.literal(true) })
export type SessionCompactCommandResult = z.infer<typeof SessionCompactCommandResult>

/** A driver's refusal of a configure or a compact, kept on the failed command's result. */
export const SessionDriverRefusalResult = z.object({
  reason: z.string().min(1).max(64),
  detail: z.string().max(4096).optional(),
})
export type SessionDriverRefusalResult = z.infer<typeof SessionDriverRefusalResult>

/**
 * AN OPERATION ON THE MACHINE A PERSON APPROVED (POD-8076): an agent asked for it with
 * `podium approval`, its person approved it, and the decision stored the command. One kind per
 * operation, because each has its own restart rule. The daemon runs the podium binary with a
 * fixed argument list (`podium update`, `podium channel <target>`, `podium stop`,
 * `podium set-server <target>`); nothing else from the agent reaches a command line. The id is
 * `approval:<approval id>`, the partition `machine:<machine id>`: operations on the machine
 * itself run one at a time.
 */
export const MACHINE_OPERATION_KINDS = [
  'machine.update',
  'machine.channel',
  'machine.stop',
  'machine.set-server',
] as const satisfies readonly MachineCommandKind[]
export type MachineOperationKind = (typeof MACHINE_OPERATION_KINDS)[number]

/**
 * `machine.update`: `fromVersion` is the version the machine reported when the command was handed
 * over (the server's `prepare` adds it). After a restart the daemon compares its own version with
 * it: another version is an update that ran.
 */
export const MachineUpdateCommandBody = z.object({
  fromVersion: z.string().min(1).max(256).optional(),
})
export type MachineUpdateCommandBody = z.infer<typeof MachineUpdateCommandBody>

/** `machine.channel`: the update channel to switch to. */
export const MachineChannelCommandBody = z.object({ target: ApprovalChannelTarget })
export type MachineChannelCommandBody = z.infer<typeof MachineChannelCommandBody>

/** `machine.stop`: no parameters. */
export const MachineStopCommandBody = z.object({})
export type MachineStopCommandBody = z.infer<typeof MachineStopCommandBody>

/** `machine.set-server`: the server URL or join code the machine is pointed at. */
export const MachineSetServerCommandBody = z.object({ target: z.string().min(1).max(4096) })
export type MachineSetServerCommandBody = z.infer<typeof MachineSetServerCommandBody>

/** The most characters of an operation's output a result carries: its last ones. */
export const MACHINE_OPERATION_OUTPUT_MAX = 4000

/**
 * What an operation ended with: the end of what the podium binary printed (`truncated` when the
 * start was cut), its exit code (`null`: it was not waited for, or was killed), `updated` for an
 * update (exit 10: it updated; 0: it was already current), `scheduled` for a stop, which starts
 * a few seconds after the result leaves.
 */
export const MachineOperationCommandResult = z.object({
  output: z.string().max(MACHINE_OPERATION_OUTPUT_MAX),
  truncated: z.boolean().optional(),
  exitCode: z.number().int().nullable(),
  updated: z.boolean().optional(),
  scheduled: z.boolean().optional(),
})
export type MachineOperationCommandResult = z.infer<typeof MachineOperationCommandResult>

/**
 * How an operation failed, as the daemon names it: `exit-nonzero` (the result carries the
 * output and exit code), `timed-out` (it ran past the daemon's limit and was stopped),
 * `launch-failed` (a stop could not be started).
 */
export const MACHINE_OPERATION_FAILURES = ['exit-nonzero', 'timed-out', 'launch-failed'] as const

/** The largest body and the largest result, in bytes of their JSON text. */
export const MACHINE_COMMAND_JSON_MAX_BYTES = 64 * 1024

/** How many commands the server sends beyond the daemon's mark at most. */
export const MACHINE_COMMAND_SEND_WINDOW = 64

/** Every state a command can be in, on the server. The daemon uses the same words. */
export const MACHINE_COMMAND_STATES = [
  'waiting',
  'received',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'expired',
  'unknown',
] as const
export type MachineCommandState = (typeof MACHINE_COMMAND_STATES)[number]

/** The states a command ends in; nothing moves it out of one. */
export const MACHINE_COMMAND_END_STATES = [
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'expired',
  'unknown',
] as const satisfies readonly MachineCommandState[]
export type MachineCommandEndState = (typeof MACHINE_COMMAND_END_STATES)[number]

export function isMachineCommandEnded(state: MachineCommandState): state is MachineCommandEndState {
  return (MACHINE_COMMAND_END_STATES as readonly string[]).includes(state)
}

/** The end states a daemon may report. `expired` is the server's alone. */
export const MachineCommandReportedEnd = z.enum([
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'unknown',
])
export type MachineCommandReportedEnd = z.infer<typeof MachineCommandReportedEnd>

/** The reason of a command whose kind this daemon does not know. */
export const MACHINE_COMMAND_UNKNOWN_KIND = 'unknown-kind'

const Seq = z.number().int().nonnegative()
const Epoch = z.number().int().nonnegative()
const CommandId = z.string().min(1).max(512)

/** server → daemon: one command, to be stored and run once. */
export const MachineCommandMessage = z.object({
  type: z.literal('machineCommand'),
  epoch: Epoch,
  seq: Seq.min(1),
  after: Seq,
  id: CommandId,
  kind: z.string().min(1).max(128),
  partition: z.string().min(1).max(512),
  body: z.unknown(),
  runIf: z.unknown().optional(),
})
export type MachineCommandMessage = z.infer<typeof MachineCommandMessage>

/** server → daemon: stop this command; the daemon reports what happened. */
export const MachineCommandCancelMessage = z.object({
  type: z.literal('machineCommandCancel'),
  id: CommandId,
})
export type MachineCommandCancelMessage = z.infer<typeof MachineCommandCancelMessage>

/** server → daemon: a new epoch; continue numbering after `after`. */
export const MachineCommandsResumeMessage = z.object({
  type: z.literal('machineCommandsResume'),
  epoch: Epoch,
  after: Seq,
})
export type MachineCommandsResumeMessage = z.infer<typeof MachineCommandsResumeMessage>

/** daemon → server: what this daemon holds. */
export const MachineCommandsReceivedMessage = z.object({
  type: z.literal('machineCommandsReceived'),
  /** `database_id` of the daemon's database: a different one is a different history. */
  databaseId: z.string().min(1),
  epoch: Epoch,
  /** Commands received up to this number. */
  mark: Seq,
})
export type MachineCommandsReceivedMessage = z.infer<typeof MachineCommandsReceivedMessage>

/** The body of the `machineCommandStarted` report, an event: the command has started. */
export const MachineCommandStartedReport = z.object({
  /** The command's epoch, as the daemon received it. */
  epoch: Epoch,
  id: CommandId,
})
export type MachineCommandStartedReport = z.infer<typeof MachineCommandStartedReport>

/** The longest step name a running command reports (POD-8017). */
export const MACHINE_COMMAND_STAGE_MAX_CHARS = 64
/**
 * The smallest gap between two steps of one command on the wire (POD-8017): the daemon sends
 * at most one per command per gap, the newest; one that waits is replaced by a newer one.
 */
export const MACHINE_COMMAND_PROGRESS_MIN_GAP_MS = 2000

/**
 * The body of the `machineCommandProgress` report, a value keyed by the command id (POD-8017):
 * the step a running command is at ("downloading"), a name its kind declares. Only the newest
 * must arrive; the server saves it on the command's effect record as its `stage`.
 */
export const MachineCommandProgressReport = z.object({
  epoch: Epoch,
  id: CommandId,
  stage: z.string().min(1).max(MACHINE_COMMAND_STAGE_MAX_CHARS),
  /** Git's percentage within this step, for a running sandbox clone. Never raw output. */
  percent: z.number().int().min(0).max(100).optional(),
})
export type MachineCommandProgressReport = z.infer<typeof MachineCommandProgressReport>

/** The body of the `machineCommandResult` report, an event: the command has ended. */
export const MachineCommandResultReport = z.object({
  epoch: Epoch,
  id: CommandId,
  state: MachineCommandReportedEnd,
  reason: z.string().max(2000).optional(),
  result: z.unknown().optional(),
})
export type MachineCommandResultReport = z.infer<typeof MachineCommandResultReport>

/** The server-to-daemon frame types of machine commands: sent only on a live link, never queued. */
export const MACHINE_COMMAND_CONTROL_TYPES: ReadonlySet<string> = new Set([
  'machineCommand',
  'machineCommandCancel',
  'machineCommandsResume',
])

export { jsonByteLength } from './json-bytes'

/** Picker writes: the daemon resolves the parent and validates each name as one segment. */
export const FolderCreateCommandBody = z.object({
  machineId: z.string().min(1).max(512),
  parentPath: z.string().max(4096),
  name: z.string().max(4096),
})
export type FolderCreateCommandBody = z.infer<typeof FolderCreateCommandBody>
export const FolderRenameCommandBody = FolderCreateCommandBody.extend({
  currentName: z.string().max(4096),
})
export type FolderRenameCommandBody = z.infer<typeof FolderRenameCommandBody>
export const RepoCreateCommandBody = FolderCreateCommandBody
export type RepoCreateCommandBody = z.infer<typeof RepoCreateCommandBody>
export const FolderCommandResult = z.object({
  path: z.string().max(4096).optional(),
  error: z.string().max(2000).optional(),
  registered: z.boolean().optional(),
})
export type FolderCommandResult = z.infer<typeof FolderCommandResult>

/**
 * THE BODY OF A `login.remove` COMMAND (POD-8075): remove the login file propagation copied for
 * `harness` on the machine, only while the login it holds still has `fingerprint` (a hash of the
 * account id, no secret). The daemon finds the file by its own facts: the machine's own login,
 * in the account's folder, or in the Podium home where only Podium's install runs the harness.
 */
export const LoginRemoveCommandBody = z.object({
  harness: HomeHarness,
  fingerprint: z.string().min(1).max(256),
})
export type LoginRemoveCommandBody = z.infer<typeof LoginRemoveCommandBody>

/**
 * How a `login.remove` ended, when it `succeeded`: `removed`; `absent`, there was no file;
 * `changed`, the file holds another login now (someone signed in since), so it stays. All three
 * mean this credential's copy is not on the machine. A `failed` one carries `error`, the
 * daemon's words.
 */
export const LOGIN_REMOVE_OUTCOMES = ['removed', 'absent', 'changed'] as const
export const LoginRemoveCommandResult = z.object({
  outcome: z.enum(LOGIN_REMOVE_OUTCOMES).optional(),
  error: z.string().max(2000).optional(),
})
export type LoginRemoveCommandResult = z.infer<typeof LoginRemoveCommandResult>

/**
 * THE BODY OF A `home.remove` COMMAND (POD-8075): remove the Podium home `homeId`. The daemon
 * stops what runs in it and deletes the folder; `default` (the harness's own folder) is refused.
 * The vendor's sign-out is not run (the server's switch for it is off).
 */
export const HomeRemoveCommandBody = z.object({
  homeId: z.string().min(1).max(512),
})
export type HomeRemoveCommandBody = z.infer<typeof HomeRemoveCommandBody>

/** How a `home.remove` ended: `removed`, or `absent` (already gone); `error` when it failed. */
export const HOME_REMOVE_OUTCOMES = ['removed', 'absent'] as const
export const HomeRemoveCommandResult = z.object({
  outcome: z.enum(HOME_REMOVE_OUTCOMES).optional(),
  freedBytes: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
})
export type HomeRemoveCommandResult = z.infer<typeof HomeRemoveCommandResult>

/**
 * THE BODY OF A `home.ensure` COMMAND (POD-8117): make sure the Podium home `homeId`
 * (`<credentialId>:<harness>`, known when the command is created) exists, for the sign-in attempt
 * `attemptId`. A home the daemon makes carries
 * a marker naming the attempt, so a repeated command (a second delivery, a run again after a
 * restart) answers `created` the same: `true` exactly when the home's marker names THIS attempt.
 */
export const HomeEnsureCommandBody = z.object({
  attemptId: z.string().min(1).max(128),
  homeId: z
    .string()
    .min(1)
    .max(512)
    .refine((homeId) => parseHomeId(homeId) !== null, 'not the id of a credential home'),
  harness: HomeHarness,
})
export type HomeEnsureCommandBody = z.infer<typeof HomeEnsureCommandBody>

/** How a `home.ensure` ended: the home, and whether this attempt made it; `error` when it failed. */
export const HomeEnsureCommandResult = z.object({
  homeId: z.string().min(1).max(512).optional(),
  created: z.boolean().optional(),
  error: z.string().max(2000).optional(),
})
export type HomeEnsureCommandResult = z.infer<typeof HomeEnsureCommandResult>

/**
 * THE BODY OF A `chatgpt.listen` COMMAND (POD-8189; credential management §11): listen on
 * `127.0.0.1:<port>/auth/callback` for the browser's return of the sign-in attempt `attemptId`,
 * relay the one return whose `state` hashes (SHA-256, hex) to `stateHash` as an
 * `oauthLoopbackCallback`, and end once the server acknowledged it. No secret: the state itself
 * never travels to the machine. At `notAfter` (the attempt's own end, epoch milliseconds) a
 * listener that relayed nothing ends `failed` `timed-out`.
 */
export const ChatgptListenCommandBody = z.object({
  attemptId: z.string().min(1).max(128),
  port: z.number().int().min(1024).max(65_535),
  stateHash: z.string().regex(/^[0-9a-f]{64}$/),
  notAfter: z.number().int().positive(),
})
export type ChatgptListenCommandBody = z.infer<typeof ChatgptListenCommandBody>

/**
 * How a `chatgpt.listen` ended: `relayed` when the return reached the server; `message`, the
 * sentence for a person, when it could not listen. Never the code or the state.
 */
export const ChatgptListenCommandResult = z.object({
  relayed: z.literal(true).optional(),
  message: z.string().max(300).optional(),
})
export type ChatgptListenCommandResult = z.infer<typeof ChatgptListenCommandResult>

/**
 * The reasons a `chatgpt.listen` fails with: its port is taken by another program; it could not
 * listen for another cause; the attempt's end passed with no return; the machine restarted while
 * it listened.
 */
export const CHATGPT_LISTEN_REASONS = [
  'port-in-use',
  'listen-failed',
  'timed-out',
  'interrupted',
] as const
export type ChatgptListenReason = (typeof CHATGPT_LISTEN_REASONS)[number]

/** How long a `home.ensure` may run on the daemon before it ends itself `failed` `timed-out`. */
export const HOME_ENSURE_LIMIT_MS = 30_000

/**
 * THE BODY OF A `desktop.clear-sign-ins` COMMAND (POD-8075): clear the browser sign-ins of the
 * desktop home `person` (the key the server makes from the member's own id) on the machine.
 * Its result is the summary after the clear, a count, never a site's name or a cookie.
 */
export const DesktopClearSignInsCommandBody = z.object({ person: DesktopPerson })
export type DesktopClearSignInsCommandBody = z.infer<typeof DesktopClearSignInsCommandBody>
export const DesktopClearSignInsCommandResult = DesktopBrowserSummary
export type DesktopClearSignInsCommandResult = z.infer<typeof DesktopClearSignInsCommandResult>

/** How long the daemon lets one `desktop.clear-sign-ins` run before it ends it `timed-out`. */
export const DESKTOP_CLEAR_SIGN_INS_LIMIT_MS = 60_000

/**
 * A LOOK AT ANOTHER SESSION'S WORK FOLDER FROM ANOTHER MACHINE (POD-8073): `podium workspace
 * fetch` is three commands in a row, and `podium workspace clean` is one.
 *
 * - `peek.bases` on the CALLER'S machine (read only): the commits it has for `candidates` (ref
 *   names) and up to {@link PEEK_BASES_ANCESTORS} ancestors of each, at most
 *   {@link PEEK_BASES_MAX} ids in all.
 * - `peek.export` on the SOURCE machine: a snapshot commit of the work folder `cwd` (tracked and
 *   untracked files, `.gitignore` respected), bundled against the part of `basis` it has, and
 *   written as its command file `snapshot`.
 * - `peek.import` on the caller's machine: reads the file `snapshot` and makes the read-only peek
 *   worktree of this caller at this snapshot.
 * - `peek.clean` on the caller's machine: removes this caller's peeks in one repository.
 *
 * Each daemon handler ends itself after its own limit (`timed-out`).
 */
/** How many ancestors of each candidate `peek.bases` lists. */
export const PEEK_BASES_ANCESTORS = 200
/** The most commit ids one `peek.bases` answers. */
export const PEEK_BASES_MAX = 1000
/** The daemon's own limit for one `peek.bases`. */
export const PEEK_BASES_LIMIT_MS = 60_000
/** The daemon's own limit for one `peek.export` and one `peek.import`. */
export const PEEK_TRANSFER_LIMIT_MS = 10 * 60_000
/** The largest snapshot package, untracked files included. */
export const PEEK_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024

/** A git object id: SHA-1 (40 hex) or SHA-256 (64 hex). */
export const PeekSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
const Sha = PeekSha
const RefName = z.string().min(1).max(512)
const MachinePath = z.string().min(1).max(4096)

export const PeekBasesCommandBody = z.object({
  repoPath: MachinePath,
  candidates: z.array(RefName).min(1).max(8),
})
export type PeekBasesCommandBody = z.infer<typeof PeekBasesCommandBody>
export const PeekBasesCommandResult = z.object({
  have: z.array(Sha).max(PEEK_BASES_MAX),
})
export type PeekBasesCommandResult = z.infer<typeof PeekBasesCommandResult>

export const PeekExportCommandBody = z.object({
  cwd: MachinePath,
  repoPath: MachinePath,
  repoId: z.string().min(1).max(512),
  candidates: z.array(RefName).max(8),
  basis: z.array(Sha).min(1).max(PEEK_BASES_MAX),
})
export type PeekExportCommandBody = z.infer<typeof PeekExportCommandBody>
/**
 * What the export made: `bases`, the commits of `basis` the bundle was cut against (the caller
 * must have them); `snapshot`, the commit the peek checks out; the work folder's name, branch and
 * head; `dirty`, whether the snapshot holds changes over the head.
 */
export const PeekExportCommandResult = z.object({
  bases: z.array(Sha).min(1).max(PEEK_BASES_MAX),
  snapshot: Sha,
  worktreeName: z.string().min(1).max(512),
  branch: z.string().max(512),
  headSha: Sha,
  dirty: z.boolean(),
  sizeBytes: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
})
export type PeekExportCommandResult = z.infer<typeof PeekExportCommandResult>

export const PeekImportCommandBody = z.object({
  repoPath: MachinePath,
  bases: z.array(Sha).min(1).max(PEEK_BASES_MAX),
  snapshot: Sha,
  worktreeName: z.string().min(1).max(512),
  callerSessionId: z.string().min(1).max(512),
})
export type PeekImportCommandBody = z.infer<typeof PeekImportCommandBody>
export const PeekImportCommandResult = z.object({
  path: MachinePath,
  existed: z.boolean().optional(),
})
export type PeekImportCommandResult = z.infer<typeof PeekImportCommandResult>

export const PeekCleanCommandBody = z.object({
  repoPath: MachinePath,
  callerSessionId: z.string().min(1).max(512),
})
export type PeekCleanCommandBody = z.infer<typeof PeekCleanCommandBody>
export const PeekCleanCommandResult = z.object({
  removed: z.array(z.string().max(4096)).max(500),
  truncated: z.literal(true).optional(),
})
export type PeekCleanCommandResult = z.infer<typeof PeekCleanCommandResult>

/**
 * BRINGING AN ISSUE'S BRANCH TO ANOTHER MACHINE (POD-8071): three commands in a row, each created
 * by the end of the one before it. The subject is the SOURCE machine, a repository path there and
 * a commit, never a repository id (a checkout with no origin has none). No branch of the target is
 * created or moved: what arrives is objects, and the run that follows starts from the commit id.
 *
 * - `branch.tips` on the TARGET (reads only). Round 1 names `candidates` (ref names: the parent
 *   branch and the issue's branch): the tips it has for them and up to
 *   {@link BRANCH_TIPS_ANCESTORS} ancestors of each, at most {@link BRANCH_TIPS_MAX} ids. Round 2
 *   names `ask` (the source's own tips): the ones it has.
 * - `branch.export` on the SOURCE (reads only): the commits of `commit` the target lacks, cut
 *   against the part of `basis` the source has, as a git pack written as the command file
 *   `bundle`. `empty`: every wanted commit is in the basis, and no file is written. Round 1 with
 *   no basis commit left fails `no-common-base` with the source's own tips; round 2 with none left
 *   packs the whole history. Larger than {@link BRANCH_BUNDLE_MAX_BYTES}: `too-large`.
 * - `branch.import` on the TARGET: the objects of the file `bundle` into the repository (no ref is
 *   created or moved); `tip` must then exist.
 *
 * Each daemon handler ends itself after its own limit (`timed-out`): tips
 * {@link BRANCH_TIPS_LIMIT_MS}, export and import {@link BRANCH_TRANSFER_LIMIT_MS}.
 */
/** How many ancestors of each candidate `branch.tips` and a round-1 `no-common-base` list. */
export const BRANCH_TIPS_ANCESTORS = 200
/** The most commit ids one tips list holds (a result stays well under 64 KB). */
export const BRANCH_TIPS_MAX = 1000
/** The daemon's own limit for one `branch.tips`. */
export const BRANCH_TIPS_LIMIT_MS = 60_000
/** The daemon's own limit for one `branch.export` and one `branch.import`. */
export const BRANCH_TRANSFER_LIMIT_MS = 15 * 60_000
/** The largest pack a transfer carries. */
export const BRANCH_BUNDLE_MAX_BYTES = 64 * 1024 * 1024
/** The command file that carries the pack from the export to the import. */
export const BRANCH_BUNDLE_FILE = 'bundle'

/**
 * Why a leg failed, as the daemon names it. `repo-busy` and `git-locked` are POD-8176's;
 * `timed-out` is the handler's own limit; `missing-commit` is a `commit` the source cannot
 * resolve, or a `tip` the import did not make exist; `missing-base`, a commit the pack leans on
 * that the importing repository lacks.
 */
export const BRANCH_TRANSFER_REASONS = [
  'no-common-base',
  'too-large',
  'timed-out',
  'repo-busy',
  'git-locked',
  'missing-repository',
  'missing-commit',
  'missing-base',
  'tips-failed',
  'export-failed',
  'import-failed',
] as const
export type BranchTransferReason = (typeof BRANCH_TRANSFER_REASONS)[number]

const BranchSha = PeekSha
/** A ref name on the source, or a commit id (the daemon refuses one that reads as an option). */
const BranchRev = z.string().min(1).max(512)
const BranchPath = z.string().min(1).max(4096)

/**
 * WHAT A TRANSFER IS FOR, carried in every leg's body so each end handler finds it in the command
 * that ended (the ids are derived: no table). Never a secret. Daemons ignore it.
 */
export const BranchTransferFacts = z.object({
  /** `<session id>:<run number>`: one transfer of one run. */
  id: z.string().min(1).max(600),
  for: z.enum(['start', 'resume']),
  sessionId: z.string().min(1).max(512),
  issueId: z.string().min(1).max(256),
  sourceMachineId: z.string().min(1).max(256),
  sourceRepoPath: BranchPath,
  targetMachineId: z.string().min(1).max(256),
  /** The repository's path on the target (absent until a clone named it). */
  targetRepoPath: BranchPath.optional(),
  /** What the target needs: a commit id, or a ref name the export resolves on the source. */
  commit: BranchRev,
  /** Ref names both sides may share: the parent branch and the issue's branch. */
  candidates: z.array(BranchRev).min(1).max(8),
  /** A resume: the run that failed `missing-branch`, whose start the next run repeats. */
  retryOf: z.string().min(1).max(600).optional(),
  /** Each leg must reach its machine by then (a person's start); absent: it waits. */
  startByMs: z.number().int().positive().optional(),
  /**
   * The source is another member's machine (POD-9345: an agent added to a shared task): the
   * member whose machine it is. The source's legs run for them, every other leg for `member`.
   */
  sourceMember: z.string().min(1).max(256).optional(),
  member: z.string().min(1).max(256).optional(),
})
export type BranchTransferFacts = z.infer<typeof BranchTransferFacts>

/**
 * AN AGENT'S OWN BRANCH, SAVED AND BROUGHT TO ITS TASK (POD-9345; docs/design/cloud-sandboxes.md
 * 3.1): what a `branch.export` or `branch.import` of that flow is for, instead of `transfer`.
 * `base` is the commit the branch was cut from: the export counts the commits after it.
 */
export const AgentBranchFacts = z.object({
  sessionId: z.string().min(1).max(512),
  base: BranchSha.optional(),
  /** The agent's checkout: the export counts the files not committed there. */
  worktreePath: BranchPath.optional(),
  /** The tip the server has: an export that finds it answers `empty`. */
  knownTip: BranchSha.optional(),
  /** The pack holds the whole history: the task's repository lacked the base. */
  whole: z.literal(true).optional(),
})
export type AgentBranchFacts = z.infer<typeof AgentBranchFacts>

export const BranchTipsCommandBody = z.union([
  z.object({
    round: z.literal(1),
    repoPath: BranchPath,
    candidates: z.array(BranchRev).min(1).max(8),
    transfer: BranchTransferFacts,
  }),
  z.object({
    round: z.literal(2),
    repoPath: BranchPath,
    ask: z.array(BranchSha).max(BRANCH_TIPS_MAX),
    transfer: BranchTransferFacts,
  }),
])
export type BranchTipsCommandBody = z.infer<typeof BranchTipsCommandBody>
export const BranchTipsCommandResult = z.object({
  have: z.array(BranchSha).max(BRANCH_TIPS_MAX),
})
export type BranchTipsCommandResult = z.infer<typeof BranchTipsCommandResult>

export const BranchExportCommandBody = z.object({
  round: z.union([z.literal(1), z.literal(2)]),
  repoPath: BranchPath,
  commit: BranchRev,
  basis: z.array(BranchSha).max(BRANCH_TIPS_MAX),
  /** The ref names whose tips a round-1 `no-common-base` answers. */
  candidates: z.array(BranchRev).min(1).max(8),
  transfer: BranchTransferFacts.optional(),
  agentBranch: AgentBranchFacts.optional(),
})
export type BranchExportCommandBody = z.infer<typeof BranchExportCommandBody>
/**
 * What the export made: `tip`, the commit id `commit` resolved to; `empty`, nothing to carry (no
 * file). A round-1 `no-common-base` failure carries `tips`, the source's own tips and ancestors.
 */
export const BranchExportCommandResult = z.object({
  tip: BranchSha,
  empty: z.boolean(),
  sizeBytes: z.number().int().nonnegative().optional(),
  /** An agent's own branch: its commits after the base, and the files not committed. */
  commits: z.number().int().nonnegative().optional(),
  uncommitted: z.number().int().nonnegative().optional(),
})
export type BranchExportCommandResult = z.infer<typeof BranchExportCommandResult>
export const BranchExportFailure = z.object({
  tips: z.array(BranchSha).max(BRANCH_TIPS_MAX).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
  lockFile: z.string().max(4096).optional(),
})
export type BranchExportFailure = z.infer<typeof BranchExportFailure>

export const BranchImportCommandBody = z.object({
  repoPath: BranchPath,
  tip: BranchSha,
  transfer: BranchTransferFacts.optional(),
  agentBranch: AgentBranchFacts.optional(),
  /** Commits the pack leans on: a repository without them fails `missing-base`. */
  basis: z.array(BranchSha).max(BRANCH_TIPS_MAX).optional(),
  /**
   * Put the tip on this branch, too. It is made, or moved when it holds `expected` or a commit the
   * tip follows from; a branch somebody else changed or checked out is left as it is, and the tip
   * gets the first free name `<branch>-2`, `-3`, … The result names the branch.
   */
  branch: z.object({ name: BranchRev, expected: BranchSha.optional() }).optional(),
})
export type BranchImportCommandBody = z.infer<typeof BranchImportCommandBody>
export const BranchImportCommandResult = z.object({
  tip: BranchSha,
  /** The commit was there already: the file was not read. */
  existed: z.boolean().optional(),
  /** The branch the tip is on now (`branch` of the body). */
  branch: BranchRev.optional(),
})
export type BranchImportCommandResult = z.infer<typeof BranchImportCommandResult>

/**
 * SAVING A SANDBOX'S WORK, AND BRINGING IT BACK (POD-9333; docs/design/cloud-sandboxes.md 3.10).
 *
 * THE SAVE is the result of `cloud.prepareSleep`, one entry per branch, worktree or stash with
 * something in it, and one per conversation. The commits no origin has, plus ONE marked commit of
 * the files that were not committed (`wip`, its parent is `tip`), are a git pack cut against
 * `basis`, as `branch.export` writes one: the command file `work-<n>`. A conversation is the
 * harness's own files as the archive `conversation-<n>`. An entry with no `file` has nothing to
 * save: the origin has `tip`; with `unchanged`, the server has it already.
 *
 * THE RESTORE (`sandbox.restore`) runs in the new sandbox: per repository, the packs
 * are added, each branch is put at its `tip`, each worktree made at its path, and the files of
 * `wip` are laid over it, not committed, as they were.
 */
/** The most repositories, conversations and known marks a save request names. */
export const SANDBOX_SAVE_MAX = { repos: 60, conversations: 100, known: 200, entries: 80 } as const
/** The numbered files of a save: `work-1`, `conversation-1`, … */
export const SANDBOX_WORK_FILE = 'work'
export const SANDBOX_CONVERSATION_FILE = 'conversation'
/** How many left-out files an entry names; `leftOutCount` counts them all. */
export const SANDBOX_LEFT_OUT_NAMED = 10
export const SANDBOX_RESTORE_LIMIT_MS = 20 * 60_000

export const SandboxConversation = z.object({
  sessionId: z.string().min(1).max(512),
  agentKind: z.string().min(1).max(64),
  cwd: BranchPath,
  resumeValue: z.string().min(1).max(512),
})
export type SandboxConversation = z.infer<typeof SandboxConversation>

export const SandboxSaveRequest = z.object({
  /** Folders in the repositories to look at: a repository is looked at once, whole. */
  repos: z.array(BranchPath).max(SANDBOX_SAVE_MAX.repos),
  conversations: z.array(SandboxConversation).max(SANDBOX_SAVE_MAX.conversations),
  /** The marks of the saves the server holds. */
  known: z.array(z.string().max(64)).max(SANDBOX_SAVE_MAX.known),
})
export type SandboxSaveRequest = z.infer<typeof SandboxSaveRequest>

/**
 * A SANDBOX STOPS (docs/design/cloud-sandboxes.md 3.9 and 3.10): the daemon first saves what no
 * origin has, then parks its sessions, and looks again for what they wrote meanwhile. A save that
 * fails leaves the sandbox up. `save` is added at the hand-over, from the rows of that moment.
 */
export const PrepareSleepBody = z.object({
  generation: z.number().int().positive(),
  /** Present only for an idle sleep. */
  idle: z
    .object({ idleSince: z.string().datetime(), settingRevision: z.number().int().positive() })
    .optional(),
  /** The sandbox is deleted after this stop: because a person said so, or by itself. */
  end: z.enum(['asked', 'by-itself']).optional(),
  save: SandboxSaveRequest.optional(),
})
export type PrepareSleepBody = z.infer<typeof PrepareSleepBody>

const SaveFile = {
  /** The command file with it; absent: nothing to save, `unchanged`, or `problem`. */
  file: z.string().max(64).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  /** The server has this one: its mark was in `known`. */
  unchanged: z.literal(true).optional(),
  /** Why it could not be saved: the save before stays. */
  problem: z.enum(['too-large']).optional(),
  /** What the save holds, by content. */
  mark: z.string().min(1).max(64),
}

export const SavedWork = z.object({
  ...SaveFile,
  repoPath: BranchPath,
  /** The address of its origin, never with a user or password in it. */
  origin: z.string().max(2048).optional(),
  /** Absent: the branch is checked out nowhere. */
  worktreePath: BranchPath.optional(),
  /** Absent: a detached HEAD, or a stash. */
  branch: BranchRev.optional(),
  /** Null: a repository with no commit yet. */
  tip: BranchSha.nullable(),
  wip: BranchSha.optional(),
  /** `git stash list`, newest first. */
  stash: z.array(BranchSha).max(50).optional(),
  /** Commits the pack leans on. */
  basis: z.array(BranchSha).max(64),
  /** Commits no origin has, and files not committed. */
  commits: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  leftOut: z.array(z.string().max(300)).max(SANDBOX_LEFT_OUT_NAMED).optional(),
  leftOutCount: z.number().int().positive().optional(),
})
export type SavedWork = z.infer<typeof SavedWork>

export const SavedConversation = z.object({ ...SaveFile, sessionId: z.string().min(1).max(512) })
export type SavedConversation = z.infer<typeof SavedConversation>

export const SandboxSaveResult = z.object({
  work: z.array(SavedWork).max(SANDBOX_SAVE_MAX.entries),
  conversations: z.array(SavedConversation).max(SANDBOX_SAVE_MAX.conversations),
})
export type SandboxSaveResult = z.infer<typeof SandboxSaveResult>

/** What `cloud.prepareSleep` answers when it succeeded. */
export const PrepareSleepResult = z.object({ saved: SandboxSaveResult.optional() })
export type PrepareSleepResult = z.infer<typeof PrepareSleepResult>

export const RestoreWork = SavedWork.pick({
  file: true,
  worktreePath: true,
  branch: true,
  tip: true,
  wip: true,
  stash: true,
  basis: true,
}).extend({ id: z.string().min(1).max(256) })
export type RestoreWork = z.infer<typeof RestoreWork>

export const SandboxRestoreCommandBody = z.object({
  /** Absent: only conversations. */
  repo: z
    .object({
      /** The clone here, and where it was in the sandbox before. */
      path: BranchPath,
      was: BranchPath,
      /** Podium did not clone it: make it here first, from its origin if it had one. */
      make: z.object({ origin: z.string().max(2048).optional() }).optional(),
      work: z.array(RestoreWork).max(SANDBOX_SAVE_MAX.entries),
    })
    .optional(),
  conversations: z
    .array(
      z.object({
        id: z.string().min(1).max(256),
        file: z.string().max(64),
        agentKind: z.string().min(1).max(64),
      }),
    )
    .max(SANDBOX_SAVE_MAX.conversations),
})
export type SandboxRestoreCommandBody = z.infer<typeof SandboxRestoreCommandBody>

export const SANDBOX_RESTORE_REASONS = [
  'missing-base',
  'missing-commit',
  'missing-repository',
  'path-in-use',
  'repo-busy',
  'git-locked',
  'timed-out',
  'restore-failed',
] as const
export type SandboxRestoreReason = (typeof SANDBOX_RESTORE_REASONS)[number]

export const SandboxRestoreCommandResult = z.object({
  /** What came back, by id. A run after a failure leaves these as they are. */
  done: z.array(z.string().max(256)).max(2 * SANDBOX_SAVE_MAX.conversations),
  /** A branch that got another name, because the origin's clone has its name elsewhere. */
  renamed: z
    .array(z.object({ id: z.string().max(256), branch: BranchRev }))
    .max(SANDBOX_SAVE_MAX.entries)
    .optional(),
  /** The entry a failure is about. */
  failedId: z.string().max(256).optional(),
  error: z.string().max(2000).optional(),
})
export type SandboxRestoreCommandResult = z.infer<typeof SandboxRestoreCommandResult>

/**
 * MOVING A SESSION TO ANOTHER MACHINE (POD-8072): five kinds, each one leg on one side, created
 * one after another by the server's end handlers (the move record `machine_moves`). Every leg
 * names its move by `moveId`, which is also the `transferId` of the daemons' binding steps; each
 * binding step's transition id is derived from it (`adopt:<move id>:<side>-<step>`), so a leg run
 * again repeats the same transition and the binding store answers `unchanged`.
 *
 * - `handoff.prepare` on the TARGET changes nothing. Round 1: the commits the repository at
 *   `repoPath` has for `candidates` and up to {@link HANDOFF_TIPS_ANCESTORS} ancestors of each,
 *   at most {@link HANDOFF_TIPS_MAX}. Round 2: which of `ask` (the source's tips) it has. Own
 *   limit {@link HANDOFF_PREPARE_LIMIT_MS}.
 * - `handoff.export` on the SOURCE. FIRST the part of `basis` its own history has: none is
 *   `failed` `no-common-base` with its own tips, before anything is stopped or claimed. Then it
 *   stops the session's process and confirms its end (`retirement-unconfirmed` otherwise, no
 *   claim), makes the source claim, builds the package against the basis it has and writes it as
 *   the command file {@link HANDOFF_PACKAGE_FILE}. Any failure after the claim aborts that claim
 *   before the answer. Own limit {@link HANDOFF_PACKAGE_LIMIT_MS}.
 * - `handoff.import` on the TARGET: reads the package, creates (or reclaims) the worktree, makes
 *   the target claim; answers where the session lands. Own limit {@link HANDOFF_PACKAGE_LIMIT_MS}.
 * - `handoff.commit` on one side: that side's claim becomes final. Own limit
 *   {@link HANDOFF_FINISH_LIMIT_MS}.
 * - `handoff.abort` on one side: that side's claim is undone, and the worktree the import made
 *   with it; a claim that was never made is a success. Own limit {@link HANDOFF_FINISH_LIMIT_MS}.
 *
 * THE PACKAGE holds the session's conversation and the worktree's tracked AND untracked
 * contents; it rests in the server's file storage while the move is open and goes in the
 * transaction that ends the move.
 */
/** How many ancestors of each candidate a round-1 `handoff.prepare` and `no-common-base` list. */
export const HANDOFF_TIPS_ANCESTORS = 200
/** The most commit ids one list holds (a result stays well under 64 KB). */
export const HANDOFF_TIPS_MAX = 1000
/** The daemon's own limit for one `handoff.prepare`. */
export const HANDOFF_PREPARE_LIMIT_MS = 60_000
/** The daemon's own limit for one `handoff.export` and one `handoff.import`. */
export const HANDOFF_PACKAGE_LIMIT_MS = 30 * 60_000
/** The daemon's own limit for one `handoff.commit` and one `handoff.abort`. */
export const HANDOFF_FINISH_LIMIT_MS = 60_000
/** The command file that carries the package from the export to the import. */
export const HANDOFF_PACKAGE_FILE = 'package'

/**
 * Why a leg failed, as the daemon names it. `repo-busy` and `git-locked` are POD-8176's;
 * `timed-out` is the handler's own limit; `refused` is a binding step the store refused (its
 * detail says which); `export-interrupted` is an export a daemon restart cut after its claim.
 */
export const HANDOFF_REASONS = [
  'no-common-base',
  'retirement-unconfirmed',
  'package-too-large',
  'refused',
  'unsupported-harness',
  'timed-out',
  'missing-repository',
  'prepare-failed',
  'export-failed',
  'export-interrupted',
  'import-failed',
  'already-committed',
  'commit-failed',
  'abort-failed',
  'repo-busy',
  'git-locked',
  'disk-full',
] as const
export type HandoffReason = (typeof HANDOFF_REASONS)[number]

const HandoffSha = PeekSha
const HandoffRef = z.string().min(1).max(512)
const HandoffPath = z.string().min(1).max(4096)
/** A move's id (`mov_<uuid>`), which is also its binding steps' transfer id. */
export const HandoffMoveId = z.string().regex(/^mov_[0-9a-f-]{36}$/)

export const HandoffPrepareCommandBody = z.union([
  z.object({
    moveId: HandoffMoveId,
    round: z.literal(1),
    repoPath: HandoffPath,
    candidates: z.array(HandoffRef).min(1).max(8),
  }),
  z.object({
    moveId: HandoffMoveId,
    round: z.literal(2),
    repoPath: HandoffPath,
    ask: z.array(HandoffSha).max(HANDOFF_TIPS_MAX),
  }),
])
export type HandoffPrepareCommandBody = z.infer<typeof HandoffPrepareCommandBody>
export const HandoffPrepareCommandResult = z.object({
  have: z.array(HandoffSha).max(HANDOFF_TIPS_MAX),
})
export type HandoffPrepareCommandResult = z.infer<typeof HandoffPrepareCommandResult>

export const HandoffExportCommandBody = z.object({
  moveId: HandoffMoveId,
  round: z.union([z.literal(1), z.literal(2)]),
  sessionId: SessionIdField,
  /** The session's durable label, so the daemon ends the right process. */
  durableLabel: z.string().max(512).optional(),
  /** The session's folder; the exporter moves the worktree that contains it. */
  cwd: HandoffPath,
  /** The issue's worktree, when `cwd` has drifted off any worktree. */
  fallbackCwd: HandoffPath.optional(),
  agentKind: AgentKind,
  resume: ResumeRef,
  branch: HandoffRef,
  /** What the target has (its `handoff.prepare` answer). */
  basis: z.array(HandoffSha).max(HANDOFF_TIPS_MAX),
  /** The ref names whose tips a round-1 `no-common-base` answers. */
  candidates: z.array(HandoffRef).min(1).max(8),
  repoId: RepoIdField,
  title: z.string().max(1024).optional(),
  issueId: IssueIdField.optional(),
  /**
   * For a session that sits in the repository's project folder (POD-9482): the branch its work gets
   * on the target, and whether the folder is in a sandbox only this session uses. Else other
   * people's files may be in it, and only what the conversation wrote is packed.
   */
  base: z.object({ branch: HandoffRef, alone: z.boolean() }).optional(),
  binding: HandoffBindingExportInstruction,
})
export type HandoffExportCommandBody = z.infer<typeof HandoffExportCommandBody>
/** The most names of files that stayed behind, and of branches that came along, a result holds. */
export const HANDOFF_STAYED_NAMES_MAX = 5
export const HANDOFF_BRANCHES_MAX = 50
/** What an export from a project folder packed, and what it left there (POD-9482). */
export const HandoffBaseExport = z.object({
  /** It had work of its own: the target makes a worktree. Else it runs in the project folder. */
  work: z.boolean(),
  /** The branch the folder was on, when that is not the origin's default one. */
  branch: HandoffRef.optional(),
  /** How many files that are not committed stayed, and the first of their names. */
  files: z.number().int().nonnegative(),
  names: z.array(z.string().max(1024)).max(HANDOFF_STAYED_NAMES_MAX),
  /** The other branches, and stashes as branches, that came along. */
  branches: z.array(HandoffRef).max(HANDOFF_BRANCHES_MAX),
})
export type HandoffBaseExport = z.infer<typeof HandoffBaseExport>
/** What the export made: the package's worktree name and size, and the binding to carry. */
export const HandoffExportCommandResult = z.object({
  worktreeName: z.string().min(1).max(1024),
  sizeBytes: z.number().int().nonnegative(),
  base: HandoffBaseExport.optional(),
  binding: HandoffBindingTransfer,
})
export type HandoffExportCommandResult = z.infer<typeof HandoffExportCommandResult>
/** A failed export's detail: the source's own tips for a round-1 `no-common-base`. */
export const HandoffExportFailure = z.object({
  tips: z.array(HandoffSha).max(HANDOFF_TIPS_MAX).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
})
export type HandoffExportFailure = z.infer<typeof HandoffExportFailure>

export const HandoffImportCommandBody = z.object({
  moveId: HandoffMoveId,
  sessionId: SessionIdField,
  repoPath: HandoffPath,
  worktreeName: z.string().min(1).max(1024),
  /**
   * The folders of the target's other sessions, filled in at the hand-over: the import must not
   * reset a checkout one of them still uses.
   */
  occupiedWorktreePaths: z.array(HandoffPath).max(2000),
  binding: HandoffBindingImportInstruction,
})
export type HandoffImportCommandBody = z.infer<typeof HandoffImportCommandBody>
export const HandoffImportCommandResult = z.object({
  /** Where the agent resumes: the worktree root or a folder below it. */
  cwd: HandoffPath,
  /** The worktree, or the repository's project folder for a session that had no work. */
  worktreeRoot: HandoffPath,
  /** The branch of a worktree the import made under a name the server did not choose. */
  branch: HandoffRef.optional(),
  observationGeneration: z.number().int().nonnegative(),
})
export type HandoffImportCommandResult = z.infer<typeof HandoffImportCommandResult>

/** A commit or an abort of one side's claim. */
export const HandoffFinishCommandBody = z.object({
  moveId: HandoffMoveId,
  sessionId: SessionIdField,
  role: z.enum(['source', 'target']),
  fromMachineId: z.string().min(1).max(256),
  toMachineId: z.string().min(1).max(256),
})
export type HandoffFinishCommandBody = z.infer<typeof HandoffFinishCommandBody>
export const HandoffAbortCommandResult = z.object({
  /** No claim of this move was on this side: nothing was undone. */
  nothingClaimed: z.boolean(),
  /** The worktree the import made was removed. */
  worktreeRemoved: z.boolean().optional(),
})
export type HandoffAbortCommandResult = z.infer<typeof HandoffAbortCommandResult>
/** A binding step's detail when the store refused it. */
export const HandoffBindingRefusal = z.object({ refusal: z.string().max(200).optional() })

/** The transition id of one binding step of a move (`adopt:<move id>:<role>-<step>`). */
export const handoffTransitionId = (
  moveId: string,
  role: 'source' | 'target',
  step: 'claim' | 'commit' | 'abort' | 'launch' | 'rollback-launch',
): string => `adopt:${moveId}:${role}-${step}`
