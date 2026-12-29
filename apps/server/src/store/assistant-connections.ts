// workspace-scoped (POD-6959)

/**
 * ASSISTANT CONNECTIONS: the `assistant_connections` table (POD-9275). Rows only. Who may
 * create, change or end one, and what a refusal says, is `AssistantConnectionService`'s
 * (`modules/assistant-connections/service.ts`).
 *
 * A row is read from the database at every question and nothing here is held between two of
 * them: an answer kept for a moment would keep a revoked assistant working for that moment.
 */
import {
  type AssistantConnectionId,
  asIssueId,
  type IssueId,
  type MachineId,
  type RepoId,
  type UserId,
} from '@podium/model'
import { asc, desc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm'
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

const P = (name: string) => sql.placeholder(name)

/** `home_issue_id` of a connection that never had a home issue: the column is NOT NULL. */
const NO_HOME = asIssueId('')

/**
 * What the tasks of a connection run with unless something else is named (POD-9405), as ids; `null`:
 * nothing is remembered. Stored as said, never checked here: a start checks them (start-options.ts).
 */
export interface RememberedChoices {
  readonly machineId: MachineId | null
  readonly agent: string | null
  readonly model: string | null
  readonly effort: string | null
}

export const NOTHING_REMEMBERED: RememberedChoices = {
  machineId: null,
  agent: null,
  model: null,
  effort: null,
}

/** A stored assistant connection, decoded. */
export interface AssistantConnectionRecord {
  readonly id: AssistantConnectionId
  readonly memberId: UserId
  /** The OAuth client's id, as the authorization server names it. */
  readonly clientId: string
  /** The name the client registered with. What to show is {@link connectionName}. */
  readonly clientName: string
  /** What its member calls it; `null`: they gave no name of their own. */
  readonly nickname: string | null
  /** The repositories it may use, by id; `null`: every repository of the workspace. */
  readonly repos: readonly RepoId[] | null
  /** The profile its tasks start with; `null`: the member's default. */
  readonly agentProfileId: string | null
  readonly defaults: RememberedChoices
  readonly createdAt: string
  readonly lastUsedAt: string | null
  readonly revokedAt: string | null
  /** It reaches its member's tasks; `false`: only those it started (POD-9313). */
  readonly allTasks: boolean
  /** Since when its member has it paused; `null`: it may act. */
  readonly pausedAt: string | null
  /**
   * LEGACY(remove-after: 2027-03): the home issue a connection made before POD-9313 still files
   * its pause under, until the job lifted its tasks (`legacy-home.ts`). `null`: none.
   */
  readonly legacyHome: IssueId | null
}

/** What a connection's assistant is called, everywhere it is named: its member's own name first. */
export const connectionName = (
  row: Pick<AssistantConnectionRecord, 'clientName' | 'nickname'>,
): string => row.nickname ?? row.clientName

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

/** LEGACY(remove-after: 2027-03): one connection whose home issue is not lifted yet, ended ones
 *  included; removing it needs every home retired (`legacy-home.ts`). */
const connectionWithHome = prepared((db, t) =>
  db
    .select()
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        ne(t.assistantConnections.homeIssueId, NO_HOME),
        isNull(t.assistantConnections.homeRetiredAt),
      ),
    )
    .orderBy(asc(t.assistantConnections.id))
    .limit(1)
    .prepare(),
)

/** LEGACY(remove-after: 2027-03): its home issue decides nothing from now on. */
const retireConnectionHome = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({ homeRetiredAt: P('at'), pausedAt: P('pausedAt') })
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
      ),
    )
    .prepare(),
)

