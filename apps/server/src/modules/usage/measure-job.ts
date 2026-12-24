/**
 * THE STORAGE COUNT (POD-8505, POD-9213): a full pass lists a workspace's files page by page and
 * corrects their charges, `everyMs` after the last pass started and never sooner, whatever
 * schedules the job. Uploads, deletions and moves keep the sums exact between passes
 * (`workspace-lifecycle.ts`); a pass finds what they do not see: files written without a
 * reservation, and files whose accounting was lost with its process.
 *
 * ONE PAGE is one run. Its listing is outside every transaction; one short commit then compares
 * it with the stored charges of its key range and writes the rows that differ, so an unchanged
 * page writes no charge. Two things can happen during a listing:
 *
 * - an upload or a move charges a key: its generation is not below the page's, and the page
 *   leaves that key alone;
 * - a release removes a key the listing still saw: the page is listed again, at most
 *   {@link PAGE_REPEATS} times. After that it is applied as it is, which can charge a deleted
 *   file until the next pass, never miss a stored one.
 *
 * The end of a workspace import owes a pass (`WorkspaceUsageStatements.owe`): the next one starts
 * at once, or after the pass in progress. The spool of an import is not the workspace's own
 * storage and is never charged.
 */
import { type BlobKey, blobKey } from '@podium/blob-store'
import { systemWriteQueries, workspaceQueries } from '../../store/executor/sync-drizzle'
import { UploadChargeStatements } from '../../store/upload-charges'
import { WorkspaceUsageStatements } from '../../store/workspace-usage'
import { systemWrite } from '../../workspace-lifecycle'
import { fileJobStorage } from '../files/job-storage'
import type { JobKinds, JobOutcome, JobRunContext } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { SPOOL_ROOT } from '../workspace-import/spool'
import { USAGE_MEASURE_JOB, USAGE_PRUNE_JOB, type UsageMeasureState } from './measure-ref'

export const DEFAULT_USAGE_MEASURE_HOURS = 6
const HOUR_MS = 60 * 60_000
/** How often one page is listed again because of releases during its listing. */
export const PAGE_REPEATS = 3

export async function runUsageMeasure(
  ctx: JobRunContext<UsageMeasureState>,
  everyMs: number,
  now: () => number = Date.now,
): Promise<JobOutcome | undefined> {
  const workspace = ctx.workspaceId
  if (!workspace || ctx.key !== workspace)
    throw new Error('usage.measure requires its workspace id as the job key')
  const statements = new WorkspaceUsageStatements(ctx.database.queries.db)
  const charges = new UploadChargeStatements(ctx.database.queries.db)
  // Accounting must still finish under suspension. Only these short commits carry the pass;
  // listing and row estimation run before a transaction is opened.
  const queries = systemWriteQueries(ctx.database.queries, workspace, systemWrite)
  const scheduleMeasure = async (payload: UsageMeasureState, delayMs: number) =>
    await scheduleJob(ctx.database, USAGE_MEASURE_JOB, {
      workspaceId: workspace,
      key: workspace,
      payload,
      due: { delayMs },
    })
  /** How long until the pass after the one started at `measuredAt` may start. */
  const untilNext = (measuredAt: string) =>
    Math.min(everyMs, Math.max(0, Date.parse(measuredAt) + everyMs - now()))

  if (ctx.payload === undefined) {
    const last = await statements.read(workspace)
    if (last && last.uploadGeneration > 0) {
      const delayMs = untilNext(last.measuredAt)
      if (delayMs > 0) return { again: { delayMs } }
    }
  }
  const usage =
    ctx.payload === undefined
      ? await queries.createOrJoinTransaction(
          async () =>
            await ctx.checkpoint(async () => {
              const at = new Date(now()).toISOString()
              await statements.ensure(workspace, at)
              const begun = await statements.begin(workspace, at)
              // The pass has started: a failed first page goes on with it, and starts no other.
              await scheduleMeasure({}, everyMs)
              await scheduleJob(ctx.database, USAGE_PRUNE_JOB, {
                workspaceId: workspace,
                key: workspace,
                payload: undefined,
              })
              return begun
            }),
        )
      : await statements.begin(workspace)

  const after = ctx.payload?.after === undefined ? undefined : blobKey(ctx.payload.after)
  const listed: { key: BlobKey; size: number }[] = []
  ctx.signal.throwIfAborted()
  const files = fileJobStorage(ctx.database).files.forWorkspace(workspace)
  for await (const entry of files.list(undefined, { after, limit: ctx.maxItems })) {
    ctx.signal.throwIfAborted()
    listed.push({ key: entry.key, size: entry.size })
    if (listed.length === ctx.maxItems) break
  }
  const through = listed.length === ctx.maxItems ? listed.at(-1)?.key : undefined
  const entries = listed.filter(({ key }) => !key.startsWith(`${SPOOL_ROOT}/`))
  // Counts may scan a large workspace: keep them outside the short write transaction too.
  const rowBytes =
    through === undefined
      ? await statements.measureRows(workspaceQueries(ctx.database.queries, workspace).db)
      : 0
  ctx.signal.throwIfAborted()

  return await queries.createOrJoinTransaction(
    async () =>
      await ctx.commit(
        async () => {
          const locked = await statements.lock(workspace)
          const repeats = ctx.payload?.repeats ?? 0
          if (locked.releasedUploadBytes !== usage.releasedUploadBytes && repeats < PAGE_REPEATS) {
            await scheduleMeasure({ ...ctx.payload, repeats: repeats + 1 }, 0)
            return 'more' as const
          }
          const measured = locked.measuredUploadGeneration
          const page = { after, through, before: usage.uploadGeneration, entries }
          await statements.adjust(workspace, await charges.reconcile(workspace, measured, page))
          if (through !== undefined) {
            await scheduleMeasure({ after: through }, 0)
            return 'more' as const
          }
          await statements.publish(workspace, await charges.totals(workspace, measured), rowBytes)
          await scheduleMeasure(undefined, untilNext(locked.measuredAt))
          return 'done' as const
        },
        (outcome) => outcome,
      ),
  )
}

export function defineUsageMeasureJob(
  registry: JobKinds,
  { measureEveryHours = DEFAULT_USAGE_MEASURE_HOURS, maxItems = 1000, now = Date.now } = {},
) {
  // LEGACY(remove-after: 2027-03): removes the old generations a build before POD-9213 left; without it they stay until the workspace's purge.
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
