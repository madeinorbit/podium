/** Stops read and write rows only. The park's end asks for the worktree free (POD-8069). */
import type { IssueId, SessionId, UserId } from '@podium/model'
import type { SessionParkCommandBody } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { attributionOf, type CommandPrincipal, systemPrincipal } from '../../command-principal'
import { isMemberCwd } from '../../issue-util'
import type { SessionRow, SessionStore } from '../../store'
import { deepestOwner } from '../issues/folder-owner'
import { shellHeldFromRows } from '../issues/worktree-command-end'
import { freeOptionsOf, freeWorktreeIfUnused } from '../issues/worktree-free-command'
import { cancelMachineCommand } from '../machine-commands'
import { WISH_MOVED, wishStillPending } from './lifecycle-wish'
import { orderPark } from './park-command'
import { lastActiveAtStop, type SessionActivity } from './session-activity'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionRows } from './session-rows'

export interface StopRowsInput {
  sessionId: SessionId
  force?: boolean
  selfStop?: boolean
  closing?: boolean
  stopReason?: 'self' | 'parent' | 'forced'
  principal?: CommandPrincipal
  askedBy?: { actor: string; onBehalfOf: UserId | null }
  keepWorktree?: boolean
  notifyOwner?: boolean
  processEnded?: boolean
  /**
   * The lifecycle revision the controller acts on (POD-7832): the stop writes nothing, and
   * answers `moved`, when the row's pending wish is no longer this one.
   */
  atRevision?: number
}
export interface StopRowsPorts {
  store: SessionStore
  writer: SessionWriter
  now(): number
  failMessagesToRemovedSessions?(
    scope: WriteScope,
    ids: readonly SessionId[],
    opts?: { notifyOwnersPrompt?: boolean },
  ): Promise<void>
  /** The session's saved activity, in the caller's transaction: the stop rule's input (POD-8055). */
  savedActivity?(sessionId: SessionId): Promise<Pick<SessionActivity, 'activityAt'> | undefined>
}
export interface StopRowsResult {
  ok: boolean
  reason?: string
  worktreeFreed?: boolean | 'asked'
  deferredKill?: boolean
  /** The revision asked for is no longer pending ({@link StopRowsInput.atRevision}). */
  moved?: true
}

async function ownerOf(
  store: SessionStore,
  row: {
    id: SessionId
    agentKind: string
    cwd: string
    issueId?: IssueId | null
    machineId: unknown
  },
): Promise<IssueId | null> {
  const mappings =
    row.agentKind === 'shell' ? await store.dockShells.worktreeForSession(row.id) : []
  for (const mapping of mappings) {
    const id = deepestOwner(
      (await store.issues.worktreeOwnerCandidates([mapping.worktreeKey])).filter(
        (issue) => !issue.machineId || issue.machineId === row.machineId,
      ),
      mapping.worktreeKey,
    )
    if (id) return id
  }
  if (row.issueId) return row.issueId
  return deepestOwner(
    (await store.issues.worktreeOwnerCandidates([row.cwd])).filter(
      (issue) => !issue.machineId || issue.machineId === row.machineId,
    ),
    row.cwd,
  )
}

