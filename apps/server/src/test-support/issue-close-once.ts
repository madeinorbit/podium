/**
 * A CLOSE PARKS THE CLOSER'S SESSIONS ONCE (POD-8114). The close and every park it makes are ONE
 * write transaction of the workspace: `IssueCrud.update` drafts the row, and its `afterWrite`
 * calls `IssueSessionRows.stopClosedIssue` on the close's own writer (POD-8156), which parks each
 * of the closer's running sessions on the issue (its row and its `session.park` command) and asks
 * "free if unused" for the worktree. A second close reads the issue already closed and parks
 * nothing; a close whose transaction rolls back leaves no park.
 *
 * The fixture: one issue with a worktree on `machineId`, owned by the workspace's first
 * administrator, and `sessions` running sessions of that person bound to it. The effect is
 * counted from the saved machine commands, every state included.
 */

import {
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  type IssueId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import type { IssueService } from '../modules/issues/service'
import type { SessionStore } from '../store'
import { seedSessionRow } from './session-row-seed'
import { storeSql } from './store-sql'

export const CLOSE_REPO = '/srv/close-once'
export const CLOSE_WORKTREE = `${CLOSE_REPO}/.worktrees/close-once`

/** The fixture's session ids, `count` of them, with an optional tag for a second person's. */
export const closeSessionIds = (count: number, tag = 'own'): SessionId[] =>
  Array.from({ length: count }, (_, index) => asSessionId(`close-once-${tag}-${index}`))

export interface CloseFixture {
  readonly issueId: IssueId
  readonly owner: UserId
  readonly sessionIds: readonly SessionId[]
}

/** The issue and its running sessions, written through the real issue service. */
export async function seedCloseFixture(
  store: SessionStore,
  issues: Pick<IssueService, 'crud' | 'reports'>,
  input: { machineId: MachineId; sessions: number; owner?: UserId },
): Promise<CloseFixture> {
  const admin = await store.users.earliestAdmin()
  if (!admin) throw new Error('the close fixture needs an administrator')
  const owner = input.owner ?? asUserId(admin.id)
  const writer = issues.reports.store.serverWriter
  const created = await issues.crud.create(writer, {
    repoPath: CLOSE_REPO,
    machineId: input.machineId,
    title: 'Close once',
    startNow: false,
    ownerUserId: owner,
  })
  await issues.crud.update(writer, created.id, {
    worktreePath: CLOSE_WORKTREE,
    branch: 'issue/close-once',
  })
  const sessionIds = closeSessionIds(input.sessions)
  for (const sessionId of sessionIds) await seedRunning(store, sessionId, owner, created.id, input)
  return { issueId: asIssueId(created.id), owner, sessionIds }
}

/** One running session of `owner` on the fixture's issue and worktree. */
export async function seedRunning(
  store: SessionStore,
  sessionId: SessionId,
  owner: UserId,
  issueId: IssueId,
  input: { machineId: MachineId },
): Promise<void> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: sessionId,
    ownerUserId: owner,
    agentKind: 'claude-code',
    cwd: CLOSE_WORKTREE,
    title: 'Close once session',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: `podium-${sessionId}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    finalActivityAt: '2026-12-01T00:00:00.000Z',
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: asMachineId(input.machineId),
    issueId,
  })
}

/** Every saved command of `kind` in `partition`, whatever its state. */
async function commandCount(store: SessionStore, kind: string, partition: string) {
  const row = await storeSql(store).get<{ n: number | string }>(
    sql`SELECT COUNT(*) AS n FROM machine_commands
        WHERE workspace_id = ${store.workspaceId} AND kind = ${kind} AND partition_key = ${partition}`,
  )
  return Number(row?.n ?? 0)
}

/** How many `session.park` commands each session has, in the order given. */
export async function parksOf(
  store: SessionStore,
  sessionIds: readonly SessionId[],
): Promise<number[]> {
  return await Promise.all(
    sessionIds.map(
      async (sessionId) => await commandCount(store, 'session.park', `session:${sessionId}`),
    ),
  )
}

/** The `worktree.free` commands of the fixture's worktree, whatever their state. */
export async function freesOf(store: SessionStore): Promise<number> {
  return await commandCount(store, 'worktree.free', `worktree:${CLOSE_WORKTREE}`)
}

/**
 * The effect, as one number: how many parks EVERY session has, when they all have the same
 * number; -1 when they differ (one session parked twice, or one never).
 */
export async function uniformParks(
  store: SessionStore,
  sessionIds: readonly SessionId[],
): Promise<number> {
  const parks = await parksOf(store, sessionIds)
  return parks.every((count) => count === parks[0]) ? (parks[0] ?? 0) : -1
}
