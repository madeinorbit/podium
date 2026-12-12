/**
 * THE DATA ROUTES IN THE SPLIT SHAPE (POD-8091, acceptance 1 to 5): an api-only process P and a
 * machine-only process M on one database, two provisioned workspaces A and B, hosted mode, none
 * named, on SQLite and Postgres.
 *
 * Each route takes its workspace's parts from the request's data composition. A and B hold the
 * SAME session id and the SAME artifact id with different content, so a read that crossed
 * workspaces would show the other workspace's content:
 *
 * - artifacts: a read with B's selector returns B's bytes; a path naming A with B's selector is
 *   refused `workspace_selector_conflict`;
 * - `/mcp`: a token resolves in its own workspace only; one of A with B's selector is an unknown
 *   token (401);
 * - live grants: a grant asked in B names only B's sessions, signed for B;
 * - assets: a session of A is readable by its owner through P (no registry: the bytes are a
 *   machine query, here to an offline machine), and a session of A through B is no session;
 * - `/version` of P: process totals only, no installation field, no workspace id, no load;
 * - the installation's routes answer 404 on both processes;
 * - `/desktop-stream/*`: not registered on P (404); on M served from the request's own live
 *   composition only while it is live there.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { LiveGrantKeyRing, mintLiveGrantKey, verifyLiveGrant } from '@podium/live-grants'
import { CAP_SYNC_HTTP_V1, CLIENT_WIRE_VERSION } from '@podium/protocol'
import WebSocket from 'ws'
import { LIVE_GRANT_KEYS_FILE_ENV } from './modules/live-grants/keys'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import {
  type CoreWorkspaceHosts,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
const A = 'ws_data_routes_a'
const B = 'ws_data_routes_b'
const P = 0
const M = 1
/** One session id in both workspaces, owned by each workspace's own member. */
const SAME_SESSION = 'ses_data_same'
/** A session only A has. */
const ONLY_A = 'ses_data_only_a'
const ISSUE = 'iss_1'
/** One artifact id in both workspaces. */
const ARTIFACT = 'abc123'
const ring = new LiveGrantKeyRing([mintLiveGrantKey('k-data-routes')])

interface Member {
  memberId: string
  accountId: string
  cookie: string
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting for the client socket')
    await delay(10)
  }
}

async function split(engine: 'sqlite' | 'pg', keyFile: string) {
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    [LIVE_GRANT_KEYS_FILE_ENV]: keyFile,
    PODIUM_DEVELOPMENT: '1',
    PODIUM_PUBLIC_URL: 'https://podium.example',
  }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { [P]: 'api', [M]: 'machine' },
    env: { [P]: env, [M]: env },
  })
  expect(cluster.route(P).pid).not.toBe(cluster.route(M).pid)
  return cluster
}

async function member(cluster: Cluster, workspaceId: string, name: string) {
  return (await cluster.workspace(P, {
    op: 'member',
    workspaceId,
    name,
    role: 'admin',
  })) as Member
}

