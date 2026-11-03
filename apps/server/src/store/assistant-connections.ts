/**
 * ASSISTANT CONNECTIONS — the store half (POD-6313, design §2.1).
 *
 * One row per (member, OAuth client) an outside assistant connects with. The
 * row is ADR 9's delegation record for that assistant (ADR 1 matrix row
 * `delegation-record`): it names the actor (`connection:<id>`), the member it
 * acts for, and its home issue, whose subtree is its scope. It holds NO
 * effective rights: `modules/assistant-connections/service.ts` resolves the
 * member's current rights at every call.
 *
 * Plain reads and writes only. Policy (who may create, what a refusal says)
 * belongs to the service.
 */

import type { AssistantConnectionId, IssueId, UserId } from '@podium/model'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { assistantConnections } from '../migrations/schema'
import type { StoreDrizzle, StoreQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  param,
  prepared,
  preparedFamily,
} from './executor/sync-drizzle'

type ConnectionRow = typeof assistantConnections.$inferSelect

/** A stored assistant connection, decoded. */
export interface AssistantConnectionRecord {
  readonly id: AssistantConnectionId
  readonly memberId: UserId
  readonly clientId: string
  readonly clientName: string
  readonly homeIssueId: IssueId
  /** Repo allowlist; `null` = every repo the member can use. */
  readonly repos: readonly string[] | null
  /** Profile a task starts with; `null` = the member's default. */
  readonly agentProfileId: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
  readonly revokedAt: string | null
}

/**
 * The allowlist column FAILS CLOSED: a value this build cannot read as a list
 * of strings is an EMPTY allowlist (no repo), never `null` (every repo). A
 * corrupted narrowing must not decode as the widest setting.
 */
function decodeRepos(raw: string | null): readonly string[] | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')) {
      return parsed as string[]
    }
  } catch {
    // fall through to the closed answer
  }
  return []
}

