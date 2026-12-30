/**
 * THE CLOUD MACHINE JOBS: THE SCHEDULING HALF (POD-8516; design record
 * docs/design/cloud-machines.md 5.5).
 *
 * A cloud command writes its row and schedules its job in one transaction (`machines.ts`); the
 * background worker runs the job (`jobs.ts`), which calls the control plane outside any
 * transaction. This module imports no handler, so a command can schedule without loading the
 * jobs' module.
 *
 * - `cloud-machine-create`, `-wake`, `-sleep` and `-delete`: one row per machine and kind (key:
 *   the machine id) while pending; a second schedule of the same kind joins the first and
 *   replaces its payload, the generation the job acts for.
 * - `cloud-machine-reconcile`: one recurring row per workspace that has a cloud machine (key
 *   ''), every five minutes.
 */
import type { MachineId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

/** The generation of `cloud_machines` the job acts for. */
export const CloudMachineJobPayload = z
  .object({
    generation: z.number().int().positive(),
    idle: z
      .object({ idleSince: z.string().datetime(), settingRevision: z.number().int().positive() })
      .optional(),
    /** A delete nobody asked for (`end.ts`): it never goes without a save (POD-9333). */
    byItself: z.literal(true).optional(),
  })
  .strict()
export type CloudMachineJobPayload = z.infer<typeof CloudMachineJobPayload>

/** What a lifecycle job asks of the control plane. */
export type CloudLifecycleKind = 'create' | 'wake' | 'sleep' | 'delete'

const lifecycle = (kind: CloudLifecycleKind): JobKindRef<CloudMachineJobPayload> =>
  Object.freeze({
    kind: `cloud-machine-${kind}`,
    lane: 'worker',
    payload: CloudMachineJobPayload,
  })

export const CLOUD_MACHINE_JOBS = {
  create: lifecycle('create'),
  wake: lifecycle('wake'),
  sleep: lifecycle('sleep'),
  delete: lifecycle('delete'),
} as const satisfies Record<CloudLifecycleKind, JobKindRef<CloudMachineJobPayload>>

export const CLOUD_MACHINE_RECONCILE: JobKindRef<undefined> = Object.freeze({
  kind: 'cloud-machine-reconcile',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/** How often the reconcile job runs (design 5.5). */
export const CLOUD_RECONCILE_EVERY_MS = 5 * 60_000

/** Schedule the job of `kind` for `machineId` at `generation`, due now by default, in the caller's transaction. */
export async function scheduleCloudMachineJob(
  store: Pick<SessionStore, 'database' | 'workspaceId'>,
  kind: CloudLifecycleKind,
  machineId: MachineId,
  generation: number,
  {
    idle,
    byItself,
    delayMs = 0,
  }: Omit<CloudMachineJobPayload, 'generation'> & { delayMs?: number } = {},
): Promise<void> {
  await scheduleJob(store.database, CLOUD_MACHINE_JOBS[kind], {
    workspaceId: store.workspaceId,
    key: machineId,
    payload: { generation, idle, byItself },
    due: { delayMs },
  })
}

/**
 * Schedule the workspace's reconcile, in the caller's transaction; a second call joins it, and the
 * earlier of the two times wins.
 */
export async function scheduleCloudReconcile(
  store: Pick<SessionStore, 'database' | 'workspaceId'>,
  delayMs = CLOUD_RECONCILE_EVERY_MS,
): Promise<void> {
  await scheduleJob(store.database, CLOUD_MACHINE_RECONCILE, {
    workspaceId: store.workspaceId,
    payload: undefined,
    due: { delayMs },
  })
}
