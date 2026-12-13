// workspace-scoped (POD-6959)
import type { UserId, WorkspaceId } from '@podium/model'
import { and, eq, gt, type SQL, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  type GlobalQueries,
  preparedGlobal,
  type StoreDb,
  type StoreDrizzle,
} from './executor/sync-drizzle'

/** Renew once a minute; allow one delayed renewal before a crashed window expires. */
export const WINDOW_VISIBLE_TTL_MS = 90_000
export const WINDOW_RENEW_MARGIN_MS = 30_000

const P = (name: string) => sql.placeholder(name)
const dbNow = (db: StoreDrizzle): SQL<number> =>
  dialectOf(db) === 'pg'
    ? sql`(floor(extract(epoch from statement_timestamp()) * 1000))::bigint`
    : sql`CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`

/** One atomic upsert: another edge cannot lose a window while replacing its own lease. */
const updateWindow = preparedGlobal((db, t) => {
  const table = t.memberWindowPresence
  const pg = dialectOf(db) === 'pg'
  const now = dbNow(db)
  const until = sql`${now} + CAST(${P('ttlMs')} AS bigint)`
  const fresh = pg
    ? sql`jsonb_build_object(CAST(${P('window')} AS text), ${until})`
    : sql`json_object(${P('window')}, ${until})`
  const empty = pg ? sql`'{}'::jsonb` : sql`'{}'`
  const previousExpiry = pg
    ? sql`CAST(CAST(${table.leasesJson} AS jsonb) ->> CAST(${P('window')} AS text) AS bigint)`
    : sql`(SELECT CAST(value AS INTEGER) FROM json_each(${table.leasesJson}) WHERE key = ${P('window')})`
  const initial = sql`CASE WHEN ${P('visible')} = 1 THEN ${fresh} ELSE ${empty} END`
  const live = pg
    ? sql`(SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
        FROM jsonb_each(CAST(${table.leasesJson} AS jsonb))
        WHERE key COLLATE "C" <> ${P('window')} AND CAST(value AS bigint) > ${now})`
    : sql`(SELECT COALESCE(json_group_object(key, value), '{}')
        FROM json_each(${table.leasesJson})
        WHERE key <> ${P('window')} AND CAST(value AS INTEGER) > ${now})`
  const merged = sql`CASE WHEN ${P('visible')} = 1 THEN ${
    pg ? sql`${live} || ${fresh}` : sql`json_patch(${live}, ${fresh})`
  } ELSE ${live} END`
  const expiry = pg
    ? sql`(SELECT COALESCE(MAX(CAST(value AS bigint)), 0) FROM jsonb_each(${merged}))`
    : sql`(SELECT COALESCE(MAX(CAST(value AS INTEGER)), 0) FROM json_each(${merged}))`
  return db
    .insert(table)
    .values({
      workspaceId: P('workspace'),
      memberId: P('member'),
      leasesJson: pg ? sql`CAST(${initial} AS json)` : initial,
      expiresAt: sql`CASE WHEN ${P('visible')} = 1 THEN ${until} ELSE 0 END`,
    })
    .onConflictDoUpdate({
      target: [table.workspaceId, table.memberId],
      set: { leasesJson: pg ? sql`CAST(${merged} AS json)` : merged, expiresAt: expiry },
      // Reasserting visibility is cheap: only a lease in its last 30 seconds may
      // change the row. Each window therefore writes at most once a minute.
      setWhere: sql`${P('visible')} = 0 OR COALESCE(${previousExpiry}, 0) <= ${now} + ${WINDOW_RENEW_MARGIN_MS}`,
    })
    .prepare()
})

const removeMember = preparedGlobal((db, t) =>
  db
    .delete(t.memberWindowPresence)
    .where(
      and(
        eq(t.memberWindowPresence.workspaceId, P('workspace')),
        eq(t.memberWindowPresence.memberId, P('member')),
      ),
    )
    .prepare(),
)

const visibleMember = preparedGlobal((db, t) =>
  db
    .select({ memberId: t.memberWindowPresence.memberId })
    .from(t.memberWindowPresence)
    .where(
      and(
        eq(t.memberWindowPresence.workspaceId, P('workspace')),
        eq(t.memberWindowPresence.memberId, P('member')),
        gt(t.memberWindowPresence.expiresAt, dbNow(db)),
      ),
    )
    .prepare(),
)

/** Like jobs, this operational table uses the global handle and takes no workspace lock. */
export class MemberWindowPresenceRepository {
  private readonly db: StoreDb

  constructor(queries: GlobalQueries) {
    this.db = queries.db
  }

  async update(
    workspace: WorkspaceId,
    member: UserId,
    window: string,
    visible: boolean,
    ttlMs = WINDOW_VISIBLE_TTL_MS,
  ): Promise<boolean> {
    const result = await updateWindow(this.db).run({
      workspace,
      member,
      window,
      visible: visible ? 1 : 0,
      ttlMs,
    })
    return result.changes === 1
  }

  async remove(workspace: WorkspaceId, member: UserId): Promise<void> {
    await removeMember(this.db).run({ workspace, member })
  }

  async isVisible(workspace: WorkspaceId, member: UserId): Promise<boolean> {
    return (await visibleMember(this.db).get({ workspace, member })) !== undefined
  }
}
