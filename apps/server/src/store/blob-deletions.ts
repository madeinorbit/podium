// workspace-scoped (POD-6959)
import type { BlobKey } from '@podium/blob-store'
import { and, asc, eq, lte, or, sql } from 'drizzle-orm'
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

const enqueue = preparedFamily((db, t, size: number) =>
  db
    .insert(t.blobDeletions)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        key: sql.placeholder(`key${i}`),
        isPrefix: sql.placeholder(`prefix${i}`),
        requestedAt: sql.placeholder('requestedAt'),
        dueAt: sql.placeholder('dueAt'),
      })),
    )
    .onConflictDoUpdate({
      target: [t.blobDeletions.workspaceId, t.blobDeletions.key, t.blobDeletions.isPrefix],
      set: { requestedAt: sql`excluded.requested_at`, dueAt: sql`excluded.due_at` },
    })
    .prepare(),
)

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
    // Power-of-two chunks keep the prepared family small, without duplicate upsert targets
    // (Postgres refuses those). A workspace can request the same key and its prefix together.
    const unique = [...new Map(rows.map((r) => [`${r.isPrefix}:${r.key}`, r])).values()]
    for (let offset = 0; offset < unique.length; ) {
      const size = 2 ** Math.floor(Math.log2(Math.min(256, unique.length - offset)))
      const batch = unique.slice(offset, offset + size)
      offset += size
      const values: Record<string, string | number | boolean> = { requestedAt, dueAt }
      batch.forEach((r, i) => {
        values[`key${i}`] = r.key
        values[`prefix${i}`] = r.isPrefix
      })
      await enqueue(this.db, batch.length).run(values)
    }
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
