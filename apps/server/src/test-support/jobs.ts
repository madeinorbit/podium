/**
 * TEST HELPERS FOR BACKGROUND JOBS (POD-7291). A kind's own test uses these to prove what the
 * design asks of every handler: it may run twice, it may crash between an outside effect and
 * its finish. Running a kind once across
 * two processes is the core-process cluster's (`core-test-cluster.ts`, `scheduleTestJob` and
 * `jobRuns`).
 */

import type { WorkspaceIdentity } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../api-services'
import { ledgerFor } from '../ledger-composition'
import type { JobKinds } from '../modules/jobs/kinds'
import {
  JobRunner,
  type JobRunnerOptions,
  type JobRunResult,
  type JobStoreHold,
} from '../modules/jobs/runner'
import type { StoreDatabase } from '../store'
import { GLOBAL_CONTEXT } from '../store/executor/transaction-context'
import { INSTALL_JOB_SCOPE, type ScheduleJobRow } from '../store/jobs'

export interface RunJobTarget {
  readonly kind: string
  /** Default: an install-level job. */
  readonly workspace?: ScheduleJobRow['workspace']
  readonly key?: string
  /** Default: a runner of its own. */
  readonly holder?: string
  /** Lane `identity`: the workspace's identity seam (POD-7947). */
  readonly identity?: WorkspaceIdentity
  /** The workspace's api services, the run's `ctx.services` (POD-8471). Default: none. */
  readonly services?: () => Promise<ApiServices>
}

/** What a runner of `lane` needs to serve the job's workspace (POD-8092, POD-7947). */
function bound(lane: string, workspace: string, target: RunJobTarget) {
  if (lane !== 'identity') return {}
  const identity = target.identity
  if (!identity) throw new Error(`job ${target.kind} runs on lane identity: pass identity`)
  return {
    workspaces: () => [workspace as WorkspaceId],
    identityOf: async () => ({ identity, release: () => undefined }),
  }
}

/**
 * A job's store in a test, composed as the background worker composes it (POD-9189): the change
 * log attached and the ledger over it, on the test's own store object, which stays open. From
 * here the store refuses a write of a synced row outside a change-log commit, the test's own
 * later writes included: seed such rows before the first run, or commit them.
 */
export async function composedJobStore(
  database: Pick<StoreDatabase, 'workspace'>,
  workspaceId: WorkspaceId,
): Promise<JobStoreHold> {
  const store = await database.workspace(workspaceId)
  await store.attachChangeLog()
  ledgerFor(store, { now: Date.now, effectExecutors: { get: () => undefined } })
  return { store, release: () => undefined }
}

/** A job runner of a test; without a `workspaceStore`, over {@link composedJobStore}. */
export function testRunner(
  options: Omit<JobRunnerOptions, 'workspaceStore'> &
    Partial<Pick<JobRunnerOptions, 'workspaceStore'>>,
): JobRunner {
  return new JobRunner({
    workspaceStore: async (id) => await composedJobStore(options.database, id),
    ...options,
  })
}

/** A runner over `kinds` that never polls: tests call `runNow`. */
export function testJobRunner(
  database: StoreDatabase,
  kinds: JobKinds,
  holder = 'test-runner',
): JobRunner {
  return testRunner({ database, kinds, lane: 'worker', holder })
}

/**
 * Make the row due now, keeping its payload (or create it with none), and run it once. The
 * result is `undefined` when another runner holds the row.
 */
export async function runJobNow(
  database: StoreDatabase,
  kinds: JobKinds,
  target: RunJobTarget,
): Promise<JobRunResult | undefined> {
  const kind = kinds.get(target.kind)
  if (!kind) throw new Error(`unknown job kind '${target.kind}'`)
  const workspace = target.workspace ?? INSTALL_JOB_SCOPE
  const key = target.key ?? ''
  const existing = await database.jobs.get(workspace, target.kind, key)
  if (existing?.holder === null || existing === undefined) {
    await database.jobs.schedule({
      workspace,
      kind: target.kind,
      key,
      lane: kind.lane,
      dueAt: 0,
      payloadJson: existing?.payloadJson ?? null,
    })
  }
  const runner = testRunner({
    database,
    kinds,
    lane: kind.lane,
    ...bound(kind.lane, workspace, target),
    ...(target.services
      ? {
          workspaceStore: async (id: WorkspaceId) => ({
            store: (await composedJobStore(database, id)).store,
            services: target.services,
            release: () => undefined,
          }),
        }
      : {}),
    holder: target.holder ?? `test-runner-${Math.random().toString(36).slice(2, 8)}`,
  })
  try {
    return await runner.runNow(target.kind, workspace, key)
  } finally {
    await runner.close(0)
  }
}