/** The names of these connections, ended ones included. */
const connectionNames = preparedFamily((db, t, size: number) =>
  db
    .select({
      id: t.assistantConnections.id,
      clientName: t.assistantConnections.clientName,
      nickname: t.assistantConnections.nickname,
    })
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
      nickname: P('nickname'),
      homeIssueId: P('homeIssueId'),
      reposJson: P('reposJson'),
      agentProfileId: P('agentProfileId'),
      defaultMachineId: P('defaultMachineId'),
      defaultAgent: P('defaultAgent'),
      defaultModel: P('defaultModel'),
      defaultEffort: P('defaultEffort'),
      createdAt: P('createdAt'),
      lastUsedAt: P('lastUsedAt'),
      revokedAt: P('revokedAt'),
      allTasks: P('allTasks'),
      pausedAt: P('pausedAt'),
    })
    .prepare(),
)

/** The member's own live row, so a change can name neither someone else's nor an ended one. */
const setConnectionPolicy = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({
      nickname: P('nickname'),
      reposJson: P('reposJson'),
      agentProfileId: P('agentProfileId'),
      defaultMachineId: P('defaultMachineId'),
      defaultAgent: P('defaultAgent'),
      defaultModel: P('defaultModel'),
      defaultEffort: P('defaultEffort'),
      allTasks: P('allTasks'),
      pausedAt: P('pausedAt'),
    })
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

const defaultColumns = (defaults: RememberedChoices) => ({
  defaultMachineId: defaults.machineId,
  defaultAgent: defaults.agent,
  defaultModel: defaults.model,
  defaultEffort: defaults.effort,
})

function toRecord(row: typeof assistantConnections.$inferSelect): AssistantConnectionRecord {
  return {
    id: row.id,
    memberId: row.memberId,
    clientId: row.clientId,
    clientName: row.clientName,
    nickname: row.nickname,
    repos: decodeRepos(row.reposJson),
    agentProfileId: row.agentProfileId,
    defaults: {
      machineId: row.defaultMachineId,
      agent: row.defaultAgent,
      model: row.defaultModel,
      effort: row.defaultEffort,
    },
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    allTasks: row.allTasks,
    pausedAt: row.pausedAt,
    legacyHome: row.homeRetiredAt === null && row.homeIssueId !== NO_HOME ? row.homeIssueId : null,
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

  /** A connection whose home issue is not lifted yet ({@link AssistantConnectionRecord.legacyHome}). */
  async withLegacyHome(): Promise<AssistantConnectionRecord | undefined> {
    const row = await connectionWithHome(this.db).get({})
    return row ? toRecord(row) : undefined
  }

  /** Its home issue was lifted: `pausedAt` is what the home said of it. */
  async retireHome(id: AssistantConnectionId, at: string, pausedAt: string | null): Promise<void> {
    await retireConnectionHome(this.db).run({ id, at, pausedAt })
  }

  /** What each of these connections' assistants is called, ended connections included. */
  async namesAmong(
    ids: readonly AssistantConnectionId[],
  ): Promise<ReadonlyMap<AssistantConnectionId, string>> {
    if (ids.length === 0) return new Map()
    const size = inListSize(ids.length)
    const rows = await connectionNames(this.db, size).all(inListValues(ids, size))
    return new Map(rows.map((row) => [row.id, connectionName(row)]))
  }

  async insert(record: AssistantConnectionRecord): Promise<void> {
    const { repos, legacyHome, defaults, ...rest } = record
    await insertConnection(this.db).run({
      ...rest,
      ...defaultColumns(defaults),
      homeIssueId: legacyHome ?? NO_HOME,
      reposJson: encodeRepos(repos),
    })
  }

  /** Replace the policy of the member's own live connection. False: there is none. */
  async setPolicy(input: {
    readonly id: AssistantConnectionId
    readonly memberId: UserId
    readonly nickname: string | null
    readonly repos: readonly RepoId[] | null
    readonly agentProfileId: string | null
    readonly defaults: RememberedChoices
    readonly allTasks: boolean
    readonly pausedAt: string | null
  }): Promise<boolean> {
    const { repos, defaults, ...rest } = input
    const result = await setConnectionPolicy(this.db).run({
      ...rest,
      ...defaultColumns(defaults),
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
