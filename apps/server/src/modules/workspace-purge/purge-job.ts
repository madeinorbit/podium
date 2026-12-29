/**
 * THE WORKSPACE PURGE (POD-8495): when a deletion's grace period ends, every row of the workspace
 * goes, and its files one backup retention window later. A tombstone keeps the id.
 *
 * `workspace.purge` is scheduled by the deletion request (POD-8496, `WORKSPACE_PURGE` in
 * `workspace-lifecycle.ts`), one row per workspace, due when the grace period ends. Self-hosted
 * never schedules it: a self-hosted install deletes itself by removing its data folder. Its
 * steps, each safe to run again and resumed from the data, never from memory:
 *
 *   1. `startPurge` (the lifecycle, POD-8496): in one transaction that locks the workspace's feed
 *      row, the `deletion` suspension goes to level `deleting` (every process drains the
 *      workspace and refuses its writes), `purge_started_at` is set and `purge started` written.
 *      From here the deletion cannot be cancelled. A row whose deletion was cancelled stops here.
 *   2. THE VAULT KEY FIRST: the workspace's vault data key and every row sealed under it, in one
 *      transaction, so no stored credential can be opened even if a later step stalls.
 *   3. Every other row, table by table (`store/workspace-purge.ts`): children before parents, at
 *      most 5,000 rows per transaction, each a system write that passes the `deleting` level.
 *   4. The plugins' `onWorkspacePurged` (the platform's own rows, POD-8497), awaited; one that
 *      throws fails the run, which is retried with backoff.
 *   5. In one transaction: the file job is scheduled, the feed row deleted, `deleted_at` set and
 *      `purge finished` written with the per-table counts, and this job's row finished.
 *
 * THE FILES are not deleted by the purge. Hosted object storage keeps no versions, so their
 * bytes are the only restore copy after a mistaken or malicious deletion, as the database
 * backups are for the rows. From the purge on no row names them, every route refuses the
 * workspace and no signed URL is issued for it (POD-8491). `workspace.purge-blobs` deletes them
 * `PODIUM_BLOB_DELETE_DELAY_DAYS` later (the backup retention, one configured number for both):
 * every object listed under the workspace, in bounded runs, then on S3 every unfinished
 * multipart upload under its prefix, then a final listing that must be empty, then
 * `blobs_removed_at` and `blobs removed`. It is an INSTALL-level row keyed by the workspace id:
 * the workspace has no feed row to lock by then, and its own rows are gone.
 *
 * A run that finds `deleted_at` already set (a crash after step 5 committed but before the row
 * was finished, or a repeat) finishes at once.
 */
import type { WorkspaceId } from '@podium/model'
import { z } from 'zod'
import {
  CloudControlPlaneError,
  type CloudRuntimeProvider,
  createCloudRuntimeProviderFromEnv,
} from '../../cloud-runtime'
import type { PodiumPlugin } from '../../plugins'
import type { StoreDatabase } from '../../store'
import { systemWriteQueries } from '../../store/executor/sync-drizzle'
import {
  WorkspacePurgeInstallStatements,
  WorkspacePurgeStatements,
} from '../../store/workspace-purge'
import { systemWrite, WORKSPACE_PURGE } from '../../workspace-lifecycle'
import { blobDeleteDelayDays } from '../files/blob-delete-delay'
import { fileJobStorage, filePassFenced } from '../files/job-storage'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { purgeWorkspaceRows } from './purge-rows'

const DAY_MS = 86_400_000

/**
 * The file job's row: install level, keyed by the workspace's id (see the module comment), its
 * payload the same id.
 */
export const WORKSPACE_PURGE_BLOBS = {
  kind: 'workspace.purge-blobs',
  lane: 'worker',
  payload: z.object({ workspaceId: z.string().min(1) }),
} as const