function toRecord(row: ConnectionRow): AssistantConnectionRecord {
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

// Every query this repository runs, prepared once per store [POD-6147].

const insertConnection = prepared((db: StoreDrizzle) =>
  db
    .insert(assistantConnections)
    .values({
      id: sql.placeholder('id'),
      memberId: sql.placeholder('memberId'),
      clientId: sql.placeholder('clientId'),
      clientName: sql.placeholder('clientName'),
      homeIssueId: sql.placeholder('homeIssueId'),
      reposJson: sql.placeholder('reposJson'),
      agentProfileId: sql.placeholder('agentProfileId'),
      createdAt: sql.placeholder('createdAt'),
      lastUsedAt: sql.placeholder('lastUsedAt'),
      revokedAt: sql.placeholder('revokedAt'),
    })
    .prepare(),
)

const connectionById = prepared((db: StoreDrizzle) =>
  db
    .select()
    .from(assistantConnections)
    .where(eq(assistantConnections.id, param(assistantConnections.id, 'id')))
    .prepare(),
)

const activeConnectionOfClient = prepared((db: StoreDrizzle) =>
  db
    .select()
    .from(assistantConnections)
    .where(
      and(
        eq(assistantConnections.memberId, param(assistantConnections.memberId, 'memberId')),
        eq(assistantConnections.clientId, param(assistantConnections.clientId, 'clientId')),
        isNull(assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

const connectionsOfMember = prepared((db: StoreDrizzle) =>
  db
    .select()
    .from(assistantConnections)
    .where(eq(assistantConnections.memberId, param(assistantConnections.memberId, 'memberId')))
    .orderBy(desc(assistantConnections.createdAt))
    .prepare(),
)

const activeConnectionOfHomeIssue = prepared((db: StoreDrizzle) =>
  db
    .select({ id: assistantConnections.id })
    .from(assistantConnections)
    .where(
      and(
        eq(
          assistantConnections.homeIssueId,
          param(assistantConnections.homeIssueId, 'homeIssueId'),
        ),
        isNull(assistantConnections.revokedAt),
      ),
    )
    .limit(1)
    .prepare(),
)

/** Any connection, revoked ones included, whose home issue is one of these. */
const connectionOfAnyHomeIssue = preparedFamily((db: StoreDrizzle, size: number) =>
  db
    .select({ id: assistantConnections.id })
    .from(assistantConnections)
    .where(inListOf(assistantConnections.homeIssueId, size))
    .limit(1)
    .prepare(),
)

const setRepos = prepared((db: StoreDrizzle) =>
  db
    .update(assistantConnections)
    .set({ reposJson: sql.placeholder('reposJson') })
    .where(eq(assistantConnections.id, param(assistantConnections.id, 'id')))
    .returning()
    .prepare(),
)

const setAgentProfile = prepared((db: StoreDrizzle) =>
  db
    .update(assistantConnections)
    .set({ agentProfileId: sql.placeholder('agentProfileId') })
    .where(eq(assistantConnections.id, param(assistantConnections.id, 'id')))
    .returning()
    .prepare(),
)

/** Only an unrevoked row is revoked, so the first revoke's time is the one kept. */
const revokeConnection = prepared((db: StoreDrizzle) =>
  db
    .update(assistantConnections)
    .set({ revokedAt: sql.placeholder('revokedAt') })
    .where(
      and(
        eq(assistantConnections.id, param(assistantConnections.id, 'id')),
        isNull(assistantConnections.revokedAt),
      ),
    )
    .prepare(),
)

const setLastUsed = prepared((db: StoreDrizzle) =>
  db
    .update(assistantConnections)
    .set({ lastUsedAt: sql.placeholder('lastUsedAt') })
    .where(eq(assistantConnections.id, param(assistantConnections.id, 'id')))
    .prepare(),
)

export class AssistantConnectionsRepository {
  private readonly rootDb: StoreDrizzle

  constructor(queries: StoreQueries) {
    this.rootDb = queries.rootDb
  }

  /** The store's one drizzle instance; the executor routes each statement to the current transaction. */
  protected get db(): StoreDrizzle {
    return this.rootDb
  }

  async insert(record: AssistantConnectionRecord): Promise<void> {
    await insertConnection(this.db).run({
      id: record.id,
      memberId: record.memberId,
      clientId: record.clientId,
      clientName: record.clientName,
      homeIssueId: record.homeIssueId,
      reposJson: record.repos === null ? null : JSON.stringify(record.repos),
      agentProfileId: record.agentProfileId,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      revokedAt: record.revokedAt,
    })
  }

  async get(id: AssistantConnectionId): Promise<AssistantConnectionRecord | undefined> {
    const row = await connectionById(this.db).get({ id })
    return row ? toRecord(row) : undefined
  }

  /** The member's unrevoked connection for this OAuth client, if any. */
  async activeFor(
    memberId: UserId,
    clientId: string,
  ): Promise<AssistantConnectionRecord | undefined> {
    const row = await activeConnectionOfClient(this.db).get({ memberId, clientId })
    return row ? toRecord(row) : undefined
  }

  /** Every connection the member made, revoked ones included, newest first. */
  async listForMember(memberId: UserId): Promise<AssistantConnectionRecord[]> {
    return (await connectionsOfMember(this.db).all({ memberId })).map(toRecord)
  }

  /** Whether `issueId` is the home issue of a connection that is not revoked. */
  async isActiveHomeIssue(issueId: string): Promise<boolean> {
    return (await activeConnectionOfHomeIssue(this.db).get({ homeIssueId: issueId })) !== undefined
  }

  /**
   * Whether any of `issueIds` is the home issue of a connection, REVOKED ONES
   * INCLUDED: work an assistant delegated stays delegated after the person
   * revokes the connection. One statement per 500 ids.
   */
  async anyIsHomeIssue(issueIds: readonly string[]): Promise<boolean> {
    for (let at = 0; at < issueIds.length; at += 500) {
      const chunk = issueIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      if ((await connectionOfAnyHomeIssue(this.db, size).all(inListValues(chunk, size))).length > 0)
        return true
    }
    return false
  }

  async setRepos(
    id: AssistantConnectionId,
    repos: readonly string[] | null,
  ): Promise<AssistantConnectionRecord | undefined> {
    const [row] = await setRepos(this.db).all({
      id,
      reposJson: repos === null ? null : JSON.stringify(repos),
    })
    return row ? toRecord(row) : undefined
  }

  async setAgentProfile(
    id: AssistantConnectionId,
    agentProfileId: string | null,
  ): Promise<AssistantConnectionRecord | undefined> {
    const [row] = await setAgentProfile(this.db).all({ id, agentProfileId })
    return row ? toRecord(row) : undefined
  }

  /** Revoke; a second revoke keeps the first time. True when this call revoked it. */
  async revoke(id: AssistantConnectionId, at: string): Promise<boolean> {
    return Number((await revokeConnection(this.db).run({ id, revokedAt: at })).changes) === 1
  }

  async touchLastUsed(id: AssistantConnectionId, at: string): Promise<void> {
    await setLastUsed(this.db).run({ id, lastUsedAt: at })
  }
}
