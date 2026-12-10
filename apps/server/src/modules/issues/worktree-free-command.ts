/**
 * A CLOSED ISSUE'S WORKTREE IS FREED BY ONE MACHINE COMMAND (POD-7674; ADR 15 D2, D4, D5), AND A
 * PERSON SEES IT (POD-8015).
 *
 * The server decides only WHEN, from its database, and asks the machine nothing:
 * {@link freeWorktreeIfUnused} stores one `worktree.free` command for the worktree's machine when
 * the issue is closed and not deleted, its worktree is not a registered repository root, no
 * session row that is starting or running has its folder there, no park command of a session
 * there is still open, and no free command of the issue is open. The daemon makes every check
 * on the disk and removes the worktree (`apps/daemon/src/runtime/worktree-free-command.ts`).
 *
 * It is asked from exactly three places, so the worktree is freed when its last session is gone,
 * whoever ended it, and without a timer:
 * - the close (`IssueSessionLifecycle.stopClosedIssue`), after it parked the closer's sessions;
 * - a session's end the machine reported (`sessionEnded`, any end kind), for its folder
 *   ({@link freeAfterSessionGone});
 * - the end of a session's park command, for its folder (below), and a failed wake's settle.
 * A free the machine skipped asks again once its end is committed.
 *
 * A PERSON SEES EVERY FREE (POD-8015). The kind declares a status (`worktreeFreeStatus` in
 * `@podium/protocol/command-status`), so each command has an effect record on the issue, written
 * and moved with the command: waiting (the machine offline, or queued), running, done, or failed
 * with what to do (`kept-dirty`, `in-use`, `refused`). A new free of the issue removes its older
 * ended records. A person may ask for one too ("Remove worktree", `effects.create` with the kind
 * `worktree.free`): the same checks, and a refusal says why.
 *
 * The result is applied where the command ended, in that transaction ({@link registerWorktreeFreeApplier},
 * `IssueGitWorkflowModule.applyWorktreeFreeResult`): `freed` and `gone` clear the issue's path.
 * Nothing asks again on a timer. A command the machine `skipped` (a `session.run` of a session in
 * the worktree had not ended there) asks again once its end is committed. A reopen, and a
 * session started or woken in the worktree, cancel an open free first ({@link cancelWorktreeFrees}).
 */
