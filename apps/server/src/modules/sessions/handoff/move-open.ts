/**
 * OPENING A MOVE (POD-8072): the request that starts moving a session to another machine. Rows
 * only, in one transaction, in whichever process serves the record `session.handoff`: no session
 * object, no machine link, no wait for the target's inventory (a missing agent program on the
 * target is the import's or the run's failure).
 *
 * In order: the session can move (it exists, it is on another machine, it has a resume
 * reference, its agent program can travel, its folder is in a registered repository, in a
 * worktree or in the project folder itself, POD-9482); the member the move runs for may use both machines; the record is inserted
 * (`ON CONFLICT DO NOTHING` on one open move per session) and the open move read back: another
 * one to the same target is joined, to another target refused; the session's
 * `handoff_target_machine_id` is set WHERE it is NULL and the session is on the source; the
 * session's waiting deliveries and the waiting frees of its worktree are cancelled; then
 * `ensureRepoOnMachine` (POD-8115): present, the first prepare; cloning, the clone's end goes on;
 * refused, the request throws and nothing was written.
 */
import {
  HandoffManifestV1,
  type IssueId,
  isMachinePathWithinRoot,
  type MachineId,
  machineRejectionMessage,
  type RepoId,
  type SessionId,
  structuralRejection,
  type UserId,
} from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { harnessSupportsHandoff } from '../../../harness-manifest'
import { asSystemWrite } from '../../../plain-command-scope'
import type { SessionStore } from '../../../store'
import type { MachineMoveRow } from '../../../store/machine-moves'
import { returnWaitOf } from '../../cloud/return-refs'
import { withdrawStart } from '../../cloud/sandbox-starts'
import { cancelWorktreeFrees } from '../../issues/worktree-free-command'
import {
  cancelMachineCommand,
  commandEndedContext,
  getMachineCommand,
} from '../../machine-commands'
import { memberMachineUseFailure } from '../../machine-queries/stored-access'
import {
  ensureRepoOnMachine,
  moveRepoRefusal,
  type SourceRepo,
} from '../../repos/ensure-on-machine'
import { SESSION_DELIVER_KIND } from '../deliver-command'
import { bringLoginForMove } from '../login-start'
import { sessionPartition } from '../park-command'
import { restartablePlan, restartPlannedStart } from '../planned-restart'
import { advanceMove, newMoveId, showMove } from './move'
import { decideEnd } from './move-table'
import { HANDOFF_UNKNOWN_SESSION } from './ports'
import { HandoffRefusalError, machineUseRefusal } from './refusal'

/** Who asked for a move, and the member it runs for (rule 19). */
export interface MoveAsker {
  /** `user:<id>`, or `session:<id>` for an agent. */
  readonly requestedBy: string
  /** The asker, or the member an agent acts for; `null`: an agent with none, refused. */
  readonly accountableMember: UserId | null
}

export const MOVE_FROM_DELETED_SANDBOX =
  'The sandbox of this session was deleted. Send it a message first: a new sandbox gets the saved work, and then it can move'

/** The agent has no conversation that another machine could go on with. */
export const NOTHING_TO_MOVE =
  'This session has no conversation yet. Send it a message first, then move it'

/** What an opening did. */
export type MoveOpening =
  | { readonly kind: 'opened'; readonly move: MachineMoveRow }
  /** Another open move of the session to the same machine: the asker follows that one. */
  | { readonly kind: 'joined'; readonly move: MachineMoveRow }

const refuse = (message: string): never => {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message })
}

