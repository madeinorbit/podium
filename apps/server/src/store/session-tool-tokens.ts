// workspace-scoped (POD-6959)
/**
 * The tool token of each session (POD-7776): its salt and the SHA-256 of its clear text, never the
 * clear text. Pure persistence; the token is made and derived in
 * `modules/sessions/session-tool-tokens.ts`. The row goes with the session row
 * (`SessionsRepository.purgeSession`), and every row with the token key at a vault reset.
 */

import type { SessionId } from '@podium/model'
import { eq, sql } from 'drizzle-orm'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** One session's stored token: its salt and the hash of its clear text. */
export interface SessionToolTokenRow {
  readonly sessionId: SessionId
  readonly salt: string
  readonly tokenHash: string
}

const P = (name: string) => sql.placeholder(name)
const tokens = (t: StoreTables) => t.sessionToolTokens

const tokenOfSession = prepared((db, t) =>
  db
    .select({
      sessionId: tokens(t).sessionId,
      salt: tokens(t).salt,
      tokenHash: tokens(t).tokenHash,
    })
    .from(tokens(t))
    .where(inWorkspace(tokens(t), eq(tokens(t).sessionId, param(tokens(t).sessionId, 'sessionId'))))
    .prepare(),
)

const sessionOfHash = prepared((db, t) =>
  db
    .select({ sessionId: tokens(t).sessionId })
    .from(tokens(t))
    .where(inWorkspace(tokens(t), eq(tokens(t).tokenHash, param(tokens(t).tokenHash, 'tokenHash'))))
    .prepare(),
)

/** A first write that keeps a row already there: a concurrent first use keeps the other's. */
const insertTokenIfAbsent = prepared((db, t) =>
  db
    .insert(tokens(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      salt: P('salt'),
      tokenHash: P('tokenHash'),
      createdAt: P('now'),
    })
    .onConflictDoNothing({ target: [tokens(t).workspaceId, tokens(t).sessionId] })
    .prepare(),
)

/** Every token of the workspace: they derive from the key a vault reset deletes. */
const deleteAllTokens = prepared((db, t) =>
  db
    .delete(tokens(t))
    .where(inWorkspace(tokens(t)))
    .prepare(),
)

export class SessionToolTokensRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /** One workspace's queries (POD-6959 design 2.4): every statement binds its workspace. */
  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  protected get db(): WorkspaceDb {
    return this.scope
  }

  /** The stored token of one session, or `undefined`. */
  async get(sessionId: SessionId): Promise<SessionToolTokenRow | undefined> {
    return (await tokenOfSession(this.db).get({ sessionId })) ?? undefined
  }

  /** The session whose token hashes to this, or `undefined`. */
  async sessionOf(tokenHash: string): Promise<SessionId | undefined> {
    return (await sessionOfHash(this.db).get({ tokenHash }))?.sessionId ?? undefined
  }

  /**
   * Vault reset (POD-8454): the workspace's token key is sealed, so it goes with the data key,
   * and every stored token, which only that key derives, goes with it. A session's next start
   * makes its token anew under the next key.
   */
  async clearAll(): Promise<void> {
    await deleteAllTokens(this.db).run()
  }

  /**
   * Store a session's token unless it has one, and answer the row that is stored: the one
   * written here, or the one a concurrent first use wrote.
   */
  async insertIfAbsent(row: SessionToolTokenRow, now: number): Promise<SessionToolTokenRow> {
    return await this.createOrJoinTransaction(async () => {
      await insertTokenIfAbsent(this.db).run({ ...row, now })
      const stored = await tokenOfSession(this.db).get({ sessionId: row.sessionId })
      if (!stored) throw new Error('session tool token is missing after its insert')
      return stored
    })
  }
}
