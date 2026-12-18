// workspace-scoped (POD-6959)
import { and, eq, exists, gt, isNotNull, isNull, ne, or, type SQL, sql } from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import {
  inListSize,
  inWorkspace,
  prepared,
  preparedFamily,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

export type FileAuditRoot =
  | 'artifacts'
  | 'pending-uploads'
  | 'machine-command-files'
  | 'chat'
  | 'chat-bodies'
  | 'transcripts'

/** Only identities from one bounded storage page; never file or panel contents. */
export interface FileAuditReference {
  issue?: string
  artifact?: string
  upload?: string
  id?: string
  entry?: string
  machine?: string
  native?: string
  sequence?: number
  offset?: number
  /** A command file's whole storage key (POD-8060). */
  key?: string
}

/** First stored write owes an audit. Further writes cannot replace its live cursor. */
const ensureAudit = prepared((db, t) =>
  db
    .insert(t.jobs)
    .values({
      workspaceId: WORKSPACE,
      kind: 'files.orphan-audit',
      jobKey: '',
      lane: 'worker',
      dueAt: sql.placeholder('due'),
      createdAt: sql.placeholder('now'),
      updatedAt: sql.placeholder('now'),
    })
    .onConflictDoUpdate({
      target: [t.jobs.workspaceId, t.jobs.kind, t.jobs.jobKey],
      set: {
        // A write behind a root's cursor must survive an otherwise empty audit's finish.
        pendingDueAt: sql`CASE WHEN ${t.jobs.pendingDueAt} IS NULL OR ${t.jobs.pendingDueAt} > excluded.due_at THEN excluded.due_at
        ELSE ${t.jobs.pendingDueAt} END`,
        dueAt: sql`COALESCE(${t.jobs.dueAt}, excluded.due_at)`,
        attempt: sql`CASE WHEN ${t.jobs.parkedAt} IS NULL THEN ${t.jobs.attempt} ELSE 0 END`,
        parkedAt: null,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .prepare(),
)

/** Payload-only checkpoint: never creates a pending schedule of its own. */
const saveProgress = prepared((db, t) => {
  const payload = sql.placeholder('payload')
  // Carry a producer's pending reason across intermediate finishes, which consume
  // pending_due_at. The writer never replaces the cursor or the deletion budget.
  const progress =
    dialectOf(db) === 'pg'
      ? sql`CASE WHEN CAST(${payload} AS json) IS NULL THEN NULL ELSE jsonb_set(CAST(${payload} AS jsonb), '{written}',
        to_jsonb(${t.jobs.pendingDueAt} IS NOT NULL OR COALESCE((CAST(${t.jobs.payloadJson} AS jsonb)->>'written')::boolean, false)
          OR COALESCE((CAST(${payload} AS jsonb)->>'written')::boolean, false)))::json END`
      : sql`CASE WHEN ${payload} IS NULL THEN NULL ELSE json_set(${payload}, '$.written', json(CASE
        WHEN ${t.jobs.pendingDueAt} IS NOT NULL OR json_extract(${t.jobs.payloadJson}, '$.written') = 1 OR json_extract(${payload}, '$.written') = 1
        THEN 'true' ELSE 'false' END)) END`
  return db
    .update(t.jobs)
    .set({ payloadJson: progress })
    .where(
      and(
        eq(t.jobs.workspaceId, WORKSPACE),
        eq(t.jobs.kind, 'files.orphan-audit'),
        eq(t.jobs.jobKey, ''),
      ),
    )
    .prepare()
})

/**
 * One VALUES row per candidate drives exact indexed EXISTS seeks. No reference
 * table is paged or copied, and the result is at most the storage page's size.
 * OFFSET 0 keeps each probe correlated on Postgres: flattening EXISTS into a
 * hash/semijoin otherwise scans whole reference tables for larger pages.
 */
const referencesAmong = preparedFamily((db, t, shape: string) => {
  const [root, width] = shape.split('|')
  const size = Number(width)
  const fields =
    root === 'artifacts'
      ? ['issue', 'artifact', 'upload']
      : root === 'pending-uploads'
        ? ['id', 'entry']
        : root === 'machine-command-files'
          ? ['key']
          : root === 'chat'
            ? ['id', 'sequence', 'key']
            : root === 'chat-bodies'
              ? ['id', 'key', 'sequence']
              : ['machine', 'native', 'sequence', 'offset']
  const rows = sql.join(
    Array.from(
      { length: size },
      (_, i) =>
        sql`(${i}, ${sql.join(
          fields.map((f) => sql`${sql.placeholder(`${f}${i}`)}`),
          sql`, `,
        )})`,
    ),
    sql`, `,
  )
  const text = (column: number) => sql<string>`"target".${sql.identifier(`column${column}`)}`
  const integer = (column: number) => sql<number>`CAST(${text(column)} AS bigint)`
  const slot = integer(1)
  let referenced: SQL | undefined
  if (root === 'artifacts') {
    const issue = text(2),
      artifact = text(3),
      upload = text(4)
    const p = t.issuePanelArtifacts,
      c = t.pendingUploads,
      u = t.artifactUploads
    referenced = or(
      and(
        ne(upload, ''),
        exists(
          db
            .select({ one: sql`1` })
            .from(u)
            .where(inWorkspace(u, eq(u.issueId, issue), eq(u.uploadId, upload)))
            .limit(1)
            .offset(0),
        ),
      ),
      and(
        eq(upload, ''),
        or(
          exists(
            db
              .select({ one: sql`1` })
              .from(p)
              .where(inWorkspace(p, eq(p.issueId, issue), eq(p.artifactId, artifact)))
              .limit(1)
              .offset(0),
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(c)
              .where(inWorkspace(c, eq(c.claimedIssueId, issue), eq(c.claimedArtifactId, artifact)))
              .limit(1)
              .offset(0),
          ),
        ),
      ),
    )
  } else if (root === 'machine-command-files') {
    // Through `idx_machine_command_files_key`.
    const f = t.machineCommandFiles
    referenced = exists(
      db
        .select({ one: sql`1` })
        .from(f)
        .where(inWorkspace(f, eq(f.storageKey, text(2))))
        .limit(1)
        .offset(0),
    )
  } else if (root === 'chat') {
    // A pack file (POD-9058): its session's pack row of that first seq names it, through
    // `chat_packs_pk`.
    const p = t.chatPacks
    referenced = exists(
      db
        .select({ one: sql`1` })
        .from(p)
        .where(
          inWorkspace(
            p,
            eq(p.sessionId, text(2)),
            eq(p.firstSeq, integer(3)),
            eq(p.fileKey, text(4)),
          ),
        )
        .limit(1)
        .offset(0),
    )
  } else if (root === 'chat-bodies') {
    // A part of a long tool output's body (POD-9059): its session's stored body of that SHA-256
    // has more parts than its number, through `chat_bodies_pk`.
    const b = t.chatBodies
    referenced = exists(
      db
        .select({ one: sql`1` })
        .from(b)
        .where(
          inWorkspace(b, eq(b.sessionId, text(2)), eq(b.sha256, text(3)), gt(b.parts, integer(4))),
        )
        .limit(1)
        .offset(0),
    )
  } else if (root === 'pending-uploads') {
    const u = t.pendingUploads
    referenced = exists(
      db
        .select({ one: sql`1` })
        .from(u)
        .where(inWorkspace(u, eq(u.id, text(2)), eq(u.entry, text(3))))
        .limit(1)
        .offset(0),
    )
  } else {
    const s = t.conversationSegments,
      i = t.conversationSegmentIncarnations
    const machine = text(2),
      native = text(3),
      sequence = integer(4),
      offset = integer(5)
    const active = db
      .select({ sequence: sql<number>`max(${i.sequence})` })
      .from(
        dialectOf(db) === 'sqlite' ? sql`${i} INDEXED BY idx_conversation_incarnations_active` : i,
      )
      .where(inWorkspace(i, eq(i.machineId, machine), eq(i.nativeId, native), isNull(i.retiredAt)))
    referenced = or(
      exists(
        db
          .select({ one: sql`1` })
          .from(s)
          .where(
            inWorkspace(
              s,
              eq(s.machineId, machine),
              eq(s.nativeId, native),
              gt(s.mirroredBytes, offset),
              sql`COALESCE((${active}), 1) = ${sequence}`,
            ),
          )
          .limit(1)
          .offset(0),
      ),
      exists(
        db
          .select({ one: sql`1` })
          .from(i)
          .where(
            inWorkspace(
              i,
              eq(i.machineId, machine),
              eq(i.nativeId, native),
              eq(i.sequence, sequence),
              isNotNull(i.retiredAt),
              gt(i.mirroredBytes, offset),
            ),
          )
          .limit(1)
          .offset(0),
      ),
    )
  }
  return db.select({ slot }).from(sql`(values ${rows}) as "target"`).where(referenced).prepare()
})

export class FileAuditRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  async ensure(due: number, now: number): Promise<boolean> {
    return Number((await ensureAudit(this.db).run({ due, now })).changes) > 0
  }

  /** Called only inside the job's guarded checkpoint or final commit. */
  async progress(payload: unknown): Promise<void> {
    await saveProgress(this.db).run({
      payload: payload === undefined ? null : JSON.stringify(payload),
    })
  }

  async referenced(root: FileAuditRoot, refs: readonly FileAuditReference[]): Promise<Set<number>> {
    if (refs.length > 100) throw new RangeError('a file audit page is at most 100 keys')
    const size = inListSize(Math.max(1, refs.length))
    const values: Record<string, string | number> = {}
    for (let n = 0; n < size; n++) {
      const r = refs[n]
      for (const f of [
        'issue',
        'artifact',
        'upload',
        'id',
        'entry',
        'machine',
        'native',
        'key',
      ] as const)
        values[`${f}${n}`] = r?.[f] ?? ''
      values[`sequence${n}`] = r?.sequence ?? 0
      values[`offset${n}`] = r?.offset ?? 0
    }
    return new Set(
      (await referencesAmong(this.db, `${root}|${size}`).all(values)).map((r) => Number(r.slot)),
    )
  }
}
