// workspace-scoped (POD-6959)
/**
 * WHICH PROCESS HAS THE WORKSPACE LIVE, AT WHICH OWNER NUMBER (POD-8469; before it the
 * live-holder mark of POD-8124; design POD-8084 sections 3.3 and 3.6).
 *
 * Three columns of the workspace's lock row, `sync_feed`: `live_holder`, the random id of the
 * `machine` process that has the workspace live; `live_address`, where its pipe between server
 * processes answers; `live_epoch`, the OWNER NUMBER, raised by one at every take and never
 * lowered.
 *
 * - TAKE ({@link LiveHolderRepository.take}): a live load, after the holder check
 *   (`live/holder-check.ts`) passed, takes the workspace in ONE compare-and-set: the columns
 *   change only where `live_holder` is still the holder the check read (`seen`). Two first dials
 *   on two processes both read no holder; one update wins, the other changes no row and is
 *   refused `workspace_held_elsewhere`.
 * - FENCE: the epoch the take returned goes into the workspace store's `LiveOwnership` cell, and
 *   every write of the workspace in this process is checked against the row's `live_epoch` by
 *   its lock (`executor/pg-driver.ts`, `executor/bun-driver.ts`). A process that was taken over
 *   writes nothing more.
 * - CLEAR ({@link LiveHolderRepository.clear}): the live composition's close clears holder and
 *   address as its last step, only when every step before it succeeded, and only where they
 *   are still this process's at its epoch. A holder that is still named belongs to a process
 *   that ended without closing the workspace: the next holder runs the recovery pass, also
 *   where the holder had no daemon link (no `machine_links` row) and on a self-hosted server
 *   that was killed. The epoch stays: it only grows.
 *
 * Nothing renews them: a steady workspace writes nothing. Outside the synced data: no record
 * kind reads these columns, so no change-log row is written for them and no client app sees
 * them.
 */
import type { WorkspaceId } from '@podium/model'
import { and, eq, sql } from 'drizzle-orm'
import { LIVE_HOLDERS_RECHECK, LIVE_HOLDS_PER_ADDRESS } from './cross-workspace-allowlist'
import { dialectOf } from './executor/dialect-prepared'
import type { FleetDb, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, prepared, preparedAcross } from './executor/sync-drizzle'

const P = (name: string) => sql.placeholder(name)

/** What the row says of the live holder. */
export interface LiveHolderRow {
  /** The holder's random id; null when no process has the workspace live. */
  readonly holder: string | null
  /** Where the holder's pipe answers; null as {@link holder}. */
  readonly address: string | null
  /** The owner number of the last take; 0 before the first. */
  readonly epoch: number
}

const holderOf = prepared((db, t) =>
  db
    .select({
      holder: t.syncFeed.liveHolder,
      address: t.syncFeed.liveAddress,
      epoch: t.syncFeed.liveEpoch,
    })
    .from(t.syncFeed)
    .where(inWorkspace(t.syncFeed))
    .prepare(),
)

const take = prepared((db, t) =>
  db
    .update(t.syncFeed)
    .set({
      liveHolder: P('holder'),
      liveAddress: P('address'),
      liveEpoch: sql`${t.syncFeed.liveEpoch} + 1`,
    })
    .where(inWorkspace(t.syncFeed, sql`${t.syncFeed.liveHolder} IS NOT DISTINCT FROM ${P('seen')}`))
    .returning({ epoch: t.syncFeed.liveEpoch })
    .prepare(),
)

const clear = prepared((db, t) =>
  db
    .update(t.syncFeed)
    .set({ liveHolder: null, liveAddress: null })
    .where(
      inWorkspace(
        t.syncFeed,
        and(eq(t.syncFeed.liveHolder, P('holder')), eq(t.syncFeed.liveEpoch, P('epoch'))),
      ),
    )
    .returning({ epoch: t.syncFeed.liveEpoch })
    .prepare(),
)

export class LiveHolderRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The live holder, or `undefined` when the workspace has no feed row: one primary-key read. */
  async read(): Promise<LiveHolderRow | undefined> {
    const row = await holderOf(this.db).get()
    if (row === undefined) return undefined
    return { holder: row.holder, address: row.address, epoch: Number(row.epoch) }
  }

  /**
   * `holder` takes the workspace live: one compare-and-set, applied only where the live holder
   * is still `seen` (null for none). Returns the new owner number, or `undefined` when another
   * process changed the holder since it was read: that process won.
   */
  async take(holder: string, address: string, seen: string | null): Promise<number | undefined> {
    const rows = await take(this.db).all({ holder, address, seen })
    const row = rows[0]
    return row === undefined ? undefined : Number(row.epoch)
  }

  /**
   * The clean close: clear holder and address only where they are still `holder`'s at `epoch`.
   * Whether it did: false when another process took the workspace meanwhile (it changes nothing).
   */
  async clear(holder: string, epoch: number): Promise<boolean> {
    const rows = await clear(this.db).all({ holder, epoch })
    return rows.length === 1
  }
}

/**
 * THE RE-CHECK'S ONE READ (POD-8469, `live/ownership-recheck.ts`): the live holder and owner
 * number of every workspace this process holds live, in ONE statement however many it holds.
 * The ids are a bound JSON array, so the statement has one shape on both engines.
 */
const readLiveHolders = preparedAcross(LIVE_HOLDERS_RECHECK, (db, t) => {
  const ids = sql.placeholder('ids')
  return db
    .select({
      workspaceId: t.syncFeed.workspaceId,
      holder: t.syncFeed.liveHolder,
      epoch: t.syncFeed.liveEpoch,
    })
    .from(t.syncFeed)
    .where(
      dialectOf(db) === 'pg'
        ? sql`${t.syncFeed.workspaceId} IN (SELECT ids.id COLLATE "C" FROM json_array_elements_text(CAST(${ids} AS json)) AS ids(id))`
        : sql`${t.syncFeed.workspaceId} IN (SELECT value FROM json_each(${ids}))`,
    )
    .prepare()
})

/** The live holder and owner number of each of `workspaceIds` that has a feed row. */
export async function liveHoldersOf(
  fleet: FleetDb,
  workspaceIds: readonly WorkspaceId[],
): Promise<ReadonlyMap<WorkspaceId, { holder: string | null; epoch: number }>> {
  const out = new Map<WorkspaceId, { holder: string | null; epoch: number }>()
  if (workspaceIds.length === 0) return out
  const rows = await readLiveHolders(fleet).all({ ids: JSON.stringify(workspaceIds) })
  for (const row of rows)
    out.set(row.workspaceId as WorkspaceId, { holder: row.holder, epoch: Number(row.epoch) })
  return out
}

/**
 * THE LIVE DIRECTORY'S PLACEMENT COUNT (POD-9106): how many workspaces each live address holds,
 * in one statement over the lease rows.
 */
const countLiveHolds = preparedAcross(LIVE_HOLDS_PER_ADDRESS, (db, t) =>
  db
    .select({ address: t.syncFeed.liveAddress, held: sql<number>`count(*)` })
    .from(t.syncFeed)
    .where(sql`${t.syncFeed.liveHolder} IS NOT NULL`)
    .groupBy(t.syncFeed.liveAddress)
    .prepare(),
)

/** How many workspaces each live address holds; an address holding none is absent. */
export async function liveHoldsPerAddress(fleet: FleetDb): Promise<ReadonlyMap<string, number>> {
  const out = new Map<string, number>()
  for (const row of await countLiveHolds(fleet).all({}))
    if (row.address !== null) out.set(row.address, Number(row.held))
  return out
}
