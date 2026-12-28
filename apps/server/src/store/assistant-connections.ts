// workspace-scoped (POD-6959)

/**
 * ASSISTANT CONNECTIONS: the `assistant_connections` table (POD-9275). Rows only. Who may
 * create, change or end one, and what a refusal says, is `AssistantConnectionService`'s
 * (`modules/assistant-connections/service.ts`).
 *
 * A row is read from the database at every question and nothing here is held between two of
 * them: an answer kept for a moment would keep a revoked assistant working for that moment.
 */
import type { AssistantConnectionId, IssueId, RepoId, SessionId, UserId } from '@podium/model'
import { desc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import type { assistantConnections } from '../migrations/schema'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'
import { throughIndex } from './index-hints'

const P = (name: string) => sql.placeholder(name)

/** A stored assistant connection, decoded. */
export interface AssistantConnectionRecord {
  readonly id: AssistantConnectionId
  readonly memberId: UserId
  /** The OAuth client's id, as the authorization server names it. */
  readonly clientId: string
  readonly clientName: string
  readonly homeIssueId: IssueId
  /** The repositories it may use, by id; `null`: every repository of the workspace. */
  readonly repos: readonly RepoId[] | null
  /** The profile its tasks start with; `null`: the member's default. */
  readonly agentProfileId: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
  readonly revokedAt: string | null
}

const connectionById = prepared((db, t) =>
  db
    .select()
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
      ),
    )
    .prepare(),
)

const liveConnectionOfClient = prepared((db, t) =>
  db
    .select()
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.memberId, param(t.assistantConnections.memberId, 'memberId')),
        eq(t.assistantConnections.clientId, param(t.assistantConnections.clientId, 'clientId')),
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

const liveConnectionsOfMember = prepared((db, t) =>
  db
    .select()
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.memberId, param(t.assistantConnections.memberId, 'memberId')),
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .orderBy(desc(t.assistantConnections.createdAt), desc(t.assistantConnections.id))
    .prepare(),
)

/** The live connections whose home is one of these issues. */
const liveHomes = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.assistantConnections.id, homeIssueId: t.assistantConnections.homeIssueId })
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        inListOf(t.assistantConnections.homeIssueId, size),
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

/**
 * The live connections whose home is a task or one above it (POD-9292). The walk starts at the
 * task itself, or at the one a session sits on now, and passes tombstones, as the walk of the
 * connection's guard does. UNION visits each task once even when parent links hold a cycle.
 */
const liveAbove = preparedFamily((db, t, from: 'issue' | 'session') => {
  const issuesByKey = throughIndex(db, t.issues, 'sqlite_autoindex_issues_1')
  const start =
    from === 'issue'
      ? sql`${param(t.issues.id, 'id')}`
      : sql`(SELECT ${t.sessions.issueId} FROM ${t.sessions} WHERE ${inWorkspace(
          t.sessions,
          eq(t.sessions.id, param(t.sessions.id, 'id')),
        )})`
  return db
    .select({ id: t.assistantConnections.id })
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        sql`${t.assistantConnections.homeIssueId} IN (
          WITH RECURSIVE task_path(id, parent_id) AS (
            SELECT ${t.issues.id}, ${t.issues.parentId}
            FROM ${issuesByKey}
            WHERE ${inWorkspace(t.issues, sql`${t.issues.id} = ${start}`)}
            UNION
            SELECT ${t.issues.id}, ${t.issues.parentId}
            FROM ${issuesByKey}
            JOIN task_path ON ${t.issues.id} = task_path.parent_id
            WHERE ${inWorkspace(t.issues)}
          )
          SELECT id FROM task_path
        )`,
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .prepare()
})

/** The clients' names of these connections, ended ones included. */
const connectionNames = preparedFamily((db, t, size: number) =>
  db
    .select({ id: t.assistantConnections.id, clientName: t.assistantConnections.clientName })
    .from(t.assistantConnections)
    .where(inWorkspace(t.assistantConnections, inListOf(t.assistantConnections.id, size)))
    .prepare(),
)

const insertConnection = prepared((db, t) =>
  db
    .insert(t.assistantConnections)
    .values({
      workspaceId: WORKSPACE,
      id: P('id'),
      memberId: P('memberId'),
      clientId: P('clientId'),
      clientName: P('clientName'),
      homeIssueId: P('homeIssueId'),
      reposJson: P('reposJson'),
      agentProfileId: P('agentProfileId'),
      createdAt: P('createdAt'),
      lastUsedAt: P('lastUsedAt'),
      revokedAt: P('revokedAt'),
    })
    .prepare(),
)

/** The member's own live row, so a change can name neither someone else's nor an ended one. */
const setConnectionPolicy = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({ reposJson: P('reposJson'), agentProfileId: P('agentProfileId') })
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
        eq(t.assistantConnections.memberId, param(t.assistantConnections.memberId, 'memberId')),
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

