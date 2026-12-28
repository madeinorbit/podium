/**
 * THE ASSISTANT ENDPOINT IN THE HOSTED SHAPE (POD-9276): two processes with only the `api` role
 * on one database, two provisioned workspaces, hosted mode, on SQLite and Postgres. No process
 * has the `machine` role, so no live composition exists.
 *
 * - a token of A works in both processes, with any selector or none, and never reaches B;
 * - a connection revoked, or a member disabled, through one process is refused by the other on
 *   the next call;
 * - `/mcp` does not take the token, and the endpoint does not take a session's credential;
 * - an `api` process without the plugin's configuration answers 404.
 */
import { expect, test } from 'bun:test'
import { createTestIssuer, TEST_ISSUER, TEST_RESOURCE } from './modules/assistant-mcp/test-issuer'
import {
  CORE_TEST_ASSISTANTS_ENV,
  type CoreTestAssistants,
} from './test-support/core-test-assistants'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { ON_DEMAND_WORKSPACES_ENV } from './test-support/core-test-on-demand'

const A = 'ws_assistant_endpoint_a'
const B = 'ws_assistant_endpoint_b'
const P = 0
const Q = 1
/** An `api` process whose plugin names no endpoint. */
const WITHOUT = 2
const CLIENT = 'https://chatgpt.example/client.json'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: an assistant's token works in every api process, in its own workspace only`, async () => {
    const issuer = await createTestIssuer()
    const assistants: CoreTestAssistants = {
      resource: TEST_RESOURCE,
      issuer: TEST_ISSUER,
      jwks: await issuer.keys(),
    }
    const env = { [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`, PODIUM_DEVELOPMENT: '1' }
    const served = { ...env, [CORE_TEST_ASSISTANTS_ENV]: JSON.stringify(assistants) }
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { [P]: 'api', [Q]: 'api', [WITHOUT]: 'api' },
      env: { [P]: served, [Q]: served, [WITHOUT]: env },
    })
    try {
      const connect = async (workspaceId: string, name: string) => {
        const { memberId, accountId } = (await cluster.workspace(P, {
          op: 'member',
          workspaceId,
          name,
          role: 'admin',
        })) as { memberId: string; accountId: string }
        const connectionId = (await cluster.workspace(P, {
          op: 'assistantConnect',
          workspaceId,
          accountId,
          memberId,
          clientId: CLIENT,
        })) as string
        const claims = { accountId, workspaceId, connectionId, clientId: CLIENT }
        return { memberId, claims, token: await issuer.mint(claims) }
      }
      const post = async (
        index: number,
        token: string | undefined,
        headers: Record<string, string> = {},
        path = '/assistant/mcp',
      ) => {
        const response = await fetch(`${cluster.route(index).httpUrl}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        })
        return { status: response.status, text: await response.text() }
      }

      const alice = await connect(A, 'alice')
      const bob = await connect(B, 'bob')
      const again = await connect(A, 'carol')

      const selectors: Record<string, string>[] = [{}, { 'Podium-Workspace-Id': B }]
      for (const index of [P, Q]) {
        for (const headers of selectors) {
          const answer = await post(index, alice.token, headers)
          expect(answer.status).toBe(200)
          expect(answer.text).toContain('"tools"')
        }
        expect((await post(index, bob.token)).status).toBe(200)
        // A's connection under B's name, and B's account under A's connection.
        const crossed = { ...alice.claims, workspaceId: B }
        expect((await post(index, await issuer.mint(crossed))).status).toBe(401)
        const foreign = { ...alice.claims, accountId: bob.claims.accountId }
        expect((await post(index, await issuer.mint(foreign))).status).toBe(401)
        const unknown = { ...alice.claims, workspaceId: 'ws_never' }
        expect((await post(index, await issuer.mint(unknown))).status).toBe(401)

        const metadata = await fetch(
          `${cluster.route(index).httpUrl}/.well-known/oauth-protected-resource/assistant/mcp`,
        )
        expect(await metadata.json()).toMatchObject({
          resource: TEST_RESOURCE,
          authorization_servers: [TEST_ISSUER],
        })
        // The internal endpoint is another door.
        const internal = await post(index, alice.token, { 'Podium-Workspace-Id': A }, '/mcp')
        expect(internal.status).toBe(401)
        expect((await post(index, undefined, { 'x-podium-mcp-session': 'x' })).status).toBe(401)
      }
      expect((await post(WITHOUT, alice.token)).status).toBe(404)

      await cluster.workspace(P, {
        op: 'assistantRevoke',
        workspaceId: A,
        memberId: alice.memberId,
        connectionId: alice.claims.connectionId,
      })
      expect((await post(Q, alice.token)).status).toBe(401)
      expect((await post(Q, again.token)).status).toBe(200)
      await cluster.workspace(P, {
        op: 'disableMember',
        workspaceId: A,
        memberId: again.memberId,
      })
      expect((await post(Q, again.token)).status).toBe(401)
      expect((await post(Q, bob.token)).status).toBe(200)
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