/** The registered repository on the source that holds the session's folder. */
async function sourceRepoOf(
  store: SessionStore,
  row: { readonly machineId: MachineId; readonly cwd: string; readonly issueId?: string | null },
): Promise<SourceRepo> {
  const issue = row.issueId ? await store.issues.getIssue(row.issueId as IssueId) : undefined
  const anchors = [
    ...(issue && !issue.deletedAt && issue.machineId === row.machineId && issue.worktreePath
      ? [issue.worktreePath]
      : []),
    row.cwd,
  ]
  const repo = (await store.repos.listRepos(row.machineId))
    .filter((candidate) =>
      anchors.some((anchor) => isMachinePathWithinRoot(candidate.path, anchor)),
    )
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (!repo?.repoId) {
    return refuse(
      'The folder of this session is not in a repository that Podium knows, so it cannot move. Add the folder as a repository first.',
    )
  }
  return {
    machineId: row.machineId,
    path: repo.path,
    originUrl: repo.originUrl ?? null,
    repoId: repo.repoId as RepoId,
    prefix: repo.prefix ?? null,
  }
}

/**
 * OPEN A MOVE of `sessionId` to `targetMachineId` for the record `effectId`, in one transaction.
 * Throws the refusal a person reads; a second call for the same record answers the move it
 * opened.
 */
export async function openMove(
  store: SessionStore,
  input: {
    readonly sessionId: SessionId
    readonly targetMachineId: MachineId
    readonly effectId: string
    readonly asker: MoveAsker
    readonly now?: number
  },
): Promise<MoveOpening> {
  const ctx = commandEndedContext(store)
  const now = input.now ?? Date.now()
  const member = input.asker.accountableMember
  if (member === null) return refuse('no-accountable-member')
  return await store.transact(async () => {
    const row = await store.sessions.getSession(input.sessionId)
    if (!row || row.deletedAt) {
      throw new TRPCError({ code: 'NOT_FOUND', message: HANDOFF_UNKNOWN_SESSION })
    }
    const already = await store.machineMoves.openOf(row.id)
    if (already?.effectId === input.effectId) return { kind: 'opened', move: already }
    if (row.machineId === input.targetMachineId) refuse('session is already on that machine')
    // Asked of the capability table and of the package format's own list of kinds.
    if (
      !harnessSupportsHandoff(row.agentKind) ||
      !HandoffManifestV1.shape.agentKind.safeParse(row.agentKind).success
    ) {
      refuse('session harness does not support handoff')
    }
    if (!row.resumeKind || !row.resumeValue) refuse(NOTHING_TO_MOVE)
    for (const machineId of [row.machineId, input.targetMachineId]) {
      const failure = await memberMachineUseFailure(store, member, machineId)
      if (failure !== undefined) throw machineUseRefusal(failure, machineId)
    }
    // Its work is in Podium, not in the folder a move packs (POD-9333).
    if (await returnWaitOf(store, row.machineId)) return refuse(MOVE_FROM_DELETED_SANDBOX)
    // A target that runs no daemon never will; an offline one is waited for (the legs' start-by).
    const target = await store.machines.getMachine(input.targetMachineId)
    if (
      target &&
      structuralRejection({
        id: target.id,
        online: false,
        revokedAt: target.revokedAt,
        serviceAssignment: target.serviceAssignment,
      }) === 'no-daemon'
    ) {
      throw new HandoffRefusalError(
        machineRejectionMessage(target.name || target.id, 'no-daemon', 'receive this session'),
        'unreachable',
      )
    }
    const sourceRepo = await sourceRepoOf(store, row)
    const unreachable = await moveRepoRefusal(
      store,
      sourceRepo,
      input.targetMachineId,
      target?.name || 'the other machine',
    )
    if (unreachable) return refuse(unreachable)
    const inserted = await store.machineMoves.insertOrOpen({
      id: newMoveId(),
      sessionId: row.id,
      sourceMachineId: row.machineId,
      targetMachineId: input.targetMachineId,
      step: 'cloning',
      requestedBy: input.asker.requestedBy,
      accountableMember: member,
      effectId: input.effectId,
      sourceRepoPath: sourceRepo.path,
      targetRepoPath: null,
      now,
    })
    if (!inserted) throw new Error('machine_moves: the insert left no open move')
    if (!inserted.inserted) {
      if (inserted.move.targetMachineId === input.targetMachineId) {
        return { kind: 'joined', move: inserted.move }
      }
      throw new TRPCError({ code: 'CONFLICT', message: 'session handoff already in progress' })
    }
    const move = inserted.move
    return await asSystemWrite(
      async () =>
        (
          await ctx.ledger.writes.system('sessions.lifecycle').commit({
            write: async (scope: WriteScope): Promise<MoveOpening> => {
              const marked = await store.sessions.updateColumns(
                scope,
                row.id,
                { handoffTargetMachineId: input.targetMachineId },
                { handoffTargetMachineId: null, machineId: row.machineId },
              )
              if (marked.kind !== 'updated') refuse('The session changed; try again.')
              // Messages wait for the move's end; a delivery the source holds already runs first.
              for (const open of await store.machineCommands.openAllOfKindInPartition(
                sessionPartition(row.id),
                SESSION_DELIVER_KIND,
              )) {
                const command = await getMachineCommand(store, open.id)
                if (command && !command.handedOver) await cancelMachineCommand(store, open.id)
              }
              await cancelWorktreeFrees(store, row.machineId, row.cwd)
              const ensured = await ensureRepoOnMachine(store, {
                sourceRepo,
                machineId: input.targetMachineId,
                onBehalfOf: member,
                followUp: { kind: 'handoff', moveId: move.id },
              })
              if ('refused' in ensured) return refuse(ensured.message)
              const login = await bringLoginForMove(store, row, input.targetMachineId)
              if (login) return refuse(login)
              if ('cloning' in ensured) {
                await showMove(ctx, scope, move, now)
                return { kind: 'opened', move }
              }
              // Present: the clone's success, at once.
              const transition = decideEnd(move, {
                leg: 'clone',
                round: 1,
                state: 'succeeded',
                handedOver: true,
                reason: null,
                resultReads: true,
                emptyHave: false,
                accessHeld: false,
              })
              const advanced = await advanceMove(
                ctx,
                scope,
                move,
                transition,
                { targetRepoPath: ensured.present.repoPath },
                now,
              )
              if (!advanced) throw new Error('machine_moves: the opening could not move its record')
              return { kind: 'opened', move: advanced }
            },
          })
        ).result,
    )
  })
}