/** A request to process `index`, routed to `workspace`, signed in with `cookie`. */
async function send(
  cluster: Cluster,
  index: number,
  workspace: string,
  path: string,
  init: { cookie?: string; headers?: Record<string, string>; method?: string; body?: unknown } = {},
) {
  const route = cluster.routeIn(index, workspace, init.cookie)
  return await fetch(`${route.httpUrl}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...route.clientHeaders,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
}

/** A client socket of `workspace` on M, past its welcome: the workspace is live on M meanwhile. */
async function client(cluster: Cluster, workspace: string, cookie: string) {
  const route = cluster.routeIn(M, workspace, cookie)
  const socket = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
  const frames: { type: string }[] = []
  socket.on('message', (raw, binary) => {
    if (!binary) frames.push(JSON.parse(raw.toString()))
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
    socket.once('unexpected-response', (_req, response) =>
      reject(new Error(`upgrade: ${response.statusCode}`)),
    )
  })
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until(() => frames.some((frame) => frame.type === 'welcome'))
  return socket
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: the data routes serve A and B from an api process, each from its own rows`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-data-routes-'))
    const keyFile = join(dir, 'live-grant-keys.json')
    writeFileSync(keyFile, ring.toJson({ includePrivate: true }))
    const cluster = await split(engine, keyFile)
    try {
      // (3) P's /version before anything else: the process only, and it loads nothing.
      const before = (await cluster.workspace(P, { op: 'hosts' })) as CoreWorkspaceHosts
      const versionText = await (await fetch(`${cluster.route(P).httpUrl}/version`)).text()
      const after = (await cluster.workspace(P, { op: 'hosts' })) as CoreWorkspaceHosts
      expect(after.data.loads).toBe(before.data.loads)
      expect(after.stores).toBe(before.stores)
      expect(versionText).not.toContain(A)
      expect(versionText).not.toContain(B)
      const version = JSON.parse(versionText) as Record<string, unknown> & {
        process: { registriesConstructed: number; liveHost: unknown }
        components: Record<string, unknown>
      }
      expect(version.process.registriesConstructed).toBe(0)
      expect(version.process.liveHost).toBeNull()
      for (const field of [
        'installationId',
        'installationPublicKey',
        'stableLink',
        'installKind',
        'feedScoping',
        'daemonConnected',
        'target',
      ]) {
        expect(version, field).not.toHaveProperty(field)
      }
      expect(version.components).not.toHaveProperty('daemon')

      // (5) The installation's routes: neither process is one.
      for (const index of [P, M]) {
        const origin = cluster.route(index).httpUrl
        expect(
          (await fetch(`${origin}/.well-known/podium/locate`, { method: 'OPTIONS' })).status,
        ).toBe(404)
        expect(
          (await fetch(`${origin}/.well-known/podium/locate`, { method: 'POST', body: '{}' }))
            .status,
        ).toBe(404)
      }

      const alice = await member(cluster, A, 'alice')
      const bob = await member(cluster, B, 'bob')
      for (const [workspace, owner] of [
        [A, alice],
        [B, bob],
      ] as const) {
        await cluster.workspace(P, {
          op: 'seedSession',
          workspaceId: workspace,
          sessionId: SAME_SESSION,
          machineId: `m_${workspace}`,
          title: `session of ${workspace}`,
          ownerUserId: owner.memberId,
        })
        await cluster.workspace(P, {
          op: 'seedArtifact',
          workspaceId: workspace,
          issueId: ISSUE,
          artifactId: ARTIFACT,
          path: 'r.md',
          text: `artifact of ${workspace}`,
        })
      }
      await cluster.workspace(P, {
        op: 'seedSession',
        workspaceId: A,
        sessionId: ONLY_A,
        machineId: `m_${A}`,
        title: 'only in A',
        ownerUserId: alice.memberId,
      })

      // (1, 2) Artifacts: each workspace's own bytes; a path naming A with B's selector refused.
      const artifactPath = `/files/artifact/${ISSUE}/${ARTIFACT}/r.md`
      for (const [workspace, person] of [
        [A, alice],
        [B, bob],
      ] as const) {
        const read = await send(cluster, P, workspace, artifactPath, { cookie: person.cookie })
        expect(read.status).toBe(200)
        expect(await read.text()).toBe(`artifact of ${workspace}`)
      }
      const crossed = await send(
        cluster,
        P,
        B,
        `/files/artifact/workspace/${A}/${ISSUE}/${ARTIFACT}/r.md`,
        { cookie: bob.cookie },
      )
      expect(crossed.status).toBe(400)
      expect(await crossed.json()).toMatchObject({ error: 'workspace_selector_conflict' })

      // (1, 2) /mcp: a known token in its workspace, an unknown one, and one of A with B's selector.
      const tokenOf = async (workspace: string) =>
        (await cluster.workspace(P, {
          op: 'toolToken',
          workspaceId: workspace,
          sessionId: SAME_SESSION,
        })) as string
      const tokenA = await tokenOf(A)
      const tokenB = await tokenOf(B)
      expect(tokenA).not.toBe(tokenB)
      const mcp = async (workspace: string, token: string) =>
        (
          await send(cluster, P, workspace, '/mcp', {
            headers: { 'x-podium-mcp-session': token },
            body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
          })
        ).status
      expect(await mcp(A, tokenA)).toBe(200)
      expect(await mcp(B, tokenB)).toBe(200)
      expect(await mcp(A, 'not-a-token')).toBe(401)
      expect(await mcp(B, tokenA)).toBe(401)
      expect(await mcp(A, tokenB)).toBe(401)

      // (1, 2) Live grants: each names its own workspace's sessions and is signed for it.
      const grantIn = async (workspace: string, person: Member) => {
        const response = await send(cluster, P, workspace, '/live/grant', {
          cookie: person.cookie,
          body: { sessions: [SAME_SESSION, ONLY_A] },
        })
        expect(response.status).toBe(200)
        const { grant } = (await response.json()) as { grant: string }
        const verified = verifyLiveGrant(grant, {
          keys: ring.publicOnly(),
          workspace,
          kind: 'client',
        })
        if (!verified.ok) throw new Error(verified.refusal)
        expect(verified.grant.member).toBe(person.memberId)
        const other = workspace === A ? B : A
        expect(
          verifyLiveGrant(grant, { keys: ring.publicOnly(), workspace: other, kind: 'client' }),
        ).toEqual({ ok: false, refusal: 'wrong-workspace' })
        return [...verified.grant.sessionIds()].sort()
      }
      expect(await grantIn(A, alice)).toEqual([ONLY_A, SAME_SESSION].sort())
      expect(await grantIn(B, bob)).toEqual([SAME_SESSION])

      // (4) The desktop stream: not registered on P; on M only while the workspace is live there.
      // Checked before the asset reads below: a relayed machine query is answered in the link
      // holder's live composition, so it makes the workspace live on M.
      const liveOnM = async () =>
        ((await cluster.workspace(M, { op: 'hosts' })) as CoreWorkspaceHosts).live?.ids ?? []
      expect(await liveOnM()).not.toContain(A)
      const bootstrap = (index: number, workspace: string, sessionId: string, cookie: string) =>
        send(cluster, index, workspace, `/desktop-stream/session/${sessionId}/`, { cookie })
      expect((await bootstrap(P, A, ONLY_A, alice.cookie)).status).toBe(404)
      // Not live on M: no transport holds a view grant for it, as the stream's upgrade answers.
      const notLive = await bootstrap(M, A, ONLY_A, alice.cookie)
      expect(notLive.status).toBe(401)
      expect(await notLive.text()).toBe('Unauthorized')
      const socketA = await client(cluster, A, alice.cookie)
      try {
        // Reached A's own transport: the session is no Concertmaster, so no desktop (404).
        const own = await bootstrap(M, A, ONLY_A, alice.cookie)
        expect(own.status).toBe(404)
        expect(await own.text()).toBe('Not Found')
        // B is not live on M: nothing of A's live composition answers for it.
        expect(await liveOnM()).toContain(A)
        expect(await liveOnM()).not.toContain(B)
        expect((await bootstrap(M, B, ONLY_A, bob.cookie)).status).toBe(401)
        const socketB = await client(cluster, B, bob.cookie)
        try {
          // A's session id through B's selector: B's transport has no such session.
          const crossedView = await bootstrap(M, B, ONLY_A, bob.cookie)
          expect(crossedView.status).toBe(404)
          // Nor does B's transport hold a view grant of A.
          expect(
            (await send(cluster, M, B, `/desktop-stream/view/${'x'.repeat(43)}/session/${ONLY_A}/`))
              .status,
          ).toBe(401)
        } finally {
          socketB.close()
        }
      } finally {
        socketA.close()
      }

      // (1, 2) Assets through P: A's session reaches the machine query (its machine is offline),
      // the same through B is no session at all. No registry was built for any of it.
      const asset = (workspace: string, sessionId: string, cookie: string) =>
        send(cluster, P, workspace, `/files/asset?sessionId=${sessionId}&path=pic.png`, { cookie })
      const ownAsset = await asset(A, ONLY_A, alice.cookie)
      expect(ownAsset.status).toBe(404)
      expect(await ownAsset.text()).toBe(`machine 'm_${A}' is offline`)
      const crossedAsset = await asset(B, ONLY_A, bob.cookie)
      expect(crossedAsset.status).toBe(404)
      expect(await crossedAsset.text()).toBe('no session')
      const versionAfter = (await (await fetch(`${cluster.route(P).httpUrl}/version`)).json()) as {
        process: { registriesConstructed: number }
      }
      expect(versionAfter.process.registriesConstructed).toBe(0)
    } finally {
      await cluster.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)
}
