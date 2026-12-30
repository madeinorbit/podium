/**
 * THE MESSAGE DELIVERY JOB INSIDE A CORE (POD-7917, POD-8471): save waiting rows without an
 * attempt (as a send whose process died after its commit leaves them), save a change to sessions
 * through the ordinary write path (every serving process hears it through its local refresh),
 * save an issue whose only member is a parked agent with wake mail waiting for it, and read what
 * this process's delivery job runs did, the rows, their job rows, the queued input and the
 * session's machine commands. Built on the process's store, so any role answers it: a worker-only
 * process writes through the ledger composed for its job store.
 */
import { asIssueId, asSessionId, asThreadId, asUserId, type MachineId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import { MESSAGE_DELIVERY_JOB } from '../modules/messages/delivery-job-schedule'
import { SESSION_DELIVER_KIND, triesPrefix } from '../modules/sessions/deliver-command'
import { SESSION_RUN_KIND, sessionPartition } from '../modules/sessions/run-command'
import type { MessageRow, SessionStore } from '../store'
import { issueRowFixture } from './issue-row'
import { seedMessage } from './seed-message'
import { seedSessionRow } from './session-row-seed'

export type CoreDeliveryOp =
  /** Save stored rows to these sessions or issues, with no attempt. */
  | {
      action: 'seed'
      messages: readonly { id: string; toKind: 'session' | 'issue'; toId: string }[]
    }
  /** Save a change to each session (its last activity), as an ordinary write. */
  | { action: 'touch'; sessionIds: readonly string[] }
  /** This process's delivery job runs since it started. */
  | { action: 'runs' }
  /** The rows' statuses, the `messages.deliver` rows and each session's queued input. */
  | { action: 'state'; ids: readonly string[]; sessionIds: readonly string[] }
  /**
   * Save {@link PARKED_MAIL_ISSUE} on `machineId` with one member, the parked agent
   * {@link PARKED_MAIL_SESSION}, and stored `wake` mail to the issue under `ids`, with no attempt;
   * its delivery job is due now.
   */
  | { action: 'parked'; machineId: string; ids: readonly string[] }
  /** What became of the parked mail: {@link ParkedMailState}. */
  | { action: 'parkedState'; ids: readonly string[] }

/** One run of the delivery job in a process: its target key and its span. */
export interface CoreDeliveryRun {
  readonly key: string
  readonly pid: number
  readonly start: number
  readonly end: number
}

/** Filled by the Core's wrapper of the service's `deliverTarget`. */
export const coreDeliveryRuns: CoreDeliveryRun[] = []

export const PARKED_MAIL_ISSUE = asIssueId('parked-mail-issue')
export const PARKED_MAIL_SESSION = asSessionId('parked-mail-session')
const PARKED_MAIL_FOLDER = '/parked-mail/a'

/** The parked mail's rows: each message, the session's turns and its machine commands. */
export interface ParkedMailState {
  readonly messages: { id: string; deliveryStatus: string; deliveredTo: string | null }[]
  /** The session's queued rows, by id (a row's id is its message's). */
  readonly queued: string[]
  /** Every `session.run` of the session that has not ended, with the machine it is for. */
  readonly runs: { id: string; machineId: string }[]
  /** The `session.deliver` commands of each queued row, by row id, whatever their state. */
  readonly delivers: Record<string, number>
  /** The issue's `messages.deliver` row, if any. */
  readonly job: { dueAt: number | null; holder: string | null } | null
}

function stored(
  id: string,
  toKind: 'session' | 'issue',
  toId: string,
  lifecycle: 'wait' | 'wake' = 'wait',
): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'system',
    fromName: 'core-delivery-test',
    fromSession: null,
    fromIssue: null,
    toKind,
    toId,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle,
    body: `delivery job ${id}`,
    expiresAt: null,
    createdAt: new Date().toISOString(),
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  }
}