/**
 * A SESSION WHOSE FIRST START NEVER RAN (POD-9344) has no conversation and no worktree to carry: it
 * is asked for again on the target, as the same session with its first prompt, and there is no
 * move. False when the session is any other, which {@link openMove} moves. The harness is the
 * target's to have, not a package's to hold.
 */
export async function startOnTargetInstead(
  store: SessionStore,
  input: {
    readonly sessionId: SessionId
    readonly targetMachineId: MachineId
    readonly asker: MoveAsker
    readonly now?: number
  },
): Promise<boolean> {
  const member = input.asker.accountableMember
  if (member === null) return refuse('no-accountable-member')
  return await store.transact(async () => {
    const row = await store.sessions.getSession(input.sessionId)
    if (!row || row.deletedAt) return false
    const queued =
      row.status === 'starting' ? await store.cloudMachines.get(row.machineId) : undefined
    if (queued?.capacityWait) {
      if (queued.createdByUserId !== member || input.targetMachineId === row.machineId)
        return refuse('Choose another machine for your own sandbox start.')
    } else if (restartablePlan(row) === undefined) return false
    const failure = await memberMachineUseFailure(store, member, input.targetMachineId)
    if (failure !== undefined) throw machineUseRefusal(failure, input.targetMachineId)
    await asSystemWrite(
      async () =>
        await commandEndedContext(store)
          .ledger.writes.system('sessions.lifecycle')
          .commit({
            write: async (scope: WriteScope) => {
              if (queued?.capacityWait) {
                const why = await withdrawStart(
                  store,
                  scope,
                  queued,
                  row.id,
                  input.now ?? Date.now(),
                  input.targetMachineId,
                )
                if (why) refuse(why)
                return
              }
              const refused = await restartPlannedStart(
                store,
                scope,
                row,
                input.targetMachineId,
                new Date(input.now ?? Date.now()).toISOString(),
              )
              if (refused !== undefined) refuse(refused.refused)
            },
          }),
    )
    return true
  })
}