/** Run the job, schedule the same reason again, and run it again: a handler may run twice. */
export async function runJobTwice(
  database: StoreDatabase,
  kinds: JobKinds,
  target: RunJobTarget,
): Promise<readonly [JobRunResult | undefined, JobRunResult | undefined]> {
  const kind = kinds.get(target.kind)
  if (!kind) throw new Error(`unknown job kind '${target.kind}'`)
  const workspace = target.workspace ?? INSTALL_JOB_SCOPE
  const key = target.key ?? ''
  // Finishing a one-shot job deletes its row, so save its reason before the first run.
  const payloadJson = (await database.jobs.get(workspace, target.kind, key))?.payloadJson ?? null
  const first = await runJobNow(database, kinds, target)
  if (first) {
    await database.jobs.schedule({
      workspace,
      kind: target.kind,
      key,
      lane: kind.lane,
      dueAt: 0,
      payloadJson,
    })
  }
  const second = await runJobNow(database, kinds, target)
  return [first, second]
}

/**
 * A process dies between the handler's outside effect and its finish: the handler runs with
 * `ctx.commit` failing after `write` (so the transaction rolls back and nothing finishes), the
 * hold is left to run out by the database's clock, and another runner takes the row and runs it
 * again. Returns that second run. The kind's hold should be short in the test.
 */
export async function crashBetweenEffectAndFinish(
  database: StoreDatabase,
  kinds: JobKinds,
  target: RunJobTarget,
): Promise<JobRunResult | undefined> {
  const kind = kinds.get(target.kind)
  if (!kind) throw new Error(`unknown job kind '${target.kind}'`)
  const workspace = target.workspace ?? INSTALL_JOB_SCOPE
  const key = target.key ?? ''
  await database.jobs.schedule({
    workspace,
    kind: target.kind,
    key,
    lane: kind.lane,
    dueAt: 0,
    payloadJson: (await database.jobs.get(workspace, target.kind, key))?.payloadJson ?? null,
  })
  const claimed = await database.jobs.claim({
    workspace,
    kind: target.kind,
    key,
    lane: kind.lane,
    holder: 'crashed-runner',
    holdMs: kind.holdMs,
  })
  if (!claimed) throw new Error('the job was not due for the crashing runner')
  const store =
    workspace === INSTALL_JOB_SCOPE
      ? undefined
      : (await composedJobStore(database, workspace)).store
  const crash = new Error('the process died before the finish')
  const parsed = kind.payload.safeParse(
    claimed.payloadJson === null ? undefined : JSON.parse(claimed.payloadJson),
  )
  if (!parsed.success) throw new Error('the payload does not match its schema')
  await kind
    .run({
      kind: kind.kind,
      key,
      workspaceId: store?.workspaceId,
      store,
      database,
      services: target.services,
      machineQueries: undefined,
      identity: kind.lane === 'identity' ? target.identity : undefined,
      payload: parsed.data,
      attempt: claimed.attempt,
      maxItems: kind.maxItems,
      signal: new AbortController().signal,
      checkpoint: async (write) =>
        await (store ? store.transact(write) : database.transactFor(GLOBAL_CONTEXT, write)),
      commit: async (write) => {
        const transact = (fn: () => Promise<unknown>) =>
          store ? store.transact(fn) : database.transactFor(GLOBAL_CONTEXT, fn)
        await transact(async () => {
          await write()
          throw crash
        })
        throw crash
      },
    })
    .catch((error: unknown) => {
      if (error !== crash) throw error
    })
  // The crashed runner's hold runs out by the database's clock.
  const deadline = Date.now() + kind.holdMs + 10_000
  for (;;) {
    const takeover = testRunner({
      database,
      kinds,
      lane: kind.lane,
      ...bound(kind.lane, workspace, target),
      ...(target.services && store
        ? {
            workspaceStore: async () => ({
              store,
              services: target.services,
              release: () => undefined,
            }),
          }
        : {}),
      holder: 'takeover-runner',
    })
    const result = await takeover
      .runNow(target.kind, workspace, key)
      .finally(() => takeover.close(0))
    if (result) return result
    if (Date.now() > deadline) throw new Error('the crashed hold never ran out')
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, kind.holdMs / 4)))
  }
}
