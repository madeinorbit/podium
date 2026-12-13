/** Database-only worktree results, usable by the api, machine role and background worker. */
import { randomUUID } from 'node:crypto'
import {
  asIssueId,
  asSessionId,
  buildShellLifetimeInputs,
  decideShellLifetime,
  isIssueClosed,
  type SessionId,
  sameWorktreePath,
} from '@podium/model'
import {
  HibernationSessionFacts,
  SessionParkCommandBody,
  WorktreeFreeCommandBody,
  WorktreeFreeCommandResult,
  WorktreeRemoveCommandBody,
  WorktreeRemoveCommandResult,
} from '@podium/protocol/daemon'
import { isMemberCwd } from '../../issue-util'
import { asSystemWrite } from '../../plain-command-scope'
import type { IssueRow, SessionStore } from '../../store'
import type { CommandEndedContext, MachineCommandView } from '../machine-commands'
import type { RecordEndAmend } from '../machine-commands/command-status'
import {
  cancelWaitingSessionCommands,
  orderSessionRemoval,
} from '../sessions/session-remove-command'

/** The shell table uses stored activity and the stored holding fact, never a resident session. */
export async function shellPolicyKills(
  store: SessionStore,
  sessionId: SessionId,
  issueClosed: boolean,
  worktreeFreed: boolean,
  heldOverride?: boolean,
): Promise<boolean> {
  const row = await store.sessions.getSession(sessionId)
  if (!row || row.deletedAt || row.agentKind !== 'shell' || row.handoffTargetMachineId) return false
  const activity = (await store.savedReadings.sessionActivities([row.id])).get(row.id)?.value
  const held = await shellHeldFromRows(store, row.id)
  return (
    decideShellLifetime(
      buildShellLifetimeInputs({
        purpose: row.loginHarness ? 'login' : 'shell',
        hasInput: activity?.lastInputAt != null,
        quietMs: 0,
        heldByTab: heldOverride ?? held,
        watched: false,
        lastTabReleased: false,
        issueClosed,
        worktreeFreed,
        unheldMs: undefined,
        backstopMs: undefined,
        idleGraceMs: undefined,
      }),
    ).verdict === 'kill'
  )
}

/** Holding is saved with the park before parking-facts drops the running session's row. */
export async function shellHeldFromRows(store: SessionStore, id: SessionId): Promise<boolean> {
  const factsRow = await store.parkingFacts.get(id)
  if (factsRow) {
    try {
      const facts = HibernationSessionFacts.safeParse(JSON.parse(factsRow.value))
      return !facts.success || facts.data.heldByDevice
    } catch {
      return true
    }
  }
  const park = await store.machineCommands.newestOfKindInPartition(`session:${id}`, 'session.park')
  if (park) {
    try {
      return (
        SessionParkCommandBody.parse(JSON.parse(park.bodyJson)).freeWorktree?.shellHeld ?? false
      )
    } catch {
      return true
    }
  }
  return false
}

/**
 * Before the status record ends, release mappings and tombstone shells that the free made
 * redundant. A refused follow-up is the record's named shortfall; the disk fact still applies.
 */
