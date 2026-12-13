// workspace-scoped (POD-6959)
import type { BlobKey } from '@podium/blob-store'
import { and, asc, eq, lte, or, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

export interface BlobDeletion {
  key: string
  isPrefix: boolean
  requestedAt: number
  dueAt: number
}

/** One JSON parameter carries distinct targets; neither engine issues per-key inserts. */
const enqueue = prepared((db, t) => {
  const pg = dialectOf(db) === 'pg'
  const field = (name: string) =>
    pg ? sql`r.${sql.identifier(name)}` : sql`json_extract(r.value, ${`$.${name}`})`
  const rows = pg
    ? sql`json_to_recordset(CAST(${sql.placeholder('rows')} AS json)) AS r(key text, prefix boolean)`
    : sql`json_each(${sql.placeholder('rows')}) AS r`
  const selected = db
    .select({
      workspaceId: sql`${WORKSPACE}`.as('workspace_id'),
      key: sql`${field('key')}`.as('key'),
      isPrefix: sql`${field('prefix')}`.as('is_prefix'),
      requestedAt: sql`CAST(${sql.placeholder('requestedAt')} AS bigint)`.as('requested_at'),
      dueAt: sql`CAST(${sql.placeholder('dueAt')} AS bigint)`.as('due_at'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(t.blobDeletions)
    .select(selected as never)
    .onConflictDoUpdate({
      target: [t.blobDeletions.workspaceId, t.blobDeletions.key, t.blobDeletions.isPrefix],
      set: { requestedAt: sql`excluded.requested_at`, dueAt: sql`excluded.due_at` },
    })
    .prepare()
})

const due = prepared((db, t) =>
  db
    .select({
      key: t.blobDeletions.key,
      isPrefix: t.blobDeletions.isPrefix,
      requestedAt: t.blobDeletions.requestedAt,
      dueAt: t.blobDeletions.dueAt,
    })
    .from(t.blobDeletions)
    .where(
      inWorkspace(t.blobDeletions, lte(t.blobDeletions.dueAt, param(t.blobDeletions.dueAt, 'now'))),
    )
    .orderBy(asc(t.blobDeletions.dueAt), asc(t.blobDeletions.key), asc(t.blobDeletions.isPrefix))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const next = prepared((db, t) =>
  db
    .select({ dueAt: t.blobDeletions.dueAt })
    .from(t.blobDeletions)
    .where(inWorkspace(t.blobDeletions))
    .orderBy(asc(t.blobDeletions.dueAt))
    .limit(1)
    .prepare(),
)

const remove = preparedFamily((db, t, size: number) =>
  db
    .delete(t.blobDeletions)
    .where(
      inWorkspace(
        t.blobDeletions,
        inListOf(t.blobDeletions.key, size, 'key'),
        or(
          ...Array.from({ length: size }, (_, i) =>
            and(
              eq(t.blobDeletions.key, param(t.blobDeletions.key, `key${i}`)),
              eq(t.blobDeletions.isPrefix, param(t.blobDeletions.isPrefix, `prefix${i}`)),
              eq(
                t.blobDeletions.requestedAt,
                param(t.blobDeletions.requestedAt, `requestedAt${i}`),
              ),
            ),
          ),
        ),
      ),
    )
    .prepare(),
)

const pending = preparedFamily((db, t, size: number) =>
  db
    .select({
      key: t.blobDeletions.key,
      isPrefix: t.blobDeletions.isPrefix,
    })
    .from(t.blobDeletions)
    .where(inWorkspace(t.blobDeletions, inListOf(t.blobDeletions.key, size, 'keys')))
    .prepare(),
)

const progress = prepared((db, t) =>
  db
    .update(t.jobs)
    .set({ payloadJson: sql.placeholder('payload') })
    .where(
      and(
        eq(t.jobs.workspaceId, WORKSPACE),
        eq(t.jobs.kind, 'blob.delete-due'),
        eq(t.jobs.jobKey, ''),
      ),
    )
    .prepare(),
)

export class BlobDeletionsRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  async enqueue(
    rows: readonly Pick<BlobDeletion, 'key' | 'isPrefix'>[],
    requestedAt: number,
    dueAt: number,
  ): Promise<void> {
    // Postgres refuses duplicate upsert targets in one statement.
    const unique = [...new Map(rows.map((r) => [`${r.isPrefix}:${r.key}`, r])).values()]
    if (unique.length === 0) return
    await enqueue(this.db).run({
      rows: JSON.stringify(unique.map((r) => ({ key: r.key, prefix: r.isPrefix }))),
      requestedAt,
      dueAt,
    })
  }

  async due(now: number, limit = 500): Promise<BlobDeletion[]> {
    return await due(this.db).all({ now, limit })
  }

  async nextDue(): Promise<number | undefined> {
    return (await next(this.db).get())?.dueAt
  }

  async progress(payload: unknown): Promise<void> {
    await progress(this.db).run({ payload: payload === undefined ? null : JSON.stringify(payload) })
  }

  async remove(rows: readonly BlobDeletion[]): Promise<void> {
    for (let offset = 0; offset < rows.length; offset += 250) {
      const batch = rows.slice(offset, offset + 250)
      const size = inListSize(batch.length)
      const values: Record<string, string | number | boolean> = {}
      for (let i = 0; i < size; i++) {
        const r = batch[i] ?? batch[batch.length - 1]!
        values[`key${i}`] = r.key
        values[`prefix${i}`] = r.isPrefix
        values[`requestedAt${i}`] = r.requestedAt
      }
      await remove(this.db, size).run(values)
    }
  }

  /** Exact seeks for this page's keys and ancestors, including prefix requests. */
  async pending(keys: readonly BlobKey[]): Promise<Set<BlobKey>> {
    const ancestors = new Set<string>()
    for (const key of keys) {
      ancestors.add(key)
      for (let at = key.indexOf('/'); at >= 0; at = key.indexOf('/', at + 1))
        ancestors.add(key.slice(0, at))
    }
    const targets = [...ancestors]
    const exact = new Set<string>(),
      prefixes = new Set<string>()
    for (let offset = 0; offset < targets.length; offset += 500) {
      const batch = targets.slice(offset, offset + 500),
        size = inListSize(batch.length)
      for (const row of await pending(this.db, size).all(inListValues(batch, size, 'keys'))) {
        ;(row.isPrefix ? prefixes : exact).add(row.key)
      }
    }
    return new Set(
      keys.filter(
        (key) => exact.has(key) || [...prefixes].some((prefix) => key.startsWith(`${prefix}/`)),
      ),
    )
  }
}
