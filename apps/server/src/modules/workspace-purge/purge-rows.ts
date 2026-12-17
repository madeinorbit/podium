/**
 * THE ROWS OF A WORKSPACE, DELETED (POD-8495 steps 2 and 3): the purge job's work, and the
 * aborted import's (POD-9039, `modules/workspace-package/importer.ts`), which removes what an
 * import wrote with the same statements in the same order.
 *
 *   - THE VAULT KEY FIRST: the workspace's vault data key and every row sealed under it, in one
 *     transaction, so no stored credential can be opened even if a later step stalls.
 *   - Every other row, table by table (`store/workspace-purge.ts`): the transcript search keys,
 *     then the purge list (children before parents, self-references cleared first), then the
 *     workspace's rows of install tables, at most 5,000 rows per transaction, each a system
 *     write that passes the workspace's `deleting` level.
 *
 * The caller has put the workspace at level `deleting` (with `purge_started_at`: both engines'
 * audit guards admit the deletion of the settings audit events by it). Each step is safe to run
 * again: a run killed between two batches loses nothing, and the next carries on from what is
 * left. The feed row is the caller's last delete.
 */
import type { WorkspaceId } from '@podium/model'
import { TranscriptIndexRepository } from '../../store/conversations/transcript-index'
import type { WorkspaceQueries } from '../../store/executor/sync-drizzle'
import {
  PURGE_BATCH,
  PURGED_INSTALL,
  purgeList,
  SELF_REFERENCES,
  VAULT_FIRST,
  type WorkspacePurgeInstallStatements,
  WorkspacePurgeStatements,
} from '../../store/workspace-purge'

/** The rows each table lost, by table. */
export type PurgeCounts = Record<string, number>

export interface PurgeRowsInput {
  readonly workspace: WorkspaceId
  /** The workspace's system-write queries (they pass its `deleting` level). */
  readonly system: WorkspaceQueries
  readonly install: WorkspacePurgeInstallStatements
  /** A job row of the workspace the deletes leave: the purge's own (none for an import). */
  readonly own: { readonly kind: string; readonly key: string }
  /** Wrap the work of one transaction (the purge job's checkpoint under its hold). */
  readonly run: <T>(fn: () => Promise<T>) => Promise<T>
  readonly signal?: AbortSignal
}

/** Delete every row of `input.workspace` but its feed row and tombstone; the counts. */
export async function purgeWorkspaceRows(input: PurgeRowsInput): Promise<PurgeCounts> {
  const { system, install, workspace, own, run, signal } = input
  const statements = new WorkspacePurgeStatements(system.db)
  const counts: PurgeCounts = {}
  const add = (table: string, n: number) => {
    if (n > 0) counts[table] = (counts[table] ?? 0) + n
  }
  /** One batch: a system write of the workspace whose capture rows are discarded. */
  const batch = async (write: () => Promise<number>): Promise<number> => {
    signal?.throwIfAborted()
    return await system.createOrJoinTransaction(
      async () =>
        await run(async () => {
          const n = await write()
          // SQLite's capture triggers fired on these deletes; nothing reads their rows.
          await statements.discardCapture()
          return n
        }),
    )
  }
  /** Repeat `write` in batches until a batch finds fewer than a whole batch; add up. */
  const untilEmpty = async (write: () => Promise<number>): Promise<number> => {
    let total = 0
    for (;;) {
      const n = await batch(write)
      total += n
      if (n < PURGE_BATCH) return total
    }
  }

  // The vault key and everything sealed under it, in ONE transaction.
  await system.createOrJoinTransaction(
    async () =>
      await run(async () => {
        for (const table of VAULT_FIRST) {
          for (;;) {
            const n = await statements.deleteBatch(table)
            add(table, n)
            if (n < PURGE_BATCH) break
          }
        }
        await statements.discardCapture()
      }),
  )

  // Every other row: the transcript search index, the tables in order, the install rows.
  const transcripts = new TranscriptIndexRepository(system)
  add(transcripts.purgedTable, await untilEmpty(() => transcripts.purgeBatch()))
  for (const table of purgeList()) {
    for (const column of SELF_REFERENCES.get(table) ?? []) {
      await untilEmpty(() => statements.clearSelfReferences(`${table}.${column}`))
    }
    add(table, await untilEmpty(() => statements.deleteBatch(table)))
  }
  const installDeletes: Record<(typeof PURGED_INSTALL)[number], () => Promise<number>> = {
    jobs: () => install.deleteJobs(workspace, own),
    member_window_presence: () => install.deleteWindows(workspace),
    workspace_upload_charges: () => install.deleteUploadCharges(workspace),
    workspace_usage: () => install.deleteUsage(workspace),
  }
  for (const table of PURGED_INSTALL) add(table, await untilEmpty(installDeletes[table]))
  return counts
}
