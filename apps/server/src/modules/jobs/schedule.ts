/**
 * SCHEDULE A BACKGROUND JOB (POD-7291; POD-6954 design 4.7).
 *
 * Called inside the transaction that creates the reason for the job, so the job exists exactly
 * when the reason does: insert the row, or move the existing row's due time earlier and replace
 * its payload (`store/jobs.ts`). After the commit it wakes the runners of every process through
 * the wake-up hub's job signal, so a job due now starts within the wake-up latency rather than
 * at the next poll. The row is an install table's, so scheduling writes no change-log row.
 */
import type { WorkspaceId } from '@podium/model'
import type { StoreDatabase } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { INSTALL_JOB_SCOPE, JOB_PAYLOAD_MAX_BYTES } from '../../store/jobs'
import type { JobKindRef } from './kinds'

/** When the job is due: epoch ms (`at`, the database's clock), or a delay from now. */
export type JobDue = { readonly at: number } | { readonly delayMs: number }

export interface ScheduleJobOptions<Payload> {
  /** The workspace whose work it is; omitted for an install-level job. */
  readonly workspaceId?: WorkspaceId
  /** One row per (workspace, kind, key). Default `''`: one per workspace. */
  readonly key?: string
  readonly payload: Payload
  /** Default: now. */
  readonly due?: JobDue
}

/**
 * Schedule `kind`. Inside an open transaction it joins it; the wake-up waits for the commit.
 * Returns the row's due time after the upsert (the earlier one wins).
 */
export async function scheduleJob<Payload>(
  database: StoreDatabase,
  kind: JobKindRef<Payload>,
  options: ScheduleJobOptions<Payload>,
): Promise<number | null> {
  if (kind.selfHostedOnly && !database.capabilities.serverUpdates) {
    throw new Error(`job ${kind.kind} is only available on a self-hosted server`)
  }
  const parsed = kind.payload.safeParse(options.payload)
  if (!parsed.success) throw new Error(`job ${kind.kind}: the payload does not match its schema`)
  const payloadJson = options.payload === undefined ? null : JSON.stringify(options.payload)
  if (payloadJson !== null && Buffer.byteLength(payloadJson) > JOB_PAYLOAD_MAX_BYTES) {
    throw new Error(
      `job ${kind.kind}: the payload is over ${JOB_PAYLOAD_MAX_BYTES} bytes; name the data instead`,
    )
  }
  const workspace = options.workspaceId ?? INSTALL_JOB_SCOPE
  const due = options.due ?? { delayMs: 0 }
  const { dueAt } = await database.jobs.schedule({
    workspace,
    kind: kind.kind,
    key: options.key ?? '',
    lane: kind.lane,
    ...('at' in due ? { dueAt: due.at } : { delayMs: due.delayMs }),
    payloadJson,
  })
  afterCommit(() => database.wakeUps.publishJob(workspace), `job wake-up ${kind.kind}`)
  return dueAt
}

/** Wake saved reasons in the transaction that removes what they were waiting for. */
export async function wakeJobKind(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
  kind: JobKindRef,
): Promise<void> {
  if ((await database.jobs.wake(workspaceId, kind.kind)) === 0) return
  afterCommit(() => database.wakeUps.publishJob(workspaceId), `job wake-up ${kind.kind}`)
}