/** What a purge run reaches outside the database: the plugins whose rows go with it. */
export interface WorkspacePurgeParts {
  readonly plugins: readonly Pick<PodiumPlugin, 'name' | 'onWorkspacePurged'>[]
}

/** Live process parts only, by database, as the file jobs hold their storage. */
const parts = new WeakMap<StoreDatabase, WorkspacePurgeParts>()

/**
 * Give the purge its plugins in a process that runs lane `worker` (the background worker). A
 * purge in a process that was never given them refuses to run rather than skip the platform's
 * rows.
 */
export function bindWorkspacePurge(database: StoreDatabase, given: WorkspacePurgeParts): void {
  parts.set(database, given)
}

function purgeParts(database: StoreDatabase): WorkspacePurgeParts {
  const found = parts.get(database)
  if (!found) throw new Error('workspace.purge requires its plugins (bindWorkspacePurge)')
  return found
}

export interface WorkspacePurgeOptions {
  /** The control plane whose runtimes go; the environment's by default. */
  readonly cloud?: CloudRuntimeProvider
  readonly now?: () => number
  /** Where `PODIUM_BLOB_DELETE_DELAY_DAYS` is read; tests pass their own. */
  readonly env?: NodeJS.ProcessEnv
}

/** The per-table counts a run deleted, by table; the `purge finished` event's detail. */
type Counts = Record<string, number>

export async function runWorkspacePurge(
  ctx: JobRunContext<z.infer<typeof WORKSPACE_PURGE.payload>>,
  options: WorkspacePurgeOptions = {},
): Promise<JobOutcome | undefined> {
  const now = options.now ?? Date.now
  const workspace = ctx.workspaceId
  if (workspace === undefined) throw new Error('workspace.purge is a workspace job')
  const lifecycle = ctx.database.workspaceLifecycle
  // FINISHED ALREADY: no feed row is left to lock, so the row finishes outside a transaction.
  if ((await lifecycle.stateOf(workspace)).deletedAt !== null) return 'done'
  const { plugins } = purgeParts(ctx.database)

  // 1. The `deleting` level, `purge_started_at` and `purge started` (POD-8496's step).
  const started = await lifecycle.startPurge(workspace, ctx.key)
  if (started === 'cancelled') return 'done'

  // Its sandboxes first (POD-9333): only its rows know them, and they cost money while they run.
  await deleteRuntimes(options.cloud ?? createCloudRuntimeProviderFromEnv(), workspace)

  const system = systemWriteQueries(ctx.database.queries, workspace, systemWrite)
  const statements = new WorkspacePurgeStatements(system.db)
  // 2 and 3. The vault key and everything sealed under it first, then every other row.
  const counts: Counts = await purgeWorkspaceRows({
    workspace,
    system,
    install: new WorkspacePurgeInstallStatements(ctx.database.queries.db),
    own: { kind: ctx.kind, key: ctx.key },
    run: async (fn) => await ctx.checkpoint(fn),
    signal: ctx.signal,
  })
  const add = (table: string, n: number) => {
    if (n > 0) counts[table] = (counts[table] ?? 0) + n
  }

  // 4. The plugins' rows, awaited in order. A throw fails the run: it is retried, never skipped.
  for (const plugin of plugins) {
    ctx.signal.throwIfAborted()
    await plugin.onWorkspacePurged?.(workspace)
  }

  // 5. The file job, the feed row, the tombstone and this row's finish, together.
  const at = now()
  const delayMs = blobDeleteDelayDays(options.env) * DAY_MS
  await system.createOrJoinTransaction(
    async () =>
      await ctx.commit(async () => {
        await scheduleJob(ctx.database, WORKSPACE_PURGE_BLOBS, {
          key: workspace,
          payload: { workspaceId: workspace },
          due: { at: at + delayMs },
        })
        await statements.deleteFeed()
        add('sync_feed', 1)
        await lifecycle.markPurged(
          workspace,
          JSON.stringify({
            deleted: counts,
            ...(started === 'resuming' ? { resumed: true } : {}),
            blobsDueAt: at + delayMs,
          }),
        )
      }, 'done'),
  )
  return undefined
}

