/** Real rows shared by the mail move reaction's store and Core-process tests. */
import { asIssueId, asSessionId, asThreadId, asUserId, type MachineId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { z } from 'zod'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionStore } from '../store'
import { issueRowFixture } from './issue-row'
import { seedMessage } from './seed-message'
import { seedSessionRow } from './session-row-seed'

export const MAIL_MOVE_A = asIssueId('mail-move-a')
export const MAIL_MOVE_B = asIssueId('mail-move-b')
export const MAIL_MOVE_SESSION = asSessionId('mail-move-session')
export const MAIL_MOVE_MESSAGE = 'mail-move-message'
export const MAIL_MOVE_JOB = 'test.mail-move'

export const MailMove = z.object({ kind: z.enum(['session', 'cwd', 'worktree']) }).strict()
export type MailMove = z.infer<typeof MailMove>

export async function seedMailMove(
  store: SessionStore,
  machineId: MachineId,
  inferred = false,
): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('mail move fixture needs an administrator')
  await store.repos.addRepo('/mail-move', machineId)
  for (const [index, id] of [MAIL_MOVE_A, MAIL_MOVE_B].entries()) {
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRowFixture({
        id,
        seq: index + 1,
        repoPath: '/mail-move',
        repoId: undefined,
        machineId,
        ownerUserId: owner.id,
        createdByActor: owner.id,
        createdByOnBehalfOf: owner.id,
        parentId: null,
        blockedBy: [],
        worktreePath: `/mail-move/${index === 0 ? 'a' : 'b'}`,
        deletedAt: null,
      }),
    )
  }
  await seedSessionRow(store, fixtureWriteScope(), {
    id: MAIL_MOVE_SESSION,
    ownerUserId: asUserId(owner.id),
    agentKind: 'claude-code',
    cwd: '/mail-move/a',
    issueId: inferred ? null : MAIL_MOVE_A,
    title: 'Moving session',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'hibernated',
    exitCode: null,
    durableLabel: 'podium-mail-move',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastActiveAt: '2026-12-01T00:00:00.000Z',
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
  })
  await seedMessage(store.messages, {
    id: MAIL_MOVE_MESSAGE,
    threadId: asThreadId(MAIL_MOVE_MESSAGE),
    inReplyTo: null,
    fromKind: 'system',
    fromName: 'mail-move-test',
    fromSession: null,
    fromIssue: null,
    toKind: 'issue',
    toId: MAIL_MOVE_A,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: 'Waiting for the old issue',
    expiresAt: null,
    createdAt: new Date().toISOString(),
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  })
}

/** A repository write through the ordinary capture path; no service announcement. */
export async function applyMailMove(store: SessionStore, move: MailMove): Promise<void> {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('mail move needs the writing composition')
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) => await writeMailMove(store, move, scope),
  })
}

async function writeMailMove(
  store: SessionStore,
  move: MailMove,
  scope: WriteScope,
): Promise<void> {
  if (move.kind === 'worktree') {
    const row = await store.issues.getIssueLive(MAIL_MOVE_A)
    if (!row) throw new Error('mail move fixture issue is missing')
    await store.issues.upsertIssue(scope, {
      ...row,
      worktreePath: '/mail-move/elsewhere',
    })
    return
  }
  const row = await store.sessions.getSession(MAIL_MOVE_SESSION)
  if (!row) throw new Error('mail move fixture session is missing')
  await seedSessionRow(store, scope, {
    ...row,
    issueId: move.kind === 'cwd' ? null : MAIL_MOVE_B,
    cwd: '/mail-move/b',
  })
}