async function seedParkedMail(
  store: SessionStore,
  machineId: MachineId,
  ids: readonly string[],
): Promise<void> {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the parked mail fixture needs the writing composition')
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the parked mail fixture needs an administrator')
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) => {
      await store.repos.addRepo('/parked-mail', machineId)
      await store.issues.upsertIssue(
        scope,
        issueRowFixture({
          id: PARKED_MAIL_ISSUE,
          seq: 1,
          repoPath: '/parked-mail',
          repoId: undefined,
          machineId,
          ownerUserId: owner.id,
          createdByActor: owner.id,
          createdByOnBehalfOf: owner.id,
          parentId: null,
          blockedBy: [],
          worktreePath: PARKED_MAIL_FOLDER,
          deletedAt: null,
        }),
      )
      await seedSessionRow(store, scope, {
        id: PARKED_MAIL_SESSION,
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: PARKED_MAIL_FOLDER,
        issueId: PARKED_MAIL_ISSUE,
        title: 'Parked recipient',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        // A conversation to resume: the wake is a `session.run`, not a spawn in its place.
        resumeKind: 'claude-session',
        resumeValue: '0b6f4b8e-6a43-4d0b-9a55-6c2f3d0f8a11',
        status: 'hibernated',
        exitCode: null,
        durableLabel: 'podium-parked-mail',
        createdAt: '2026-12-01T00:00:00.000Z',
        finalActivityAt: '2026-12-01T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      })
    },
  })
  for (const id of ids)
    await seedMessage(store.messages, stored(id, 'issue', PARKED_MAIL_ISSUE, 'wake'))
  // The insert's safety net is 30 s ahead: a trigger makes it due now, as a session change does.
  await store.messages.scheduleDelivery([{ kind: 'issue', id: PARKED_MAIL_ISSUE }], { delayMs: 0 })
}

async function parkedMailState(
  store: SessionStore,
  ids: readonly string[],
): Promise<ParkedMailState> {
  const partition = sessionPartition(PARKED_MAIL_SESSION)
  const queued = (await store.sync.listQueuedMessages(PARKED_MAIL_SESSION)).map(
    (row) => (row as { id: string }).id,
  )
  const delivers: Record<string, number> = {}
  for (const id of ids)
    delivers[id] = (
      await store.machineCommands.ofKindInPartitionWithIdPrefix(
        partition,
        SESSION_DELIVER_KIND,
        triesPrefix('deliver', id),
      )
    ).length
  const job = await store.database.jobs.get(
    store.workspaceId,
    MESSAGE_DELIVERY_JOB.kind,
    `issue:${PARKED_MAIL_ISSUE}`,
  )
  return {
    messages: (await store.messages.getMessages(ids)).map((row) => ({
      id: row.id,
      deliveryStatus: row.deliveryStatus,
      deliveredTo: row.deliveredTo,
    })),
    queued,
    runs: (await store.machineCommands.openAllOfKindInPartition(partition, SESSION_RUN_KIND)).map(
      (row) => ({ id: row.id, machineId: row.machineId }),
    ),
    delivers,
    job: job ? { dueAt: job.dueAt, holder: job.holder } : null,
  }
}

export function coreTestDelivery(store: SessionStore) {
  return async (op: CoreDeliveryOp): Promise<unknown> => {
    if (op.action === 'seed') {
      for (const message of op.messages)
        await seedMessage(store.messages, stored(message.id, message.toKind, message.toId))
      return null
    }
    if (op.action === 'parked') {
      await seedParkedMail(store, op.machineId as MachineId, op.ids)
      return null
    }
    if (op.action === 'parkedState') return await parkedMailState(store, op.ids)
    if (op.action === 'touch') {
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the delivery fixture needs the writing composition')
      await composition.writes.system('boot.reconcile').commit({
        write: async (scope) => {
          for (const id of op.sessionIds) {
            const row = await store.sessions.getSession(asSessionId(id))
            if (!row) throw new Error(`no session ${id}`)
            await seedSessionRow(store, scope, {
              ...row,
              finalActivityAt: new Date().toISOString(),
            })
          }
        },
      })
      return null
    }
    if (op.action === 'runs') return [...coreDeliveryRuns]
    return {
      messages: (await store.messages.getMessages(op.ids)).map((row) => ({
        id: row.id,
        deliveryStatus: row.deliveryStatus,
        deliveredTo: row.deliveredTo,
      })),
      jobs: (await store.database.jobs.ofKind(store.workspaceId, MESSAGE_DELIVERY_JOB.kind)).map(
        (row) => ({ key: row.key, dueAt: row.dueAt, holder: row.holder }),
      ),
      queued: Object.fromEntries(
        await Promise.all(
          op.sessionIds.map(async (id) => [
            id,
            (await store.sync.listQueuedMessages(asSessionId(id))).map(
              (row) => (row as { id?: string }).id ?? null,
            ),
          ]),
        ),
      ),
      now: Date.now(),
    }
  }
}