import { createLogger, describeError } from '@podium/logger'
import {
  asSessionId,
  type EffectTarget,
  type IssueId,
  isIssueClosed,
  type MachineId,
  type SessionId,
  sameWorktreePath,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { worktreeFreeStatus } from '@podium/protocol/command-status'
import {
  WORKTREE_FREE_SESSIONS_MAX,
  WorktreeFreeCommandBody,
  WorktreeFreeCommandResult,
} from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { isMemberCwd } from '../../issue-util'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import {
  type CommandRequestContext,
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  type RequestedCommand,
} from '../machine-commands'
import type { IssueCaller } from './command-ctx'
import { readIssue } from './issue-reader'
import { type AnyIssueCommandDef, issueRegistry } from './registry'
import { issueTarget } from './sync-write'
import { folderOfWorktreePartition, worktreePartition } from './worktree-partition'

const log = createLogger('server:worktree-free')

export const WORKTREE_FREE_KIND = 'worktree.free' as const
const SESSION_PARK_KIND = 'session.park' as const
const SESSION_RUN_KIND = 'session.run' as const
/** `worktree-ensure-command.ts`'s kind; named here so the two files do not import each other. */
const WORKTREE_ENSURE_KIND = 'worktree.ensure' as const

/** Why no free command was stored, or that one was. */
export type FreeIfUnused =
  | 'stored'
  | 'not-closed'
  | 'no-worktree'
  | 'no-machine'
  | 'repo-root'
  | 'in-use'
  | 'parking'
  | 'starting'
  | 'open'
  | 'refused'

/** Why a free is not asked for now: every answer of {@link FreeIfUnused} but the two outcomes. */
type NotNow = Exclude<FreeIfUnused, 'stored' | 'refused'>

/** What a person is told when their "Remove worktree" is not asked for now. */
const NOT_NOW: Readonly<Record<NotNow, string>> = {
  'not-closed': 'Only a closed issue’s worktree is removed. Close the issue first.',
  'no-worktree': 'The issue has no worktree.',
  'no-machine':
    'The issue records no machine for its worktree, so Podium cannot remove it. Remove the folder by hand.',
  'repo-root': 'The worktree is the repository’s own folder; it is never removed.',
  'in-use': 'A session is still running in the worktree. End it, then remove the worktree again.',
  parking: 'A session in the worktree is being stopped. Try again once it has stopped.',
  starting:
    'The worktree, or a session in it, is being started. Try again once it has started or ended.',
  open: 'A removal of this worktree is already waiting.',
}

export { worktreePartition }

const folderOfFree = folderOfWorktreePartition

/** The issue a free command is for, from its body. */
const issueOfFreeBody = (body: unknown): IssueId | undefined => {
  const parsed = WorktreeFreeCommandBody.safeParse(body)
  return parsed.success ? (parsed.data.issueId as IssueId) : undefined
}

const parseBody = (bodyJson: string): unknown => {
  try {
    return JSON.parse(bodyJson) as unknown
  } catch {
    return undefined
  }
}

/** The open free commands of a machine, read once: their ids, issues and folders. */
async function openFrees(
  store: SessionStore,
  machineId: MachineId,
): Promise<{ id: string; issueId: string | undefined; worktreePath: string | undefined }[]> {
  return (await store.machineCommands.openOfKind(machineId, WORKTREE_FREE_KIND)).map((command) => ({
    id: command.id,
    issueId: issueOfFreeBody(parseBody(command.bodyJson)),
    worktreePath: folderOfFree(command.partition),
  }))
}

/**
 * The free command a closed issue's worktree needs now, read from the database, or why there is
 * none. `machineId` is the machine to use when the issue records none (a session's, at its end).
 */
async function planFree(
  store: SessionStore,
  issueId: IssueId,
  opts: { readonly machineId?: MachineId } = {},
): Promise<RequestedCommand<WorktreeFreeCommandBody> | NotNow> {
  const issue = await readIssue(store.issues, issueId)
  if (!issue || issue.deletedAt || !isIssueClosed(issue)) return 'not-closed'
  const worktreePath = issue.worktreePath
  if (!worktreePath) return 'no-worktree'
  // A worktree still being made (POD-8068): the start's run or its `worktree.ensure` has not
  // ended, and the folder may not exist yet. Its end asks again when it leaves nothing running.
  if (issue.worktreePendingSince) return 'starting'
  const machineId = issue.machineId ?? opts.machineId
  if (!machineId) return 'no-machine'
  if (
    await store.machineCommands.openOfKindInPartition(
      worktreePartition(worktreePath),
      WORKTREE_ENSURE_KIND,
    )
  ) {
    return 'starting'
  }
  if (
    (await store.repos.listRepos(machineId)).some((repo) =>
      sameWorktreePath(repo.path, worktreePath),
    )
  ) {
    return 'repo-root'
  }
  const there = (await store.sessions.sessionsUnderPath(worktreePath)).filter(
    (row) => row.machineId === machineId && isMemberCwd(worktreePath, row.cwd),
  )
  if (there.some((row) => row.status === 'starting' || row.status === 'live')) return 'in-use'
  if (there.length > 0) {
    const partitions = new Set(there.map((row) => `session:${row.id}`))
    const parks = await store.machineCommands.openOfKind(machineId, SESSION_PARK_KIND)
    if (parks.some((park) => partitions.has(park.partition))) return 'parking'
    // A wake asked for and not ended yet (POD-7680): that session keeps its folder.
    const runs = await store.machineCommands.openOfKind(machineId, SESSION_RUN_KIND)
    if (runs.some((run) => partitions.has(run.partition))) return 'starting'
  }
  if ((await openFrees(store, machineId)).some((free) => free.issueId === issueId)) {
    return 'open'
  }
  return {
    machineId,
    partition: worktreePartition(worktreePath),
    body: {
      issueId,
      repoPath: issue.repoPath,
      worktreePath,
      ...(issue.branch ? { branch: issue.branch } : {}),
      // The machine skips the free while a `session.run` of one of these has not ended there.
      sessionIds: there.slice(0, WORKTREE_FREE_SESSIONS_MAX).map((row) => row.id),
    },
  }
}

/** The issue command whose scope check a person's "Remove worktree" takes: an edit of the issue. */
const editDef = (): AnyIssueCommandDef => {
  const def = (issueRegistry.defs as Record<string, AnyIssueCommandDef>).update
  if (def === undefined) throw new Error('worktree free: no issue command named update')
  return def
}

const callerOf = (principal: CommandPrincipal): IssueCaller | undefined =>
  principal.kind === 'system' ? undefined : { capability: principal.capability, principal }

/** A person's "Remove worktree": the issue is the target, so there is nothing else. */
const RemoveWorktreeInput = z.object({}).strict()

// The server's own decision about an issue's worktree, or a person's: no member's access is
// checked again at the hand-over, and the body is complete when it is stored.
defineCommandKind<WorktreeFreeCommandBody>({
  kind: WORKTREE_FREE_KIND,
  schema: WorktreeFreeCommandBody,
  status: {
    view: worktreeFreeStatus,
    about: (body): EffectTarget => ({ kind: 'issue', id: body.issueId }),
    supersede: true,
    request: {
      input: RemoveWorktreeInput,
      // Who may edit the issue may remove its worktree, as the issue command's scope says.
      allowed: async (target, principal, context: CommandRequestContext) => {
        const caller = callerOf(principal)
        if (caller === undefined || target.kind !== 'issue') return undefined
        return await issueTarget(context.modules, editDef(), { id: target.id }, caller)
      },
      build: async (
        _input,
        target,
        _principal,
        context,
      ): Promise<RequestedCommand<WorktreeFreeCommandBody> | SyncSubmitRefusal> => {
        const planned = await planFree(context.store, target.id as IssueId)
        return typeof planned === 'string'
          ? { kind: 'conflict', message: NOT_NOW[planned] }
          : planned
      },
    },
  },
})

/**
 * "FREE IF UNUSED": store one `worktree.free` command for a closed issue's worktree when nothing
 * uses it any more, read from the database. In the caller's transaction or in one of its own.
 * `machineId` is the machine to use when the issue records none (a session's, at its end).
 */
export async function freeWorktreeIfUnused(
  store: SessionStore,
  issueId: IssueId,
  opts: { readonly machineId?: MachineId } = {},
): Promise<FreeIfUnused> {
  return await store.transact(async (): Promise<FreeIfUnused> => {
    const planned = await planFree(store, issueId, opts)
    if (typeof planned === 'string') return planned
    try {
      await createMachineCommand(store, { kind: WORKTREE_FREE_KIND, ...planned })
    } catch (err) {
      if (!(err instanceof MachineCommandRefusedError)) throw err
      // No command and no record. The issue page still offers "Remove worktree" on the closed
      // issue, and a person's ask is refused with the reason (the declaration's text).
      return 'refused'
    }
    return 'stored'
  })
}

/**
 * After the current commit: the closed issues whose worktree holds `cwd` on `machineId` get
 * {@link freeWorktreeIfUnused}. A session there has ended; its worktree may be unused now.
 */
export function freeAfterSessionGone(
  store: SessionStore,
  session: { readonly machineId: MachineId; readonly cwd: string },
): void {
  afterCommit(async () => {
    try {
      await freeWorktreesAfterSessionGone(store, session)
    } catch (err) {
      log.warn('could not look at a closed issue’s worktree after a session ended', {
        cwd: session.cwd,
        err: describeError(err),
      })
    }
  }, 'worktree-free-after-session')
}

/**
 * {@link freeAfterSessionGone} in the caller's transaction: an end handler asks here, in the
 * transaction that ended its command (POD-8068). A refused free is an outcome
 * ({@link freeWorktreeIfUnused} answers `refused`), so this throws only for a broken store.
 */
export async function freeWorktreesAfterSessionGone(
  store: SessionStore,
  session: { readonly machineId: MachineId; readonly cwd: string },
): Promise<void> {
  const owners = await store.issues.worktreeOwnerCandidates([session.cwd])
  for (const owner of owners) {
    if (!owner.worktreePath || !isMemberCwd(owner.worktreePath, session.cwd)) continue
    if (owner.machineId && owner.machineId !== session.machineId) continue
    await freeWorktreeIfUnused(store, owner.id, { machineId: session.machineId })
  }
}

/**
 * Cancel the open free commands of the worktrees that hold `cwd` on `machineId`: a session is
 * started or woken there. One still waiting on the server ends `cancelled` and is never sent;
 * for one handed over the cancel is sent, and the daemon stops it unless the removal has begun.
 */
export async function cancelWorktreeFrees(
  store: SessionStore,
  machineId: MachineId,
  cwd: string,
): Promise<void> {
  for (const free of await openFrees(store, machineId)) {
    if (free.worktreePath && isMemberCwd(free.worktreePath, cwd))
      await cancelMachineCommand(store, free.id)
  }
}

/** Cancel the issue's open free commands: it was reopened. */
export async function cancelIssueWorktreeFrees(
  store: SessionStore,
  issueId: IssueId,
): Promise<void> {
  const issue = await readIssue(store.issues, issueId)
  if (!issue?.machineId) {
    // With no machine recorded the command went to a session's machine: look at every one.
    for (const machine of await store.machines.listMachines()) {
      for (const free of await openFrees(store, machine.id)) {
        if (free.issueId === issueId) await cancelMachineCommand(store, free.id)
      }
    }
    return
  }
  for (const free of await openFrees(store, issue.machineId)) {
    if (free.issueId === issueId) await cancelMachineCommand(store, free.id)
  }
}

/** What applies a free's result to the issue: the issue workflow of a serving process. */
type WorktreeFreeApplier = (command: MachineCommandView) => Promise<void>

const appliers = new WeakMap<SessionStore, WorktreeFreeApplier>()

/** Apply `store`'s free results with `apply` in this process (the issue workflow registers it). */
export function registerWorktreeFreeApplier(store: SessionStore, apply: WorktreeFreeApplier): void {
  appliers.set(store, apply)
}

// The result is applied in the transaction that ended the command, after its record ended
// (POD-8015). Its end reaches the process that holds the machine's socket, or the one that
// cancelled it: a serving process.
onCommandEnded(WORKTREE_FREE_KIND, async (command, { store }) => {
  // SKIPPED: a session of the worktree was being started on the machine. After this end's
  // commit "free if unused" is asked again: while that run is open it stores nothing, and the
  // run's own end asks once more. Whichever of the two ends reaches the server last finds the
  // worktree's state as it is.
  if (command.state === 'skipped') {
    const issueId = issueOfFreeBody(command.body)
    if (issueId) {
      afterCommit(async () => {
        try {
          await freeWorktreeIfUnused(store, issueId, { machineId: command.machineId })
        } catch (err) {
          log.warn('could not ask again for a skipped worktree free', {
            commandId: command.id,
            err: describeError(err),
          })
        }
      }, 'worktree-free-after-skip')
    }
  }
  // THIS HANDLER IS REGISTERED AT MODULE LOAD, IN EVERY ROLE (POD-8015): a free ends in the
  // process that applies the machine's result, in the background worker's expiry, in the process
  // that deletes the machine and in whichever process cancels it. The record has already ended
  // by the store's system writer, which every role composes with its ledger. Only a `freed` or
  // `gone` result changes the issue, and only a machine's result report carries one.
  if (!changesTheIssue(command)) return
  const apply = appliers.get(store)
  if (!apply) {
    log.warn('a worktree free ended in a process that cannot apply it', { commandId: command.id })
    return
  }
  await apply(command)
})

/** Whether a free's end changes its issue: the machine removed the worktree or found it gone. */
function changesTheIssue(command: MachineCommandView): boolean {
  if (command.state !== 'succeeded') return false
  const result = WorktreeFreeCommandResult.safeParse(command.result)
  return result.success && (result.data.outcome === 'freed' || result.data.outcome === 'gone')
}

// A park of a session in a closed issue's worktree ended: the worktree may be unused now. (A
// wake whose run failed asks from its settle, `SessionRun.settle`, once the row is put
// back; a wake that started the session leaves it running.)
onCommandEnded(SESSION_PARK_KIND, async (command, { store }) => {
  const sessionId = command.partition.startsWith('session:')
    ? asSessionId(command.partition.slice('session:'.length))
    : undefined
  if (!sessionId) return
  const row = await store.sessions.getSession(sessionId as SessionId)
  if (row) freeAfterSessionGone(store, { machineId: row.machineId, cwd: row.cwd })
})
