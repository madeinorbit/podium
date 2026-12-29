/** Whole worktree frees, row-only admission and module-load end handlers (POD-8069). */
import { createLogger, describeError } from '@podium/logger'
import {
  type EffectTarget,
  type IssueId,
  isIssueClosed,
  type MachineId,
  type SessionId,
  sameWorktreePath,
  type UserId,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { worktreeFreeStatus } from '@podium/protocol/command-status'
import {
  SessionParkCommandBody,
  WORKTREE_FREE_SESSIONS_MAX,
  WorktreeFreeCommandBody,
} from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { attributionOf } from '../../command-principal'
import { isMemberCwd } from '../../issue-util'
import type { SessionStore } from '../../store'
import {
  type CommandRequestContext,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  onCommandEnded,
  type RequestedCommand,
} from '../machine-commands'
import { mintCommandEffectId } from '../machine-commands/command-status'
import type { IssueCaller } from './command-ctx'
import { readIssue } from './issue-reader'
import { type AnyIssueCommandDef, issueRegistry } from './registry'
import { issueTarget } from './sync-write'
import { worktreeMachineUseRefusal } from './worktree-access'
import { endWorktreeFree, releaseFreedShells, shellHeldFromRows } from './worktree-command-end'
import { folderOfWorktreePartition, worktreePartition } from './worktree-partition'

const log = createLogger('server:worktree-free')

export const WORKTREE_FREE_KIND = 'worktree.free' as const
const SESSION_PARK_KIND = 'session.park' as const
export interface FreeWorktreeOptions {
  readonly machineId?: MachineId
  readonly onlyClosed?: boolean
  readonly forced?: boolean
  readonly job?: string
  readonly actor?: string
  readonly onBehalfOf?: UserId | null
}

export const freeOptionsOf = (
  principal: CommandPrincipal,
  forced = false,
): FreeWorktreeOptions => ({
  forced,
  job: principal.kind === 'system' ? principal.job : 'stop',
  ...attributionOf(principal),
})

const SESSION_RUN_KIND = 'session.run' as const
/** `worktree-ensure-command.ts`'s kind; named here so the two files do not import each other. */
const WORKTREE_ENSURE_KIND = 'worktree.ensure' as const

/** Why no free command was stored, or that one was. */
export type FreeIfUnused =
  | 'stored'
  | 'not-closed'
  | 'handoff-open'
  | 'too-many-sessions'
  | 'no-worktree'
  | 'no-machine'
  | 'repo-root'
  | 'in-use'
  | 'sandbox'
  | 'parking'
  | 'starting'
  | 'open'
  | 'refused'

/** Why a free is not asked for now: every answer of {@link FreeIfUnused} but the two outcomes. */
type NotNow = Exclude<FreeIfUnused, 'stored' | 'refused'>

/** What a person is told when their "Remove worktree" is not asked for now. */
const NOT_NOW: Readonly<Record<NotNow, string>> = {
  'handoff-open': 'The session is moving to another machine; try again when it is there',
  'too-many-sessions':
    'Too many sessions use this worktree to remove it safely. Remove unused sessions, then try again.',
  'not-closed': 'Only a closed issue’s worktree is removed. Close the issue first.',
  'no-worktree': 'The issue has no worktree.',
  'no-machine':
    'The issue records no machine for its worktree, so Podium cannot remove it. Remove the folder by hand.',
  'repo-root': 'The worktree is the repository’s own folder; it is never removed.',
  'in-use': 'A session is still running in the worktree. End it, then remove the worktree again.',
  sandbox:
    'Nothing uses its sandbox any more, so the sandbox is deleted with this worktree in it. Its work stays saved.',
  parking: 'A session in the worktree is being stopped. Try again once it has stopped.',
  starting:
    'The worktree, or a session in it, is being started. Try again once it has started or ended.',
  open: 'A removal of this worktree is already waiting.',
}

export { worktreePartition }

const folderOfFree = folderOfWorktreePartition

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
): Promise<
  { id: string; kind: string; issueId: string | undefined; worktreePath: string | undefined }[]
> {
  return (
    await Promise.all(
      [WORKTREE_FREE_KIND, 'issue.cleanup'].map(async (kind) =>
        (
          await store.machineCommands.openOfKind(machineId, kind)
        ).map((command) => ({
          ...command,
          kind,
        })),
      ),
    )
  )
    .flat()
    .map((command) => ({
      id: command.id,
      kind: command.kind,
      issueId: (parseBody(command.bodyJson) as { issueId?: string } | undefined)?.issueId,
      worktreePath: folderOfFree(command.partition),
    }))
}

/**
 * The free command an issue's worktree needs now, read from the database, or why there is
 * none. `machineId` is the machine to use when the issue records none (a session's, at its end).
 */
