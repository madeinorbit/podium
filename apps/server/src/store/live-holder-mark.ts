// workspace-scoped (POD-6959)
/**
 * WHICH PROCESS HAS THE WORKSPACE LIVE, AND DID IT CLOSE IT (POD-8124; design POD-8084 sections
 * 3.3 and 3.6). One key of `workspace_meta`, `live-holder.v1`: the random id of the `machine`
 * process that loaded the workspace live and the address of its pipe between server processes.
 *
 * A live load writes it after the holder check (`live/holder-check.ts`) passed. The live
 * composition's close deletes it as its last step, and only when every step before it
 * succeeded: a mark that is still there names a holder that ended without closing the
 * workspace. That is the evidence on which the next holder runs the recovery pass, also where
 * the holder had no daemon link (no `machine_links` row) and on a self-hosted server that was
 * killed. Nothing renews it: a steady workspace writes nothing.
 *
 * Outside the synced data: no record kind reads this key, so no change-log row is written for it
 * and no client app sees it.
 */
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { captureWrite } from '../sync/capture-pg'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** The key in `workspace_meta` (`store/workspace-manifest.ts`). */
export const LIVE_HOLDER_KEY = 'live-holder.v1'

/** The mark as written. */
const Stored = z.object({ holder: z.string().min(1), address: z.string().min(1) }).strict()

/** What the mark says, with the stored text a delete must match. */
export interface LiveHolderMark {
  /** The holder's random id; `undefined` when the stored text is not a mark this code wrote. */
  readonly holder: string | undefined
  /** Where the holder's pipe answers; `undefined` as {@link holder}. */
  readonly address: string | undefined
  /** The stored text: {@link LiveHolderMarkRepository.clear} deletes only this. */
  readonly stored: string
}

const markOf = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, LIVE_HOLDER_KEY)))
    .prepare(),
)

const write = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({ workspaceId: WORKSPACE, key: LIVE_HOLDER_KEY, value: sql.placeholder('value') })
      .onConflictDoUpdate({
        target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
        set: { value: sql`excluded.value` },
      }),
  ).prepare(),
)

const clear = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.workspaceMeta)
      .where(
        inWorkspace(
          t.workspaceMeta,
          and(
            eq(t.workspaceMeta.key, LIVE_HOLDER_KEY),
            eq(t.workspaceMeta.value, param(t.workspaceMeta.value, 'value')),
          ),
        ),
      ),
  ).prepare(),
)

export class LiveHolderMarkRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The mark, or `undefined` when no holder left one: one read by the primary key. */
  async read(): Promise<LiveHolderMark | undefined> {
    const row = await markOf(this.db).get()
    if (row === undefined) return undefined
    let parsed: z.infer<typeof Stored> | undefined
    try {
      parsed = Stored.parse(JSON.parse(row.value))
    } catch {
      parsed = undefined
    }
    return { holder: parsed?.holder, address: parsed?.address, stored: row.value }
  }

  /** `holder` has the workspace live now: insert, or replace whatever mark was there. */
  async write(holder: string, address: string): Promise<LiveHolderMark> {
    const stored = JSON.stringify({ holder, address })
    await write(this.db).run({ value: stored })
    return { holder, address, stored }
  }

  /** Delete the mark only where it is still `mark`: a later holder's mark stays. */
  async clear(mark: LiveHolderMark): Promise<void> {
    await clear(this.db).run({ value: mark.stored })
  }
}
