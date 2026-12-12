/** Housekeeping reasons are saved jobs; no workspace is polled to discover its deadlines. */
import type { WorkspaceId } from '@podium/model'
import type { StoreDatabase } from '../../store'
import type { TransactionUnit } from '../../store/executor/context'
import { afterCommit, openSpanFrame, postCommit } from '../../store/executor/executor'
import type { CommitRegistration } from '../../store/executor/post-commit'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { USAGE_MEASURE_JOB } from '../usage/measure-ref'
import { PROJECTOR_LAG_JOB } from './projector-lag'

export const HOUSEKEEPING_INTERVAL_MS = 60 * 60_000
export const HOUSEKEEPING_NAMES = [
  'message-expiry',
  'event-log-prune',
  'change-log-prune',
  'maintenance-commands-prune',
  'applied-mutations-prune',
  'queued-messages-expiry',
  'issue-auto-archive',
  'session-auto-archive',
  'worktree-gc',
  'automation-fires',
  'steward-poll',
  'connect-scans',
  'projector-lag',
] as const
export type HousekeepingName = (typeof HOUSEKEEPING_NAMES)[number]
export type NoPayloadHousekeepingName = Exclude<HousekeepingName, 'projector-lag'>

interface ScheduledReason {
  readonly at: number
  readonly registration: CommitRegistration
  readonly previous?: ScheduledReason
}
// Transaction-local work memo, not a row cache. Registration liveness preserves
// savepoint rollback: an aborted earlier deadline cannot hide the parent's reason.
const scheduled = new WeakMap<TransactionUnit, Map<string, ScheduledReason>>()

export const MACHINE_HOUSEKEEPING: ReadonlyMap<HousekeepingName, string> = new Map([
  ['issue-auto-archive', 'POD-7301/POD-7303'],
  ['session-auto-archive', 'POD-7301'],
  ['connect-scans', 'POD-7303'],
  ['automation-fires', 'POD-7301'],
  ['steward-poll', 'POD-7301'],
])

export function housekeepingJob(name: 'projector-lag'): typeof PROJECTOR_LAG_JOB
export function housekeepingJob(name: NoPayloadHousekeepingName): JobKindRef<undefined>
export function housekeepingJob(name: HousekeepingName): JobKindRef<unknown>
export function housekeepingJob(name: HousekeepingName): JobKindRef<unknown> {
  if (name === 'projector-lag') return PROJECTOR_LAG_JOB
  return {
    kind: `housekeeping.${name}`,
    lane: MACHINE_HOUSEKEEPING.has(name) ? 'machine-link' : 'worker',
    payload: NO_PAYLOAD,
  }
}

export async function scheduleHousekeeping(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
  name: HousekeepingName,
  key = '',
  at = 0,
): Promise<void> {
  const frame = openSpanFrame()
  let memo: Map<string, ScheduledReason> | undefined
  let previous: ScheduledReason | undefined
  const memoKey = JSON.stringify([workspaceId, name, name === 'message-expiry' ? '' : key])
  if (frame) {
    memo = scheduled.get(frame.unit)
    if (!memo) {
      memo = new Map()
      scheduled.set(frame.unit, memo)
    }
    previous = memo.get(memoKey)
    while (previous && !previous.registration.live()) previous = previous.previous
    if (previous && previous.at <= at) return
  }
  if (name === 'message-expiry' || name === 'connect-scans') {
    const ref = housekeepingJob(name)
    const result = await database.jobs.schedule(
      {
        workspace: workspaceId,
        kind: ref.kind,
        key: name === 'message-expiry' ? '' : key,
        lane: ref.lane,
        dueAt: at,
        payloadJson: null,
      },
      { onlyEarlier: true },
    )
    if (result.dueAt !== null)
      afterCommit(() => database.wakeUps.publishJob(workspaceId), `${name} wake-up`)
  } else {
    await scheduleJob(database, housekeepingJob(name), {
      workspaceId,
      key,
      payload: undefined,
      due: { at },
    })
  }
  if (memo)
    memo.set(memoKey, {
      at,
      registration: postCommit().effect(() => {}, 'housekeeping producer memo'),
      previous,
    })
}

/** Called in the provisioning transaction. Existing rows keep their due dates. */
export async function seedHousekeepingJobs(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
): Promise<void> {
  // usage.measure has exactly one durable row per workspace, keyed by that workspace id.
  if ((await database.jobs.get(workspaceId, USAGE_MEASURE_JOB.kind, workspaceId)) === undefined)
    await scheduleJob(database, USAGE_MEASURE_JOB, {
      workspaceId,
      key: workspaceId,
      payload: undefined,
    })
  for (const name of [
    'event-log-prune',
    'change-log-prune',
    'maintenance-commands-prune',
    'applied-mutations-prune',
    'projector-lag',
  ] as const) {
    // Provisioning runs at boot as well: do not advance an already scheduled recurrence.
    const ref = housekeepingJob(name)
    const existing = await database.jobs.get(workspaceId, ref.kind, '')
    if (existing === undefined) await scheduleHousekeeping(database, workspaceId, name)
    else if (existing.lane !== ref.lane) {
      // A kind moved off machine links must take its saved sample and due date with it.
      await database.jobs.schedule({
        workspace: workspaceId,
        kind: ref.kind,
        key: '',
        lane: ref.lane,
        dueAt: existing.dueAt ?? 0,
        payloadJson: existing.payloadJson,
      })
      afterCommit(() => database.wakeUps.publishJob(workspaceId), 'housekeeping lane wake-up')
    }
  }
}