export async function stopSessionRows(
  ports: StopRowsPorts,
  input: StopRowsInput,
): Promise<StopRowsResult> {
  const { store } = ports
  return (
    await ports.writer.commit({
      write: async (scope) => {
        let row = await store.sessions.getSession(input.sessionId)
        if (!row || row.deletedAt) return { ok: false, reason: 'unknown session' }
        // Decided here, under the workspace write lock: a pass that read an older row acts on
        // nothing (POD-7832).
        if (input.atRevision !== undefined && !wishStillPending(row, input.atRevision))
          return { ok: false, reason: WISH_MOVED, moved: true as const }
        if (row.handoffTargetMachineId)
          return {
            ok: false,
            reason:
              'handoff-open: The session is moving to another machine; try again when it is there',
          }
        for (const run of await store.machineCommands.openAllOfKindInPartition(
          `session:${row.id}`,
          'session.run',
        ))
          await cancelMachineCommand(store, run.id)
        // A waiting run's end can restore its earlier placement and status. Stop that row,
        // rather than the planned placement read before the cancellation.
        row = await store.sessions.getSession(input.sessionId)
        if (!row || row.deletedAt) return { ok: false, reason: 'unknown session' }
        const issueId = input.keepWorktree ? null : await ownerOf(store, row)
        const issue = issueId ? await store.issues.getIssue(issueId) : null
        if (issue?.worktreePath) {
          const there = await store.sessions.sessionsUnderPath(issue.worktreePath)
          if (
            there.some(
              (session) =>
                session.machineId === row.machineId &&
                session.handoffTargetMachineId &&
                isMemberCwd(issue.worktreePath!, session.cwd),
            )
          )
            return {
              ok: false,
              reason:
                'handoff-open: The session is moving to another machine; try again when it is there',
            }
        }
        const principal =
          input.principal ??
          systemPrincipal(store.workspaceId, input.closing ? 'issue-close' : 'stop')
        const attribution = input.askedBy ?? attributionOf(principal)
        const running = row.status === 'live' || row.status === 'starting'
        if (!running && row.status !== 'hibernated' && row.status !== 'exited')
          return { ok: false, reason: `cannot stop session in status '${row.status}'` }
        const intent: SessionParkCommandBody['freeWorktree'] = issue?.worktreePath
          ? {
              issueId: issue.id,
              forced: input.force === true,
              job: principal.kind === 'system' ? principal.job : 'stop',
              actor: attribution.actor,
              ...(attribution.onBehalfOf ? { onBehalfOf: attribution.onBehalfOf } : {}),
              ...(row.agentKind === 'shell'
                ? { shellHeld: await shellHeldFromRows(store, row.id) }
                : {}),
            }
          : undefined
        if (running) {
          // THE STOP RULE (POD-8055): the record ends with the session's final activity time.
          const lastActiveAt = lastActiveAtStop(
            row.lastActiveAt,
            await ports.savedActivity?.(row.id),
          )
          const written = await store.sessions.updateColumns(
            scope,
            row.id,
            {
              status: row.agentKind === 'shell' || row.resumeValue ? 'hibernated' : 'exited',
              ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
              ...(!row.resumeValue && row.agentKind !== 'shell'
                ? { exitCode: row.exitCode ?? 0 }
                : {}),
              stoppedAt: new Date(ports.now()).toISOString(),
              stopReason: input.force
                ? 'forced'
                : (input.stopReason ?? (input.selfStop ? 'self' : 'parent')),
            },
            { machineId: row.machineId, status: row.status, handoffTargetMachineId: null },
          )
          if (written.kind !== 'updated')
            return {
              ok: false,
              reason: 'The session changed while it was being stopped; try again.',
            }
          await store.sessions.clearAllReadAt(scope, row.id)
          if (!row.resumeValue && row.agentKind !== 'shell') {
            await ports.failMessagesToRemovedSessions?.(
              scope,
              [row.id],
              input.notifyOwner ? { notifyOwnersPrompt: true } : {},
            )
            await store.sync.deleteQueuedMessagesForSession(row.id)
            // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
            await store.messages.clearTurnHop(row.id)
          }
        }
        if (!input.selfStop && !input.processEnded) {
          await orderPark(
            store,
            { sessionId: row.id, machineId: row.machineId, durableLabel: row.durableLabel },
            { freeWorktree: intent },
          )
        } else if (input.processEnded && issueId) {
          await freeWorktreeIfUnused(store, issueId, freeOptionsOf(principal, input.force))
        }
        return {
          ok: true,
          worktreeFreed:
            intent &&
            !(await store.sessions.sessionsUnderPath(issue!.worktreePath!)).some(
              (other) =>
                other.id !== row.id &&
                other.machineId === row.machineId &&
                (other.status === 'live' || other.status === 'starting'),
            )
              ? ('asked' as const)
              : false,
          ...(input.selfStop && running ? { deferredKill: true } : {}),
        }
      },
    })
  ).result
}

