/**
 * THE SESSION TOOL TOKEN (POD-7776 design 6): one opaque secret per session, which its agent
 * sends to the server's `/mcp` route so the server knows the calling session.
 *
 * Nothing stores the clear text. A session's row holds a random salt and the SHA-256 of the
 * token; the token is
 *
 *     base64url(HMAC-SHA256(key, "podium.session-tool-token.v1" ‖ 0 ‖ sessionId ‖ 0 ‖ salt))
 *
 * with `key` the workspace's `sessionTools.tokenKey` secret (`workspace_secrets`, server-only).
 * So every start derives the same clear text again from what is stored, a server restart or a
 * second server process changes nothing for a running agent, and the route finds the session by
 * the token's hash. The row is made when a tool mount provider first asks for the token, and goes
 * with the session row.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { SessionId, UserId } from '@podium/model'

const DOMAIN = 'podium.session-tool-token.v1'

export interface SessionToolTokenPorts {
  readonly sessionToolTokens: {
    get(
      sessionId: SessionId,
    ): Promise<{ sessionId: SessionId; salt: string; tokenHash: string } | undefined>
    sessionOf(tokenHash: string): Promise<SessionId | undefined>
    insertIfAbsent(
      row: { sessionId: SessionId; salt: string; tokenHash: string },
      now: number,
    ): Promise<{ sessionId: SessionId; salt: string; tokenHash: string }>
  }
  readonly secrets: { sessionToolTokenKey(): Promise<Buffer> }
}

/** The SHA-256 of a token's clear text, hex: what the database holds and the route looks up. */
export function sessionToolTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function derive(key: Buffer, sessionId: SessionId, salt: string): string {
  return createHmac('sha256', key)
    .update(`${DOMAIN}\0${sessionId}\0${salt}`, 'utf8')
    .digest('base64url')
}

export class SessionToolTokens {
  constructor(
    private readonly store: SessionToolTokenPorts,
    private readonly now: () => number = Date.now,
  ) {}

  /** The session's token in clear text: derived from its stored salt, made on first use. */
  async tokenFor(sessionId: SessionId): Promise<string> {
    const key = await this.store.secrets.sessionToolTokenKey()
    const stored = await this.store.sessionToolTokens.get(sessionId)
    if (stored) return this.checked(key, stored)
    const salt = randomBytes(16).toString('base64url')
    const token = derive(key, sessionId, salt)
    const kept = await this.store.sessionToolTokens.insertIfAbsent(
      { sessionId, salt, tokenHash: sessionToolTokenHash(token) },
      this.now(),
    )
    // A concurrent first use wrote its row first: that row's token is the session's.
    return kept.salt === salt ? token : this.checked(key, kept)
  }

  /** The session a token names, or `undefined` for a token no session has. */
  async sessionOf(token: string): Promise<SessionId | undefined> {
    if (!token) return undefined
    return await this.store.sessionToolTokens.sessionOf(sessionToolTokenHash(token))
  }

  /** The token a stored row derives; a row whose hash does not match (the key changed) is a
   *  fault, said once here rather than as a 401 the agent cannot explain. */
  private checked(key: Buffer, row: { sessionId: SessionId; salt: string; tokenHash: string }) {
    const token = derive(key, row.sessionId, row.salt)
    if (sessionToolTokenHash(token) !== row.tokenHash) {
      throw new Error(
        `the tool token of session ${row.sessionId} no longer derives from the workspace key`,
      )
    }
    return token
  }
}

/** What {@link sessionOfActingOwner} reads besides the token row. */
export interface SessionToolCallerPorts extends SessionToolTokenPorts {
  readonly sessions: {
    loadSession(sessionId: SessionId): Promise<{ ownerUserId?: UserId } | undefined>
  }
  /** The owner's account, or `undefined` when they may not act (disabled, removed, no row). */
  readonly users: { get(userId: UserId): Promise<object | undefined> }
}

/**
 * THE SESSION A TOKEN NAMES, WHILE ITS OWNER MAY ACT (POD-8449). A token is its session's, and
 * a session acts for its owner: once the owner is disabled or removed, every call their agents
 * make answers like an unknown session's (`SessionPrincipals.capabilityForSession`), so the
 * token is refused from the first request after that commit. Three reads by primary key: the
 * token's row, the session's row and the owner's row; nothing is cached.
 */
export async function sessionOfActingOwner(
  store: SessionToolCallerPorts,
  token: string,
): Promise<SessionId | undefined> {
  const sessionId = await new SessionToolTokens(store).sessionOf(token)
  if (sessionId === undefined) return undefined
  const owner = (await store.sessions.loadSession(sessionId))?.ownerUserId
  if (owner === undefined || (await store.users.get(owner)) === undefined) return undefined
  return sessionId
}
