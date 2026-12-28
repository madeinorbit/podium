/**
 * AN ISSUE'S GIT ACTIONS ARE MACHINE COMMANDS (POD-8067; ADR 15 D2, D5).
 *
 * Rebase, pull request and merge are each ONE command the issue's machine runs whole
 * (`apps/daemon/src/machine-commands/issue-git.ts`): `issue.rebase`, `issue.pr`, `issue.merge`,
 * whose effect records keep the kinds' old names. A person (or an agent, through
 * `issues.action`) asks with `effects.create`; the request is read from rows and written in one
 * unit of work, in any process.
 *
 * - WHO MAY: the issue's write scope, as the issue command `action` checks it, at creation.
 *   Nothing is checked again at the hand-over (`recheck` is not set): today's rule, kept.
 * - AN OUTSIDE ASSISTANT may ask for a merge, and for nothing else here (POD-9320): its
 *   connection's guard decides `merge` on the task at creation, the record names the connection,
 *   and it is asked again at the hand-over, so a merge that waited for its machine is not sent for
 *   an assistant revoked or paused meanwhile.
 * - ONLY IF THE BRANCH IS STILL AT A COMMIT: a merge may name the commit the caller looked at
 *   (`expectedHead`). The machine checks it, holding the repository's lock. The command's `run_if`
 *   says so too, which a daemon that cannot check refuses.
 * - PARTITION `repo:<machine>:<repository path>`: two git actions of one repository move the
 *   same refs, so they run one after the other; other git work of the repository is kept apart
 *   by the daemon's repository lock.
 * - TIME: each waits at most ten minutes for its machine (`startBy`): a merge asked while the
 *   machine is away must not run hours later, after the asker released its merge lock. Once the
 *   machine has it nothing on the server ends it. Cancel: before it starts.
 * - THE REQUEST: an issue already stamped as landed is answered without a machine (and its close
 *   is asked for again when it is still open). A rebase and a pull request need the worktree; a
 *   merge needs only the repository and the branch, so it works with a freed worktree (it then
 *   does not rebase first).
 * - THE ENDS, in the transaction that ended the command, database only, never a throw for what
 *   can be expected: a pull request's URL is written on the issue; a merge that succeeded stamps
 *   `landedAt` / `landedSha` (a guarded issue write that needs no session's turn) and schedules
 *   the job that closes the issue (`finish-landing-job.ts`). The close writes session rows and
 *   announces itself, which an ending transaction may not.
 */