const endConnection = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({ revokedAt: P('at') })
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
        isNull(t.assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

const noteConnectionUse = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({ lastUsedAt: P('at') })
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
        or(
          isNull(t.assistantConnections.lastUsedAt),
          lt(t.assistantConnections.lastUsedAt, param(t.assistantConnections.lastUsedAt, 'before')),
        ),
      ),
    )
    .prepare(),
)

/**
 * The allowlist FAILS CLOSED: a value this build cannot read as a list of ids is an EMPTY
 * list (no repository), never `null` (every repository).
 */
function decodeRepos(raw: string | null): readonly RepoId[] | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')) {
      return parsed as RepoId[]
    }
  } catch {
    // Falls through to the empty list.
  }
  return []
}

const encodeRepos = (repos: readonly RepoId[] | null): string | null =>
  repos === null ? null : JSON.stringify(repos)

function toRecord(row: typeof assistantConnections.$inferSelect): AssistantConnectionRecord {
  return {
    id: row.id,
    memberId: row.memberId,
    clientId: row.clientId,
    clientName: row.clientName,
    homeIssueId: row.homeIssueId,
    repos: decodeRepos(row.reposJson),
    agentProfileId: row.agentProfileId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  }
}

export class AssistantConnectionsRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** One connection, revoked ones included. */
  async get(id: AssistantConnectionId): Promise<AssistantConnectionRecord | undefined> {
    const row = await connectionById(this.db).get({ id })
    return row ? toRecord(row) : undefined
  }

  /** The member's live connection of this client; at most one exists. */
  async liveOfClient(
    memberId: UserId,
    clientId: string,
  ): Promise<AssistantConnectionRecord | undefined> {
    const row = await liveConnectionOfClient(this.db).get({ memberId, clientId })
    return row ? toRecord(row) : undefined
  }

  /** The member's live connections, newest first. */
  async liveOfMember(memberId: UserId): Promise<AssistantConnectionRecord[]> {
    return (await liveConnectionsOfMember(this.db).all({ memberId })).map(toRecord)
  }

  /** Which of `issueIds` are the home of a live connection. */
  async liveHomesAmong(issueIds: readonly IssueId[]): Promise<ReadonlySet<IssueId>> {
    if (issueIds.length === 0) return new Set()
    const size = inListSize(issueIds.length)
    const rows = await liveHomes(this.db, size).all(inListValues(issueIds, size))
    return new Set(rows.map((row) => row.homeIssueId))
  }

  /** The live connections whose home is this issue. */
  async liveOfHome(issueId: IssueId): Promise<AssistantConnectionId[]> {
    const rows = await liveHomes(this.db, 1).all(inListValues([issueId], 1))
    return rows.map((row) => row.id)
  }

  /** The live connections that reach this issue: their home is it, or one above it. */
  async liveAboveIssue(issueId: IssueId): Promise<AssistantConnectionId[]> {
    return (await liveAbove(this.db, 'issue').all({ id: issueId })).map((row) => row.id)
  }

  /** The live connections that reach the task this session sits on now. */
  async liveAboveSession(sessionId: SessionId): Promise<AssistantConnectionId[]> {
    return (await liveAbove(this.db, 'session').all({ id: sessionId })).map((row) => row.id)
  }

  /** What each of these connections' assistants is called, ended connections included. */
  async namesAmong(
    ids: readonly AssistantConnectionId[],
  ): Promise<ReadonlyMap<AssistantConnectionId, string>> {
    if (ids.length === 0) return new Map()
    const size = inListSize(ids.length)
    const rows = await connectionNames(this.db, size).all(inListValues(ids, size))
    return new Map(rows.map((row) => [row.id, row.clientName]))
  }

  async insert(record: AssistantConnectionRecord): Promise<void> {
    const { repos, ...rest } = record
    await insertConnection(this.db).run({ ...rest, reposJson: encodeRepos(repos) })
  }

  /** Replace the policy of the member's own live connection. False: there is none. */
  async setPolicy(input: {
    readonly id: AssistantConnectionId
    readonly memberId: UserId
    readonly repos: readonly RepoId[] | null
    readonly agentProfileId: string | null
  }): Promise<boolean> {
    const { repos, ...rest } = input
    const result = await setConnectionPolicy(this.db).run({
      ...rest,
      reposJson: encodeRepos(repos),
    })
    return result.changes > 0
  }

  /** End a live connection. False when it had already ended (its date is kept). */
  async end(id: AssistantConnectionId, at: string): Promise<boolean> {
    return (await endConnection(this.db).run({ id, at })).changes > 0
  }

  /** Move "last used" to `at`, unless it is already `before` or later. */
  async noteUse(id: AssistantConnectionId, at: string, before: string): Promise<void> {
    await noteConnectionUse(this.db).run({ id, at, before })
  }
}