export async function stopIssueRows(
  ports: StopRowsPorts,
  input: {
    issueId: IssueId
    force?: boolean
    callerSessionId?: SessionId
    closing?: boolean
    principal?: CommandPrincipal
    ownedBy?: UserId
  },
): Promise<StopRowsResult & { stopped: string[]; worktreeFreed: boolean | 'asked' }> {
  return await ports.store.transact(async () => {
    const issue = await ports.store.issues.getIssue(input.issueId)
    if (!issue || issue.deletedAt)
      return { ok: false, reason: 'unknown issue', stopped: [], worktreeFreed: false }
    const bound = await ports.store.sessions.findSessionsByIssueIds([issue.id])
    const under = issue.worktreePath
      ? await ports.store.sessions.sessionsUnderPath(issue.worktreePath)
      : []
    const members = [
      ...new Map(
        [...bound, ...under.filter((row) => row.machineId === issue.machineId)].map((row) => [
          row.id,
          row,
        ]),
      ).values(),
    ].filter((row) => input.ownedBy === undefined || row.ownerUserId === input.ownedBy)
    const stopped: string[] = []
    let deferredKill = false
    for (const row of members) {
      const result = await stopSessionRows(ports, {
        ...input,
        sessionId: row.id,
        selfStop: row.id === input.callerSessionId,
      })
      if (!result.ok) return { ...result, stopped, worktreeFreed: false }
      stopped.push(row.id)
      deferredKill ||= result.deferredKill === true
    }
    const result = await freeWorktreeIfUnused(
      ports.store,
      issue.id,
      freeOptionsOf(
        input.principal ?? systemPrincipal(ports.store.workspaceId, 'stop'),
        input.force,
      ),
    )
    return {
      ok: true,
      stopped,
      worktreeFreed:
        result === 'stored' || result === 'open' || result === 'parking' ? 'asked' : false,
      ...(deferredKill ? { deferredKill: true } : {}),
    }
  })
}

/** What an archive by row needs (POD-8156): the stop's row ports and the session rows. */
export interface ArchiveRowsPorts extends Omit<StopRowsPorts, 'writer'> {
  readonly sessionRows: Pick<SessionRows, 'setArchived'>
}

/**
 * A PERSON ARCHIVES OR UNARCHIVES A SESSION, BY ROW (POD-8156), in any process: the `archived`
 * column and, when the archive finds the session running, its park, in ONE transaction of
 * `writer`. Unarchiving does not resume a session. `absent`: no such session, or a tombstone.
 */
export async function archiveSessionRows(
  ports: ArchiveRowsPorts,
  writer: Pick<SessionWriter, 'commit'>,
  sessionId: SessionId,
  archived: boolean,
): Promise<{ readonly archived: boolean; readonly parked: boolean } | 'absent'> {
  return (
    await writer.commit({
      write: async (scope) => {
        const saved = await ports.sessionRows.setArchived(scope, sessionId, archived)
        if (saved === 'absent') return 'absent' as const
        const parked = archived ? await parkArchivedRows(ports, scope, saved.row) : false
        return { archived: saved.archived, parked }
      },
    })
  ).result
}

/**
 * ARCHIVE ALSO PARKS THE PROCESS (POD-108), from the archive's saved row and in its transaction:
 * the same park as a stop, `hibernated` when a cold resume is possible (a shell, or a resume
 * ref), else `exited`, with `stop_reason = 'parent'` and the park command (POD-7756). Unlike a
 * hibernate it does not refuse a working agent: archiving a working session was confirmed. Unlike
 * a stop it leaves every reader's read mark (archiving IS the acknowledgement) and the worktree
 * alone. Mail to a session that cannot come back fails, and its queue goes (POD-5284). The row
 * is written WHERE it is still on the machine and in the status the archive read; another
 * writer that moved it first wins, and nothing is parked. The machine process's follower drops
 * its resident copy of a session whose row a request parked. True when it parked.
 */
export async function parkArchivedRows(
  ports: Omit<StopRowsPorts, 'writer'>,
  scope: WriteScope,
  row: SessionRow,
): Promise<boolean> {
  const { store } = ports
  if (row.status !== 'live' && row.status !== 'starting') return false
  const resumable = row.agentKind === 'shell' || !!row.resumeValue
  const lastActiveAt = lastActiveAtStop(row.lastActiveAt, await ports.savedActivity?.(row.id))
  const written = await store.sessions.updateColumns(
    scope,
    row.id,
    {
      status: resumable ? 'hibernated' : 'exited',
      ...(resumable ? {} : { exitCode: row.exitCode ?? 0 }),
      ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
      stoppedAt: new Date(ports.now()).toISOString(),
      stopReason: 'parent',
    },
    { machineId: row.machineId, status: row.status },
  )
  if (written.kind !== 'updated') return false
  await orderPark(store, {
    sessionId: row.id,
    machineId: row.machineId,
    durableLabel: row.durableLabel,
  })
  if (!resumable) {
    await ports.failMessagesToRemovedSessions?.(scope, [row.id])
    await store.sync.deleteQueuedMessagesForSession(row.id)
    // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
    await store.messages.clearTurnHop(row.id)
  }
  return true
}