export async function releaseFreedShells(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<RecordEndAmend | undefined> {
  const parsed = WorktreeFreeCommandBody.safeParse(command.body)
  const result = WorktreeFreeCommandResult.safeParse(command.result)
  if (
    !parsed.success ||
    command.state !== 'succeeded' ||
    !result.success ||
    !['freed', 'gone'].includes(result.data.outcome)
  )
    return
  const { store } = ctx
  const body = parsed.data
  const issue = await store.issues.getIssue(body.issueId)
  if (!issue || issue.deletedAt || (issue.machineId && issue.machineId !== command.machineId))
    return
  // The result is a fact of this folder; never release a shell that has since moved elsewhere.
  const ids = new Set(body.sessionIds.map(asSessionId))
  let refused = false
  await asSystemWrite(
    async () =>
      await ctx.ledger.writes.system('sessions.lifecycle').commit({
        write: async (scope) => {
          for (const id of await store.dockShells.removeByWorktree(body.worktreePath)) ids.add(id)
          for (const id of ids) {
            const row = await store.sessions.getSession(id)
            if (
              !row ||
              row.deletedAt ||
              row.machineId !== command.machineId ||
              !isMemberCwd(body.worktreePath, row.cwd)
            )
              continue
            if (
              !(await shellPolicyKills(
                store,
                id,
                isIssueClosed(issue),
                true,
                body.shellHolds?.find((hold) => hold.sessionId === id)?.held,
              ))
            )
              continue
            await cancelWaitingSessionCommands(store, id)
            const at = new Date(command.endedAt ?? Date.now()).toISOString()
            const deleted = await store.sessions.softDeleteSessions(scope, [id], at, 'standalone')
            if (!deleted.includes(id)) continue
            const removal = await orderSessionRemoval(store, {
              sessionId: id,
              machineId: row.machineId,
              deletedAt: at,
              durableLabel: row.durableLabel,
              retire: { retiredAt: at },
            })
            if (!removal) refused = true
          }
        },
      }),
  )
  return refused
    ? { state: 'failed', reason: 'shell-removal-refused', result: command.result }
    : undefined
}

async function comment(
  store: SessionStore,
  command: MachineCommandView,
  issue: IssueRow,
  author: string,
  text: string,
  actor?: string,
): Promise<void> {
  await store.issues.addIssueComment({
    id: `cmt_${randomUUID()}`,
    issueId: issue.id,
    author,
    body: text,
    createdAt: new Date(command.endedAt ?? Date.now()).toISOString(),
    actor: actor ?? command.onBehalfOf ?? author,
    onBehalfOf: command.onBehalfOf,
  })
}

export async function endWorktreeFree(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const body = WorktreeFreeCommandBody.safeParse(command.body)
  const parsed = WorktreeFreeCommandResult.safeParse(command.result)
  if (!body.success || command.state !== 'succeeded' || !parsed.success) return
  const result = parsed.data
  if (result.outcome !== 'freed' && result.outcome !== 'gone') return
  const { store } = ctx
  const at = await store.issues.getIssue(body.data.issueId)
  if (
    !at ||
    at.deletedAt ||
    !at.worktreePath ||
    !sameWorktreePath(at.worktreePath, body.data.worktreePath) ||
    (at.machineId && at.machineId !== command.machineId)
  )
    return
  await asSystemWrite(
    async () =>
      await ctx.ledger.writes.system('issues.server').commit({
        write: async () => {
          await store.issues.applyWorktreeEnd(
            at.id,
            {
              worktreePath: { wrote: at.worktreePath, to: null },
              ...(!at.branch && result.branch
                ? { branch: { wrote: null, to: result.branch } }
                : {}),
            },
            new Date(command.endedAt ?? Date.now()).toISOString(),
          )
          if (result.outcome !== 'freed') return
          const job = body.data.job ?? 'issue-close'
          const kept = result.branch
            ? `branch '${result.branch}' kept for resume/inspect`
            : `detached HEAD ${result.head ?? 'unknown'} already protected by another ref`
          await comment(
            store,
            command,
            at,
            `system:${job}`,
            `${job}: freed worktree ${body.data.worktreePath}; ${kept}`,
            body.data.actor,
          )
          await store.events.appendEvent({
            ts: new Date(command.endedAt ?? Date.now()).toISOString(),
            kind: 'issue.worktree_freed',
            subject: at.id,
            payload: {
              seq: at.seq,
              worktreePath: body.data.worktreePath,
              branch: result.branch ?? null,
              forced: body.data.forced === true,
              job,
            },
          })
        },
      }),
  )
}

export async function endWorktreeRemove(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const body = WorktreeRemoveCommandBody.safeParse(command.body)
  const parsed = WorktreeRemoveCommandResult.safeParse(command.result)
  if (!body.success || !parsed.success || !['succeeded', 'failed'].includes(command.state)) return
  const { store } = ctx
  const b = body.data
  const r = parsed.data
  const at = await store.issues.getIssue(b.issueId)
  if (!at || at.deletedAt || (at.machineId && at.machineId !== command.machineId)) return
  const sameClose = isIssueClosed(at) && (at.closedAt ?? at.updatedAt) === b.closedAt
  const pathCleared = r.worktreeRemoved && !!at.worktreePath && at.worktreePath === b.worktreePath
  const branchCleared =
    sameClose && r.branchDeleted && !!at.branch && at.branch === (b.branch ?? r.branch)
  if (!pathCleared && !branchCleared) return
  await asSystemWrite(
    async () =>
      await ctx.ledger.writes.system('issues.server').commit({
        write: async () => {
          await store.issues.applyWorktreeEnd(
            asIssueId(b.issueId),
            {
              ...(pathCleared ? { worktreePath: { wrote: at.worktreePath, to: null } } : {}),
              ...(branchCleared ? { branch: { wrote: at.branch, to: null } } : {}),
            },
            new Date(command.endedAt ?? Date.now()).toISOString(),
          )
          if (!sameClose) return
          const branch = b.branch ?? r.branch
          const text =
            !r.branchDeleted && branch
              ? `cleanup: removed worktree ${b.worktreePath}; branch '${branch}' NOT deleted: ${r.reason ?? r.outcome}`
              : r.outcome === 'gone'
                ? `cleanup: worktree ${b.worktreePath} already gone; cleared recorded worktree/branch (${branch ?? 'none'})`
                : !b.worktreePath
                  ? `cleanup: deleted merged branch '${branch}' (worktree was already removed)`
                  : `cleanup: removed worktree ${b.worktreePath} and deleted merged branch '${branch}'`
          await comment(store, command, at, 'system:cleanup', text, b.actor)
          if (r.branchDeleted || !branch)
            await store.events.appendEvent({
              ts: new Date(command.endedAt ?? Date.now()).toISOString(),
              kind: 'issue.cleaned',
              subject: at.id,
              payload: {
                seq: at.seq,
                worktreePath: b.worktreePath ?? null,
                branch: branch ?? null,
                ...(r.outcome === 'gone' ? { alreadyGone: true } : {}),
                ...(b.job ? { job: b.job } : {}),
              },
            })
        },
      }),
  )
}
