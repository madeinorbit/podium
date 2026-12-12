/**
 * TEST HELPERS FOR BACKGROUND JOBS (POD-7291). A kind's own test uses these to prove what the
 * design asks of every handler: it may run twice, it may crash between an outside effect and
 * its finish, and on a serving loop it stays inside the loop budget. Running a kind once across
 * two processes is the core-process cluster's (`core-test-cluster.ts`, `scheduleTestJob` and
 * `jobRuns`).
 */

import type { WorkspaceIdentity } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../api-services'
import type { JobKinds, JobMachineParts } from '../modules/jobs/kinds'
import { DEFAULT_LOOP_BUDGET_MS, JobRunner, type JobRunResult } from '../modules/jobs/runner'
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
  /** Lane `machine-link`: the workspace's api and live services. Default: none (any use throws). */
  readonly machine?: JobMachineParts
  /** The workspace's api services, the run's `ctx.services` (POD-8471). Default: none. */
  readonly services?: () => Promise<ApiServices>
}

/**
 * The parts of a test runner on lane `machine-link` that holds no live composition: they name the
 * workspace and throw at any other use, so a kind that reaches them says so.
 */
function noMachine(workspace: string): JobMachineParts {
  return new Proxy({ workspaceId: workspace } as unknown as JobMachineParts, {
    get: (target, property) => {
      if (property === 'workspaceId' || property === 'then') return Reflect.get(target, property)
      throw new Error(`this test runner holds no live composition: ctx.machine.${String(property)}`)
    },
  })
}

/**
 * A machine-link runner's options for one workspace live in the test (POD-8092): it serves that
 * workspace, and a run gets `machine` (default: {@link noMachine}) and holds nothing.
 */
export function linkedTo(
  workspace: string,
  machine?: JobMachineParts,
): {
  workspaces: () => readonly WorkspaceId[]
  machineOf: (id: WorkspaceId) => { machine: JobMachineParts; release(): void } | undefined
} {
  return {
    workspaces: () => [workspace as WorkspaceId],
    machineOf: (id) =>
      id === workspace
        ? { machine: machine ?? noMachine(workspace), release: () => undefined }
        : undefined,
  }
}

/** What a runner of `lane` needs to serve the job's workspace (POD-8092, POD-7947). */
function bound(lane: string, workspace: string, target: RunJobTarget) {
  if (lane === 'machine-link') return linkedTo(workspace, target.machine)
  if (lane !== 'identity') return {}
  const identity = target.identity
  if (!identity) throw new Error(`job ${target.kind} runs on lane identity: pass identity`)
  return {
    workspaces: () => [workspace as WorkspaceId],
    identityOf: async () => ({ identity, release: () => undefined }),
  }
}

/** A runner over `kinds` that never polls: tests call `runNow`. */
export function testJobRunner(
  database: StoreDatabase,
  kinds: JobKinds,
  holder = 'test-runner',
): JobRunner {
  return new JobRunner({ database, kinds, lane: 'worker', holder })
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
  const runner = new JobRunner({
    database,
    kinds,
    lane: kind.lane,
    // A machine-link or identity runner serves the job's workspace (POD-8092, POD-7947).
    ...bound(kind.lane, workspace, target),
    ...(target.services
      ? {
          workspaceStore: async (id: WorkspaceId) => ({
            store: await database.workspace(id),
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
  const store = workspace === INSTALL_JOB_SCOPE ? undefined : await database.workspace(workspace)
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
      machine: undefined,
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
    const takeover = new JobRunner({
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

/**
 * Fail when a run kept the event loop from turning longer than the serving loop's budget. For
 * a kind flagged `needsMachineLink`, whose runs share the loop that serves requests.
 */
export function expectWithinLoopBudget(
  result: JobRunResult | undefined,
  budgetMs = DEFAULT_LOOP_BUDGET_MS,
): void {
  if (!result) throw new Error('the job did not run')
  if (result.maxLoopBlockMs > budgetMs) {
    throw new Error(
      `job ${result.kind} blocked the loop for ${Math.round(result.maxLoopBlockMs)} ms; ` +
        `the budget is ${budgetMs} ms`,
    )
  }
}