import {
  AssistantConnectionId,
  asIssueId,
  type EffectTarget,
  type IssueId,
  type MachineId,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { issueMergeStatus, issuePrStatus, issueRebaseStatus } from '@podium/protocol/command-status'
import {
  CommitNameField,
  IssueGitCommandResult,
  IssueMergeCommandBody,
  type IssueMergeRunIf,
  IssuePrCommandBody,
  IssueRebaseCommandBody,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { asSystemWrite } from '../../plain-command-scope'
import type { IssueRow, SessionStore } from '../../store'
import type { WorktreeEndWrite } from '../../store/issues'
import { CONNECTION_MERGE } from '../assistant-connections/guard'
import { connectionAtHandOver } from '../assistant-connections/hand-over-check'
import {
  type CommandEndedContext,
  type CommandRequestContext,
  type CommandStatusRequest,
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
  PrepareRefusal,
  type RequestAnswered,
  type RequestedCommand,
} from '../machine-commands'
import type { IssueCaller } from './command-ctx'
import { awaitsLandingClose, scheduleFinishLanding } from './finish-landing-job'
import { type AnyIssueCommandDef, issueRegistry } from './registry'
import { issueTarget } from './sync-write'

export type IssueGitAction = 'merge' | 'rebase' | 'pr'

/** The machine command (and effect record) kind of each git action. */
export const ISSUE_GIT_KIND = {
  merge: 'issue.merge',
  rebase: 'issue.rebase',
  pr: 'issue.pr',
} as const satisfies Readonly<Record<IssueGitAction, MachineCommandKind>>

/** How long a git action waits for its machine to take it. */
export const ISSUE_GIT_START_BY_MS = 10 * 60 * 1000

/** What a person reads when a rebase or a pull request has no worktree to run in. */
export const NO_WORKTREE_TEXT = 'the worktree is not there; resume a session first'

/** The partition of an issue's git actions: its repository on its machine. */
export const issueGitPartition = (machineId: MachineId, repoPath: string): string =>
  `repo:${machineId}:${repoPath}`

/** The client's input: the issue is the target, so there is nothing else. */
const NoInput = z.object({}).strict()

/** A merge's: the commit the caller looked at, when the branch must still be there. */
const MergeInput = z.object({ expectedHead: CommitNameField.optional() }).strict()
export type IssueMergeInput = z.infer<typeof MergeInput>

/** The body as the server stores it: the machine's, and the assistant that asked, if one did. */
const StoredMergeBody = IssueMergeCommandBody.extend({
  connection: AssistantConnectionId.optional(),
})
type StoredMergeBody = z.infer<typeof StoredMergeBody>

function actionDef(): AnyIssueCommandDef {
  const def = (issueRegistry.defs as Record<string, AnyIssueCommandDef>).action
  if (def === undefined) throw new Error('issue git commands: no issue command named action')
  return def
}

/** The issue command `action`'s own scope check, on the record's issue. */
async function allowed(
  target: EffectTarget,
  principal: CommandPrincipal,
  context: CommandRequestContext,
) {
  if (principal.kind === 'system' || target.kind !== 'issue') return undefined
  const caller: IssueCaller = { capability: principal.capability, principal }
  return await issueTarget(context.services, actionDef(), { id: target.id }, caller)
}

/** The same for a merge, which a connection's guard knows under a name of its own. */
async function mayMerge(
  target: EffectTarget,
  principal: CommandPrincipal,
  context: CommandRequestContext,
) {
  if (principal.kind !== 'connection') return await allowed(target, principal, context)
  if (target.kind !== 'issue') return undefined
  const caller: IssueCaller = { capability: principal.capability, principal }
  const input = { id: target.id }
  return await issueTarget(context.services, actionDef(), input, caller, CONNECTION_MERGE)
}

const conflict = (message: string): SyncSubmitRefusal => ({ kind: 'conflict', message })

type Planned<Body> = RequestedCommand<Body> | RequestAnswered | SyncSubmitRefusal

/** The issue and its machine, or why no git action can run on it. */
async function startedIssue(
  store: SessionStore,
  target: EffectTarget,
): Promise<{ readonly issue: IssueRow; readonly machineId: MachineId } | SyncSubmitRefusal> {
  const issue = await store.issues.getIssue(asIssueId(target.id))
  if (!issue || issue.deletedAt) return { kind: 'target-not-found', message: 'unknown issue' }
  if (!issue.branch) return conflict('issue not started')
  if (!issue.machineId) return conflict('The issue records no machine for its repository.')
  return { issue, machineId: issue.machineId }
}

/** The worktree a rebase or a pull request runs in, or the refusal. */
const worktreeOf = (issue: IssueRow): string | SyncSubmitRefusal =>
  issue.worktreePath && !issue.worktreePendingSince
    ? issue.worktreePath
    : conflict(NO_WORKTREE_TEXT)

const isRefusal = (value: unknown): value is SyncSubmitRefusal =>
  typeof value === 'object' && value !== null && 'kind' in value

const request = <Body>(
  build: (store: SessionStore, target: EffectTarget, now: number) => Promise<Planned<Body>>,
): CommandStatusRequest<Body, Record<string, never>> => ({
  input: NoInput as z.ZodType<Record<string, never>, z.ZodTypeDef, unknown>,
  allowed,
  build: async (_input, target, _principal, context) =>
    await build(context.store, target, context.now),
})

const about = (body: { issueId: string }): EffectTarget => ({ kind: 'issue', id: body.issueId })

defineCommandKind<IssueRebaseCommandBody>({
  kind: ISSUE_GIT_KIND.rebase,
  schema: IssueRebaseCommandBody,
  status: {
    view: issueRebaseStatus,
    about,
    supersede: true,
    request: request<IssueRebaseCommandBody>(async (store, target, now) => {
      const started = await startedIssue(store, target)
      if (isRefusal(started)) return started
      const worktreePath = worktreeOf(started.issue)
      if (isRefusal(worktreePath)) return worktreePath
      return {
        machineId: started.machineId,
        partition: issueGitPartition(started.machineId, started.issue.repoPath),
        startBy: now + ISSUE_GIT_START_BY_MS,
        body: {
          issueId: started.issue.id,
          worktreePath,
          parentBranch: started.issue.parentBranch,
        },
      }
    }),
  },
})

defineCommandKind<IssuePrCommandBody>({
  kind: ISSUE_GIT_KIND.pr,
  schema: IssuePrCommandBody,
  status: {
    view: issuePrStatus,
    about,
    supersede: true,
    request: request<IssuePrCommandBody>(async (store, target, now) => {
      const started = await startedIssue(store, target)
      if (isRefusal(started)) return started
      const worktreePath = worktreeOf(started.issue)
      if (isRefusal(worktreePath)) return worktreePath
      return {
        machineId: started.machineId,
        partition: issueGitPartition(started.machineId, started.issue.repoPath),
        startBy: now + ISSUE_GIT_START_BY_MS,
        body: {
          issueId: started.issue.id,
          worktreePath,
          branch: started.issue.branch!,
          parentBranch: started.issue.parentBranch,
        },
      }
    }),
  },
})

/** The merge a person or their assistant asks for, read from the rows now. */
async function mergeOf(
  store: SessionStore,
  target: EffectTarget,
  now: number,
  { expectedHead }: IssueMergeInput,
  connection: AssistantConnectionId | undefined,
): Promise<Planned<StoredMergeBody>> {
  const started = await startedIssue(store, target)
  if (isRefusal(started)) return started
  const { issue, machineId } = started
  if (issue.landedAt) {
    // Landed already: answered without the machine, and its close asked for again.
    if (awaitsLandingClose(issue)) await scheduleFinishLanding(store, issue.id)
    return {
      machineId,
      answered: {
        output: 'already landed',
        alreadyLanded: true,
        ...(issue.landedSha ? { landedSha: issue.landedSha } : {}),
      } satisfies IssueGitCommandResult,
    }
  }
  const settings = await store.settings.getSettings()
  const worktreePath =
    issue.worktreePath && !issue.worktreePendingSince ? issue.worktreePath : undefined
  return {
    machineId,
    partition: issueGitPartition(machineId, issue.repoPath),
    startBy: now + ISSUE_GIT_START_BY_MS,
    body: {
      issueId: issue.id,
      repoPath: issue.repoPath,
      ...(worktreePath ? { worktreePath } : {}),
      branch: issue.branch!,
      parentBranch: issue.parentBranch,
      autoRebase: settings.gitWorkflow.autoRebaseBeforeMerge === true,
      ...(expectedHead ? { expectedHead } : {}),
      ...(connection ? { connection } : {}),
    },
    ...(expectedHead ? { runIf: { expectedHead } satisfies IssueMergeRunIf } : {}),
  }
}

defineCommandKind<StoredMergeBody>({
  kind: ISSUE_GIT_KIND.merge,
  schema: StoredMergeBody,
  prepare: async (command, store) => {
    const { connection, ...body } = StoredMergeBody.parse(command.body)
    if (connection === undefined) return body
    const task = { kind: 'issue', id: asIssueId(body.issueId) } as const
    if ((await connectionAtHandOver(store, connection, task)).ok) return body
    throw new PrepareRefusal('assistant-refused')
  },
  status: {
    view: issueMergeStatus,
    about,
    supersede: true,
    request: {
      servesConnections: true,
      input: MergeInput,
      allowed: mayMerge,
      build: async (input, target, principal, context) =>
        await mergeOf(
          context.store,
          target,
          context.now,
          input,
          principal.kind === 'connection' ? principal.connectionId : undefined,
        ),
    } satisfies CommandStatusRequest<StoredMergeBody, IssueMergeInput>,
  },
})

/**
 * Write `write` on the issue, guarded per column, in the ending transaction. `absent` and a
 * moved-on column are outcomes, not errors.
 */
async function writeIssueEnd(
  ctx: CommandEndedContext,
  command: MachineCommandView,
  issueId: IssueId,
  write: WorktreeEndWrite,
): Promise<void> {
  await asSystemWrite(
    async () =>
      await ctx.ledger.writes.system('issues.server').commit({
        write: async () => {
          await ctx.store.issues.applyWorktreeEnd(
            issueId,
            write,
            new Date(command.endedAt ?? Date.now()).toISOString(),
          )
        },
      }),
  )
}

/** A pull request that exists now: its URL on the issue. */
export async function endIssuePr(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  if (command.state !== 'succeeded') return
  const body = IssuePrCommandBody.safeParse(command.body)
  const result = IssueGitCommandResult.safeParse(command.result)
  const url = result.success ? result.data.prUrl : undefined
  if (!body.success || !url) return
  const issue = await ctx.store.issues.getIssue(asIssueId(body.data.issueId))
  if (!issue || issue.deletedAt || issue.prUrl === url) return
  await writeIssueEnd(ctx, command, issue.id, { prUrl: { wrote: issue.prUrl ?? null, to: url } })
}

/**
 * A merge that succeeded: the landing stamp and the job that closes the issue, in this one
 * transaction. An issue gone or stamped already keeps what it has; the job closes an issue
 * stamped and still open, whoever stamped it.
 */
export async function endIssueMerge(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  if (command.state !== 'succeeded') return
  const body = IssueMergeCommandBody.safeParse(command.body)
  if (!body.success) return
  const result = IssueGitCommandResult.safeParse(command.result)
  const sha = result.success ? result.data.landedSha : undefined
  const issue = await ctx.store.issues.getIssue(asIssueId(body.data.issueId))
  if (!issue || issue.deletedAt) return
  if (!issue.landedAt) {
    await writeIssueEnd(ctx, command, issue.id, {
      landedAt: { wrote: null, to: new Date(command.endedAt ?? Date.now()).toISOString() },
      ...(sha ? { landedSha: { wrote: issue.landedSha ?? null, to: sha } } : {}),
    })
  }
  const now = await ctx.store.issues.getIssue(issue.id)
  if (now && awaitsLandingClose(now)) await scheduleFinishLanding(ctx.store, issue.id)
}

onCommandEnded(ISSUE_GIT_KIND.pr, endIssuePr)
onCommandEnded(ISSUE_GIT_KIND.merge, endIssueMerge)
