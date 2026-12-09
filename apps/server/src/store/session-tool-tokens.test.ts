/**
 * The session tool token at rest (POD-7776, criteria 7 and 8): the database holds the token's
 * salt and hash, never its clear text; a reopened store (a server restart) derives the same
 * token and resolves it to the same session; the row goes with the session row.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type McpCaller, registerMcpRoute } from '../mcp-route'
import { SessionToolTokens, sessionToolTokenHash } from '../modules/sessions/session-tool-tokens'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { inWorkspace, legacyWorkspaceQueries, prepared } from './executor/sync-drizzle'

const S1 = asSessionId('s1')
const S2 = asSessionId('s2')

const allRows = prepared((db, t) =>
  db.select().from(t.sessionToolTokens).where(inWorkspace(t.sessionToolTokens)).prepare(),
)

/** Every stored row of the table, as the database holds it. */
async function rowsOf(store: SessionStore) {
  const queries = legacyWorkspaceQueries(store.database.queries, store.workspaceId)
  return await allRows(queries.db).all()
}

const tokensOf = (store: SessionStore) =>
  new SessionToolTokens({ sessionToolTokens: store.sessionToolTokens, secrets: store.secrets })

describe('session tool tokens at rest', () => {
  let directory: string
  let path: string
  const open: SessionStore[] = []

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'session-tool-tokens-'))
    path = join(directory, 'podium.db')
  })

  afterEach(async () => {
    for (const store of open.splice(0)) await store.close().catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  })

  async function openStore(): Promise<SessionStore> {
    const store = await openTestStore(path)
    open.push(store)
    return store
  }

  /** One server's `/mcp` route resolves callers through its own token service. */
  function serve(store: SessionStore, seen: McpCaller[]) {
    const app = new Hono()
    const tokens = tokensOf(store)
    registerMcpRoute(
      app,
      {
        mcpToolSpecs: () => [],
        callMcpTool: async (name, _args, caller) => {
          seen.push(caller)
          return `${name} for ${caller.sessionId}`
        },
      },
      { resolveSession: (token) => tokens.sessionOf(token) },
    )
    return async (sessionToken: string) => {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-podium-mcp-session': sessionToken,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 't' },
        }),
      })
      return res.status
    }
  }

  it('stores the salt and the hash only, one row per session, made once', async () => {
    const store = await openStore()
    const tokens = tokensOf(store)
    const token = await tokens.tokenFor(S1)
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(await tokens.tokenFor(S1)).toBe(token)
    const rows = await rowsOf(store)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: S1, tokenHash: sessionToolTokenHash(token) })
    // The clear text is nowhere in the row.
    expect(JSON.stringify(rows[0])).not.toContain(token)
    // Another session gets another token.
    const other = await tokens.tokenFor(S2)
    expect(other).not.toBe(token)
    expect(await tokens.sessionOf(other)).toBe(S2)
    expect(await tokens.sessionOf(token)).toBe(S1)
    expect(await tokens.sessionOf('forged')).toBeUndefined()
    expect(await tokens.sessionOf('')).toBeUndefined()
  })

  it('derives the same token and resolves it after a restart', async () => {
    const before = await openStore()
    const token = await tokensOf(before).tokenFor(S1)
    await before.close()
    open.splice(open.indexOf(before), 1)

    const after = await openStore()
    expect(await tokensOf(after).sessionOf(token)).toBe(S1)
    expect(await tokensOf(after).tokenFor(S1)).toBe(token)
  })

  it('the same saved token calls tools through two routes over one store', async () => {
    const store = await openStore()
    const token = await tokensOf(store).tokenFor(S1)
    const seen: McpCaller[] = []
    const first = serve(store, seen)
    const second = serve(store, seen)
    expect(await first(token)).toBe(200)
    expect(await second(token)).toBe(200)
    expect(await first('forged')).toBe(401)
    expect(await second('forged')).toBe(401)
    expect(seen).toEqual([{ sessionId: S1 }, { sessionId: S1 }])
  })

  it('an agent started before a restart calls a tool after it as the same session', async () => {
    const seen: McpCaller[] = []
    const before = await openStore()
    // The token the agent's mount carries, made at its start.
    const token = await tokensOf(before).tokenFor(S1)
    expect(await serve(before, seen)(token)).toBe(200)
    await before.close()
    open.splice(open.indexOf(before), 1)

    const after = await openStore()
    expect(await serve(after, seen)(token)).toBe(200)
    expect(await serve(after, seen)('forged')).toBe(401)
    expect(seen).toEqual([{ sessionId: S1 }, { sessionId: S1 }])
  })

  it('goes with the session row', async () => {
    const store = await openStore()
    const tokens = tokensOf(store)
    const token = await tokens.tokenFor(S1)
    await tokens.tokenFor(S2)
    await store.sessions.purgeSession(fixtureWriteScope(), S1)
    expect(await tokens.sessionOf(token)).toBeUndefined()
    expect((await rowsOf(store)).map((row) => row.sessionId)).toEqual([S2])
    // A start after the purge would make a new token, never the old one.
    expect(await tokens.tokenFor(S1)).not.toBe(token)
  })
})