async function planFree(
  store: SessionStore,
  issueId: IssueId,
  opts: FreeWorktreeOptions = {},
): Promise<RequestedCommand<WorktreeFreeCommandBody> | NotNow> {
  const issue = await readIssue(store.issues, issueId)
  if (!issue || issue.deletedAt || (opts.onlyClosed && !isIssueClosed(issue))) return 'not-closed'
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
  if (there.some((row) => row.handoffTargetMachineId)) return 'handoff-open'
  if (there.length > WORKTREE_FREE_SESSIONS_MAX) return 'too-many-sessions'
  if (there.some((row) => row.status === 'starting' || row.status === 'live')) return 'in-use'
  if (there.length > 0) {
    const partitions = new Set(there.map((row) => `session:${row.id}`))
    const parks = await store.machineCommands.openOfKind(machineId, SESSION_PARK_KIND)
    if (parks.some((park) => partitions.has(park.partition))) return 'parking'
    // A wake asked for and not ended yet (POD-7680): that session keeps its folder.
    const runs = await store.machineCommands.openOfKind(machineId, SESSION_RUN_KIND)
    if (runs.some((run) => partitions.has(run.partition))) return 'starting'
  }
  if (
    (await openFrees(store, machineId)).some(
      (free) => free.kind === WORKTREE_FREE_KIND && free.issueId === issueId,
    )
  ) {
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
      ...(opts.forced ? { forced: true } : {}),
      ...(opts.job ? { job: opts.job } : {}),
      ...(opts.actor ? { actor: opts.actor } : {}),
      shellHolds: await Promise.all(
        there
          .filter((row) => row.agentKind === 'shell')
          .map(async (row) => ({
            sessionId: row.id,
            held: await shellHeldFromRows(store, row.id),
          })),
      ),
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
const RemoveWorktreeInput = z.object({ forced: z.boolean().optional() }).strict()

// The server's own decision about an issue's worktree, or a person's: no member's access is
// checked again at the hand-over, and the body is complete when it is stored.
defineCommandKind<WorktreeFreeCommandBody>({
  kind: WORKTREE_FREE_KIND,
  schema: WorktreeFreeCommandBody,
  status: {
    view: worktreeFreeStatus,
    about: (body): EffectTarget => ({ kind: 'issue', id: body.issueId }),
    supersede: true,
    ended: releaseFreedShells,
    request: {
      input: RemoveWorktreeInput,
      // Who may edit the issue may remove its worktree, as the issue command's scope says.
      allowed: async (target, principal, context: CommandRequestContext) => {
        const caller = callerOf(principal)
        if (caller === undefined || target.kind !== 'issue') return undefined
        return await issueTarget(context.services, editDef(), { id: target.id }, caller)
      },
      build: async (
        input,
        target,
        principal,
        context,
      ): Promise<RequestedCommand<WorktreeFreeCommandBody> | SyncSubmitRefusal> => {
        const planned = await planFree(context.store, target.id as IssueId, {
          onlyClosed: true,
          forced: input.forced,
          ...attributionOf(principal),
          job: 'manual',
        })
        if (typeof planned !== 'string') {
          const access = await worktreeMachineUseRefusal(
            context.store,
            planned.machineId,
            principal,
          )
          if (access) return access
        }
        return typeof planned === 'string'
          ? { kind: 'conflict', message: NOT_NOW[planned] }
          : planned
      },
    },
  },
})

/**
 * "FREE IF UNUSED": store one `worktree.free` command for an issue's worktree when nothing
 * uses it any more, read from the database. In the caller's transaction or in one of its own.
 * `machineId` is the machine to use when the issue records none (a session's, at its end).
 */
export async function freeWorktreeIfUnused(
  store: SessionStore,
  issueId: IssueId,
  opts: FreeWorktreeOptions = {},
): Promise<FreeIfUnused> {
  return await store.transact(async (): Promise<FreeIfUnused> => {
    const planned = await planFree(store, issueId, opts)
    if (typeof planned === 'string') return planned
    // A sandbox goes with its last user, and comes back whole if the task does (POD-9333): its
    // folder is not removed before, and a sleeping one is not woken for it.
    const leaving = opts.job === 'handoff' ? issueId : undefined
    if (await sandboxKeepsFolders(store, planned.machineId, leaving)) return 'sandbox'
    try {
      await createMachineCommand(store, {
        kind: WORKTREE_FREE_KIND,
        ...planned,
        ...(opts.onBehalfOf ? { onBehalfOf: opts.onBehalfOf } : {}),
      })
    } catch (err) {
      if (!(err instanceof MachineCommandRefusedError)) throw err
      await recordFreeFailure(
        store,
        planned.machineId,
        issueId,
        planned.body,
        opts,
        err.refusal,
        err.message,
      )
      return 'refused'
    }
    return 'stored'
  })
}

async function sandboxKeepsFolders(
  store: SessionStore,
  machineId: MachineId,
  leaving?: IssueId,
): Promise<boolean> {
  const cloud = await store.cloudMachines.get(machineId)
  if (cloud?.purpose !== 'sandbox') return false
  const { askSandboxEnd } = await import('../cloud/end-refs')
  await askSandboxEnd(store, machineId)
  if (cloud.powerDesired !== 'awake') return true
  const { useOf } = await import('../cloud/end')
  const { tasks, sessions } = await useOf(store, machineId)
  // During a handoff the task still points here so planFree can read its old
  // worktree. It moves in this same transaction. A free on an otherwise empty
  // sandbox would prevent its final save and delete until the next reconcile.
  return sessions.length === 0 && tasks.every((task) => task.id === leaving)
}

/** A refused follow-up still has a visible result, in its flow's transaction. */
async function recordFreeFailure(
  store: SessionStore,
  machineId: MachineId,
  issueId: IssueId,
  body: unknown,
  opts: FreeWorktreeOptions,
  reason: string,
  message: string,
  effectId = mintCommandEffectId(),
): Promise<void> {
  const issue = await store.issues.getIssue(issueId)
  if (!issue || issue.deletedAt || (await store.effects.get(effectId))) return
  await commandEndedContext(store)
    .ledger.writes.system('issues.server')
    .commit({
      write: async (scope) => {
        const now = Date.now()
        await store.effects.insert(
          scope,
          {
            id: effectId,
            kind: WORKTREE_FREE_KIND,
            target: { kind: 'issue', id: issueId },
            input: body,
            machineId,
            deadlineAt: undefined,
            createdBy: opts.onBehalfOf ?? null,
            actor: opts.actor ?? null,
          },
          now,
        )
        await store.effects.settle(
          scope,
          effectId,
          'failed',
          { error: { code: reason, message } },
          now,
        )
      },
    })
}

/**
 * In the current transaction: the closed or archived issues whose worktree holds `cwd` on
 * `machineId` get {@link freeWorktreeIfUnused}. A session there has ended; its worktree may be
 * unused now.
 */
export async function freeAfterSessionGone(
  store: SessionStore,
  session: { readonly machineId: MachineId; readonly cwd: string },
): Promise<void> {
  await freeWorktreesAfterSessionGone(store, session)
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
  // An agent with a branch of its own has settled for good (POD-9345). Loaded when first needed:
  // that module brings the branch transfer, and with it the session start's, along.
  const { saveBranchesOfGoneSession } = await import('../cloud/agent-branches')
  await saveBranchesOfGoneSession(store, session)
  const { askSandboxEnd } = await import('../cloud/end-refs')
  await askSandboxEnd(store, session.machineId)
  const owners = await store.issues.worktreeOwnerCandidates([session.cwd])
  for (const owner of owners) {
    if (!owner.worktreePath || !isMemberCwd(owner.worktreePath, session.cwd)) continue
    if (owner.machineId && owner.machineId !== session.machineId) continue
    await freeWorktreeIfUnused(store, owner.id, {
      machineId: session.machineId,
      // An archive is cleanup intent even while the issue is open (POD-8925). Read it here,
      // after the park ends: unarchiving before that end keeps an open issue's worktree.
      onlyClosed: !owner.archived,
      job: owner.archived ? 'archive' : 'issue-close',
    })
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

/** Every role applies the report in the transaction ending the command. */
onCommandEnded(WORKTREE_FREE_KIND, async (command, ctx) => {
  await endWorktreeFree(command, ctx)
  // A run can finish between the daemon's skip and this report. Ask again from the ending
  // transaction; if the run is still open, its own end will make the same row-only check.
  if (command.state !== 'skipped') return
  const body = WorktreeFreeCommandBody.safeParse(command.body)
  if (!body.success) return
  await freeWorktreeIfUnused(ctx.store, body.data.issueId as IssueId, {
    machineId: command.machineId,
    forced: body.data.forced,
    job: body.data.job,
    actor: body.data.actor,
    onBehalfOf: command.onBehalfOf,
  })
})

// A stop's free intent is saved on its park command. It survives the serving process and
// runs only after the daemon released the session. A natural park frees closed or archived issues.
onCommandEnded(SESSION_PARK_KIND, async (command, { store }) => {
  const body = SessionParkCommandBody.safeParse(command.body)
  if (!body.success || body.data.stop) return
  const intent = body.data.freeWorktree
  if (command.state !== 'succeeded') {
    if (intent && ['failed', 'unknown', 'expired'].includes(command.state))
      await recordFreeFailure(
        store,
        command.machineId,
        intent.issueId as IssueId,
        { issueId: intent.issueId, forced: intent.forced },
        { actor: intent.actor, onBehalfOf: intent.onBehalfOf as UserId | undefined },
        'park-failed',
        'The session could not be stopped, so the worktree was kept.',
        `eff_free-after-${command.id}`,
      )
    return
  }
  if (intent) {
    await freeWorktreeIfUnused(store, intent.issueId as IssueId, {
      machineId: command.machineId,
      forced: intent.forced,
      job: intent.job,
      actor: intent.actor,
      onBehalfOf: intent.onBehalfOf as UserId | undefined,
    })
    return
  }
  const row = await store.sessions.getSession(body.data.sessionId as SessionId)
  if (row) await freeWorktreesAfterSessionGone(store, row)
})
