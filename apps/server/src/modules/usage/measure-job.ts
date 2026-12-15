/** Bounded storage measurement: every blob operation is outside the final transaction. */
import { type BlobKey, blobKey } from '@podium/blob-store'
import { systemWriteQueries, workspaceQueries } from '../../store/executor/sync-drizzle'
import { UploadChargeStatements } from '../../store/upload-charges'
import { WorkspaceUsageStatements } from '../../store/workspace-usage'
import { systemWrite } from '../../workspace-lifecycle'
import { fileJobStorage } from '../files/job-storage'
import type { JobKinds, JobRunContext } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { USAGE_MEASURE_JOB, USAGE_PRUNE_JOB, type UsageMeasureState } from './measure-ref'

export const DEFAULT_USAGE_MEASURE_HOURS = 6
const HOUR_MS = 60 * 60_000

export async function runUsageMeasure(
  ctx: JobRunContext<UsageMeasureState>,
  everyMs: number,
  now: () => number = Date.now,
): Promise<undefined> {
  const workspace = ctx.workspaceId
  if (!workspace || ctx.key !== workspace)
    throw new Error('usage.measure requires its workspace id as the job key')
  const statements = new WorkspaceUsageStatements(ctx.database.queries.db)
  const charges = new UploadChargeStatements(ctx.database.queries.db)
  // Accounting must still finish under suspension. Only these short commits carry the pass;
  // listing and row estimation run before a transaction is opened.
  const queries = systemWriteQueries(ctx.database.queries, workspace, systemWrite)
  const commit: typeof ctx.commit = async (write, outcome) =>
    await queries.createOrJoinTransaction(async () => await ctx.commit(write, outcome))
  // LEGACY(remove-after: 2027-03): restart checkpoints without a release baseline; removing this drops older workers' pages.
  // Restart the listing so
  // releases before this run cannot silently consume reservations behind its cursor.
  let state = ctx.payload?.releasedAtStart === undefined ? undefined : ctx.payload
  let startingUsage = await statements.read(workspace)
  if (!startingUsage || startingUsage.uploadGeneration === startingUsage.measuredUploadGeneration)
    state = undefined
  if (state === undefined) {
    startingUsage = await queries.createOrJoinTransaction(
      async () =>
        await ctx.checkpoint(async () => {
          await statements.ensure(workspace, new Date(now()).toISOString())
          await statements.lock(workspace)
          const usage = await statements.begin(workspace)
          await scheduleJob(ctx.database, USAGE_PRUNE_JOB, {
            workspaceId: workspace,
            key: workspace,
            payload: undefined,
          })
          return usage
        }),
    )
  }
  if (!startingUsage) throw new Error('measurement has no usage row')
  const generation = startingUsage.uploadGeneration
  const acceptedAtStart = state?.acceptedAtStart ?? startingUsage?.acceptedUploadBytes ?? 0
  const releasedAtStart = state?.releasedAtStart ?? startingUsage?.releasedUploadBytes ?? 0
  let blobBytes = state?.blobBytes ?? 0
  let after: BlobKey | undefined = state === undefined ? undefined : blobKey(state.after)
  let listed = 0
  const entries: { key: BlobKey; size: number }[] = []
  ctx.signal.throwIfAborted()
  const files = fileJobStorage(ctx.database).files.forWorkspace(workspace)
  for await (const entry of files.list(undefined, { after, limit: ctx.maxItems })) {
    ctx.signal.throwIfAborted()
    blobBytes += entry.size
    after = entry.key
    listed++
    entries.push({ key: entry.key, size: entry.size })
    if (listed === ctx.maxItems) break
  }
  if (listed === ctx.maxItems && after !== undefined) {
    const payload = { after, blobBytes, acceptedAtStart, releasedAtStart }
    return await commit(async () => {
      await statements.lock(workspace)
      await charges.observe(workspace, generation, entries)
      await scheduleJob(ctx.database, USAGE_MEASURE_JOB, {
        workspaceId: workspace,
        key: workspace,
        payload,
        due: { at: 0 },
      })
    }, 'more')
  }
  // Counts may scan a large workspace: keep them outside the short write transaction too.
  const rowBytes = await statements.measureRows(
    workspaceQueries(ctx.database.queries, workspace).db,
  )
  ctx.signal.throwIfAborted()
  return await commit(async () => {
    await statements.lock(workspace)
    await charges.observe(workspace, generation, entries)
    const measured = await statements.measured(
      workspace,
      blobBytes,
      rowBytes,
      acceptedAtStart,
      new Date(now()).toISOString(),
      releasedAtStart,
      generation,
    )
    await scheduleJob(ctx.database, USAGE_MEASURE_JOB, {
      workspaceId: workspace,
      key: workspace,
      payload: undefined,
      due: measured ? { delayMs: everyMs } : { at: 0 },
    })
    if (measured)
      await scheduleJob(ctx.database, USAGE_PRUNE_JOB, {
        workspaceId: workspace,
        key: workspace,
        payload: undefined,
      })
  }, 'done')
}

export function defineUsageMeasureJob(
  registry: JobKinds,
  { measureEveryHours = DEFAULT_USAGE_MEASURE_HOURS, maxItems = 1000, now = Date.now } = {},
) {
  registry.define({
    ...USAGE_PRUNE_JOB,
    maxItems: 2000,
    runsWhileSuspended: true,
    run: async (ctx) => {
      const workspace = ctx.workspaceId
      if (!workspace || workspace !== ctx.key)
        throw new Error('usage.prune requires its workspace key')
      const statements = new WorkspaceUsageStatements(ctx.database.queries.db)
      const charges = new UploadChargeStatements(ctx.database.queries.db)
      const usage = await statements.read(workspace)
      if (!usage) return 'done'
      const queries = systemWriteQueries(ctx.database.queries, workspace, systemWrite)
      return await queries.createOrJoinTransaction(
        async () =>
          await ctx.commit(
            async () =>
              await charges.prune(
                workspace,
                usage.measuredUploadGeneration,
                usage.uploadGeneration,
                ctx.maxItems,
              ),
            (removed) => (removed === ctx.maxItems ? 'more' : 'done'),
          ),
      )
    },
  })
  const everyMs = measureEveryHours * HOUR_MS
  return registry.define({
    ...USAGE_MEASURE_JOB,
    maxItems,
    recurring: { everyMs },
    // A suspended workspace's storage is still measured (POD-8505): its commits are system writes.
    runsWhileSuspended: true,
    run: (ctx) => runUsageMeasure(ctx, everyMs, now),
  })
}