/**
 * One run of the file job: delete up to `maxItems` listed objects of the workspace; when a
 * listing comes back short, abort the unfinished uploads, and finish once a last listing is empty.
 */
export async function runWorkspacePurgeBlobs(
  ctx: JobRunContext<z.infer<typeof WORKSPACE_PURGE_BLOBS.payload>>,
): Promise<JobOutcome | undefined> {
  if (ctx.workspaceId !== undefined) throw new Error('workspace.purge-blobs is an install job')
  if (ctx.payload.workspaceId !== ctx.key) {
    throw new Error('workspace.purge-blobs is keyed by the workspace it deletes the files of')
  }
  // Only a completed data purge authorizes deleting the retained restore copy.
  const workspace = ctx.payload.workspaceId as WorkspaceId
  const state = await ctx.database.workspaceLifecycle.stateOf(workspace)
  if (state.deletedAt === null) return 'drop'
  const { files, fence } = fileJobStorage(ctx.database)
  try {
    return await fence.runWriter(async () => {
      const store = files.forWorkspace(workspace)
      let listed = 0
      for await (const entry of store.list(undefined, { limit: ctx.maxItems })) {
        ctx.signal.throwIfAborted()
        await store.delete(entry.key)
        listed++
      }
      if (listed >= ctx.maxItems) return 'more'
      const aborted = (await store.abortUnfinishedUploads?.()) ?? 0
      // THE FINAL LISTING: an upload that completed before its abort left an object.
      for await (const _ of store.list(undefined, { limit: 1 })) return 'more'
      return await ctx.commit(async () => {
        await ctx.database.workspaceLifecycle.markBlobsRemoved(
          workspace,
          JSON.stringify({ abortedUploads: aborted }),
        )
      }, 'done')
    })
  } catch (error) {
    if (filePassFenced(error)) return { again: { delayMs: 60_000 } }
    throw error
  }
}

/**
 * Ask the control plane to delete every runtime of the workspace. Nothing is saved: the
 * workspace's data goes. One that is busy or does not answer fails the run, which is tried again.
 */
export async function deleteRuntimes(
  cloud: CloudRuntimeProvider,
  workspace: WorkspaceId,
): Promise<void> {
  if (!cloud.configured) return
  for (const runtime of await cloud.listRuntimes(workspace)) {
    if (runtime.state === 'deleted' || runtime.state === 'deleting') continue
    try {
      await cloud.requestOperation(
        runtime.id,
        { tenantId: workspace, kind: 'delete' },
        `${runtime.id}:workspace-purge`,
      )
    } catch (error) {
      if (!(error instanceof CloudControlPlaneError && error.status === 404)) throw error
    }
  }
}

export function defineWorkspacePurgeJobs(
  registry: JobKinds,
  options: WorkspacePurgeOptions = {},
): void {
  registry.define({
    ...WORKSPACE_PURGE,
    // One run does the whole purge; a batch is bounded by PURGE_BATCH, not by this.
    maxItems: 1,
    held: true,
    runsWhileSuspended: true,
    // A failing plugin hook or database keeps the row retrying for about a day before it parks
    // in the diagnostics; nothing skips a step.
    retry: { limit: 30, baseMs: 60_000, maxMs: 60 * 60_000 },
    run: (ctx) => runWorkspacePurge(ctx, options),
  })
  registry.define({
    ...WORKSPACE_PURGE_BLOBS,
    maxItems: 500,
    held: true,
    keepHoldAtStop: true,
    runsWhileSuspended: true,
    retry: { limit: 30, baseMs: 60_000, maxMs: 60 * 60_000 },
    run: (ctx) => runWorkspacePurgeBlobs(ctx),
  })
}

defineWorkspacePurgeJobs(jobKinds)
