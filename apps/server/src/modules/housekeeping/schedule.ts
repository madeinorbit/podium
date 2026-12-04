/** Housekeeping reasons are saved jobs; no workspace is polled to discover its deadlines. */
import type { WorkspaceId } from '@podium/model'
import type { StoreDatabase } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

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
] as const
export type HousekeepingName = (typeof HOUSEKEEPING_NAMES)[number]

export const MACHINE_HOUSEKEEPING: ReadonlyMap<HousekeepingName, string> = new Map([
  ['issue-auto-archive', 'POD-7301/POD-7303'],
  ['session-auto-archive', 'POD-7301'],
  ['worktree-gc', 'POD-7303'],
  ['connect-scans', 'POD-7303'],
  ['automation-fires', 'POD-7301'],
  ['steward-poll', 'POD-7301'],
])

export function housekeepingJob(name: HousekeepingName): JobKindRef<undefined> {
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
  if (name === 'message-expiry') {
    const ref = housekeepingJob(name)
    const result = await database.jobs.schedule(
      {
        workspace: workspaceId,
        kind: ref.kind,
        key: '',
        lane: ref.lane,
        dueAt: at,
        payloadJson: null,
      },
      { onlyEarlier: true },
    )
    if (result.dueAt !== null)
      afterCommit(() => database.wakeUps.publishJob(workspaceId), 'message expiry wake-up')
    return
  }
  await scheduleJob(database, housekeepingJob(name), {
    workspaceId,
    key,
    payload: undefined,
    due: { at },
  })
}

/** Called in the provisioning transaction. Existing rows keep their due dates. */
export async function seedHousekeepingJobs(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
): Promise<void> {
  for (const name of [
    'event-log-prune',
    'change-log-prune',
    'maintenance-commands-prune',
    'applied-mutations-prune',
  ] as const) {
    // Provisioning runs at boot as well: do not advance an already scheduled recurrence.
    if ((await database.jobs.get(workspaceId, housekeepingJob(name).kind, '')) === undefined)
      await scheduleHousekeeping(database, workspaceId, name)
  }
}
