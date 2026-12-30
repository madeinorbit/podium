/**
 * THE WORKSPACE EDGE (POD-7309; workspace-edge.ts).
 *
 * Two workspaces in one database, served by one edge: the test builds the two
 * workspaces' stores and member resolvers by hand over ONE identity core with
 * ONE signing secret, as a hosted process holds it (POD-6954 design 4.2;
 * production still serves the one workspace it loaded). Behind the edge stand
 * the real admission steps of each entry point's class: the client guard on
 * `member` routes, the signed-in gate on the people routes.
 */

import { createHash } from 'node:crypto'
import { workspaceCapacityLink } from '@podium/client-core/workspace-capacity'
import { createIdentityCore, type WorkspaceIdentity } from '@podium/identity'
import { asSessionId, asUserId, newMemberId, type WorkspaceId } from '@podium/model'
import {
  decodePairingEnvelope,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import { hashPassword, isPasswordHash, verifyPasswordHash } from '@podium/runtime/auth-store'
import { createTRPCUntypedClient, httpBatchLink } from '@trpc/client'
import { initTRPC } from '@trpc/server'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ADMISSION_REFUSALS_BEFORE_BLOCK,
  AdmissionRefusals,
  admissionGuard,
  resolveRouterAddresses,
} from './admission-refusals'
import { clientAuthGuard, registerAuthRoute } from './auth-route'
import {
  edgeWorkspaceBinding,
  isArtifactViewPath,
  registerArtifactRoute,
} from './file-artifact-route'
import { admitClientUpgrade } from './gateway/client-upgrade'
import {
  connectionFactsOf,
  createMemberOfRequest,
  type MemberOfRequest,
} from './identity/member-of-request'
import { identitySeamDeps } from './identity/server-identity'
import { registerMcpRoute } from './mcp-route'
import { registerMemberRoutes } from './member-routes'
import { registerMobilePairingRoutes } from './mobile-pairing-route'
import { isDesktopViewPath } from './modules/desktop/stream-transport'
import type { PodiumPlugin } from './plugins'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { memberFacts } from './store/fixtures/test-support'
import { countStatements } from './test-support/statement-count'
import { cookieOf, httpsFacts } from './test-support/test-identity'
import { testWorkspaceId } from './test-support/workspace-binding'
import { openWorkspaceStores } from './test-support/workspace-stores'
import { unresolvedCredentialResponse } from './unresolved-credential'
import {
  boundMemberOfRequest,
  boundWorkspaceOf,
  createWorkspaceEdge,
  type EdgeHost,
  type EntryPoint,
  entryPointOf,
  fallbackEntry,
  maybeBoundWorkspaceOf,
  readWorkspaceSelectors,
  type ServedWorkspace,
  WORKSPACE_ENTRY_POINTS,
  type WorkspaceEdge,
} from './workspace-edge'
import { HostRefusal, WorkspaceHost } from './workspace-host'
import { DEFAULT_WORKSPACE_HTTP_REQUESTS } from './workspace-limits'
import { accountMemberTest } from './workspace-suspension'

const ORIGIN = 'https://podium.test'

/** Fixed compositions behind the same host interface production uses. */
function fixedHost(workspaces: readonly ServedWorkspace[]): EdgeHost<ServedWorkspace> {
  return {
    async acquire(id) {
      const workspace = workspaces.find((candidate) => candidate.id === id)
      if (!workspace) throw new HostRefusal('workspace_not_served', id)
      return { workspace, release() {} }
    },
  }
}

/** A concrete path an entry point answers. */
function samplePath(entry: EntryPoint): string {
  if (entry.path === '/desktop-stream/view/')
    return `/desktop-stream/view/${'v'.repeat(43)}/session/s1/${entry.transport === 'socket' ? 'api/websockets' : ''}`
  if (entry.path.endsWith('/')) return `${entry.path}sample`
  return entry.path
}

/** The rows a request can reach (not a hook or the unix control socket). */
const ROUTED = WORKSPACE_ENTRY_POINTS.filter(
  (entry) => entry.transport === 'http' || entry.transport === 'socket',
)
/** Bound by a selector. A `token` row reads none: its route names the workspace. */
const BOUND_ENTRIES = ROUTED.filter(
  (entry) => entry.binding !== 'unbound' && entry.binding !== 'token',
)
const HTTP_BOUND = BOUND_ENTRIES.filter((entry) => entry.transport === 'http')
const SOCKETS = BOUND_ENTRIES.filter((entry) => entry.transport === 'socket')

describe('the entry-point table', () => {
  it('says how every entry point is bound, or why it is not', () => {
    for (const entry of WORKSPACE_ENTRY_POINTS) expect(entry.why.length).toBeGreaterThan(10)
    const unbound = WORKSPACE_ENTRY_POINTS.filter((e) => e.binding === 'unbound').map((e) => e.path)
    expect(unbound).toEqual(
      expect.arrayContaining(['/health', '/version', '/.well-known/', '/readiness']),
    )
  })

  it('finds every row by its own path, the narrower row first', () => {
    for (const entry of ROUTED) {
      expect(entryPointOf('POST', samplePath(entry), entry.transport === 'socket')).toBe(entry)
    }
    expect(entryPointOf('POST', '/auth/members/complete', false).binding).toBe('credential')
    expect(entryPointOf('POST', '/auth/members/list', false).binding).toBe('signed-in')
    expect(entryPointOf('GET', '/.well-known/podium/locate', false).binding).toBe('unbound')
    // A socket path reached without an upgrade is an ordinary request.
    expect(entryPointOf('GET', '/client', false)).toEqual(fallbackEntry('GET'))
  })

  it('leaves page loads unbound and binds any other route nobody listed', () => {
    expect(entryPointOf('GET', '/w/acme/issues', false).binding).toBe('unbound')
    expect(entryPointOf('POST', '/some/new/route', false).binding).toBe('member')
  })
})

describe('reading the selector', () => {
  const read = (path: string, headers: Record<string, string> = {}) =>
    readWorkspaceSelectors(new Request(`${ORIGIN}${path}`, { headers }))

  it("reads the workspace edge's selector order: id header, header, query, artifact path", () => {
    expect(
      read('/files/artifact/workspace/d/iss/art/x?workspace=c', {
        'Podium-Workspace-Id': 'a',
        'Podium-Workspace': 'b',
      }),
    ).toEqual({
      kind: 'selectors',
      selectors: [
        { source: 'id-header', value: 'a' },
        { source: 'header', value: 'b' },
        { source: 'query', value: 'c' },
        { source: 'artifact-path', value: 'd' },
      ],
    })
    expect(read('/trpc/x')).toEqual({ kind: 'selectors', selectors: [] })
  })

  it('refuses an empty, repeated or undecodable selector', () => {
    expect(read('/trpc/x', { 'Podium-Workspace': ' ' }).kind).toBe('invalid')
    expect(read('/trpc/x?workspace=a&workspace=b').kind).toBe('invalid')
    expect(read('/files/artifact/workspace/%E0%A4%A/iss/art/x').kind).toBe('invalid')
  })

  it('binds embedded desktop assets and sockets through their workspace path', () => {
    const url = `${ORIGIN}/desktop-stream/workspace/ws_a/session/session-a/selkies-core.js`
    expect(readWorkspaceSelectors(new Request(url))).toEqual({
      kind: 'selectors',
      selectors: [{ source: 'desktop-path', value: 'ws_a' }],
    })
    expect(
      entryPointOf(
        'GET',
        '/desktop-stream/workspace/ws_a/session/session-a/api/websockets',
        true,
        'hosted',
      ).binding,
    ).toBe('member')
    expect(entryPointOf('GET', '/desktop-stream/attach', true, 'hosted').binding).toBe('credential')
    expect(
      entryPointOf(
        'GET',
        `/desktop-stream/workspace/ws_a/view/${'v'.repeat(43)}/session/s1/`,
        false,
        'hosted',
      ).binding,
    ).toBe('credential')
    expect(entryPointOf('GET', '/desktop', false, 'hosted').binding).toBe('unbound')
    expect(
      readWorkspaceSelectors(new Request(`${ORIGIN}/desktop-stream/workspace/%/session-a/`)),
    ).toEqual({ kind: 'invalid', source: 'desktop-path' })
  })
})

const PASSWORDS = { alice: 'alice password 1', bea: 'bea password 22' }

describe('hosted edge, two workspaces in one database', () => {
  let A: SessionStore
  let B: SessionStore
  let identityA: WorkspaceIdentity
  let identityB: WorkspaceIdentity
  let servedA: ServedWorkspace
  let servedB: ServedWorkspace
  let edge: WorkspaceEdge
  let memberOfRequest: MemberOfRequest
  let aliceCookie: string
  let beaCookie: string

  async function admin(
    identity: WorkspaceIdentity,
    store: SessionStore,
    name: string,
    password: string,
  ): Promise<string> {
    const email = `${name.toLowerCase()}@example.test`
    const view = await identity.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name, email, password },
    })
    await identity.catchUp()
    // A shared-account edition signs in only an address that was verified.
    const accountId = (await store.users.get(asUserId(view.memberId)))?.accountId
    if (!accountId) throw new Error(`${name} has no account`)
    await memberFacts(store).verifyAccountEmail(accountId)
    const issued = await identity.core.signIn.password(
      { email, password, device: { kind: 'browser' }, delivery: 'cookie' },
      httpsFacts(),
    )
    if ('refused' in issued) throw new Error(`${name} could not sign in: ${issued.refused}`)
    return cookieOf(issued)
  }

  beforeEach(async () => {
    ;[A, B] = await openWorkspaceStores(['ws_a', 'ws_b'], { path: ':memory:' })
    // ONE core and ONE secret for the process, as on hosted.
    const core = await createIdentityCore({
      database: A.identityDatabase(),
      secret: 'workspace-edge-test-secret-0123456789abcdef',
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'shared',
      hosts: { kind: 'self-hosted' },
      sameMachine: null,
      passwordHashing: {
        hash: hashPassword,
        verify: ({ password, hash }) => verifyPasswordHash(password, hash),
        isHash: isPasswordHash,
      },
      rateLimit: { storage: 'memory' },
      newMemberId,
    })
    // As on hosted, the memberships are the core's and each workspace's member
    // rows are applied after the commit, by its own catch-up.
    const bind = (store: SessionStore) => {
      const deps = identitySeamDeps(store)
      return core.workspace(store.workspaceId, {
        rows: deps.memberRows,
        sameDatabase: false,
        cursor: deps.appliedCursor,
      })
    }
    identityA = bind(A)
    identityB = bind(B)
    aliceCookie = await admin(identityA, A, 'Alice', PASSWORDS.alice)
    beaCookie = await admin(identityB, B, 'Bea', PASSWORDS.bea)
    const resolver = (identity: WorkspaceIdentity, store: SessionStore) =>
      createMemberOfRequest({
        workspaceId: store.workspaceId,
        identity,
        users: store.users,
        trustedProxyHops: 0,
      })
    servedA = { id: A.workspaceId, slug: 'acme', memberOfRequest: resolver(identityA, A) }
    servedB = { id: B.workspaceId, slug: 'beta', memberOfRequest: resolver(identityB, B) }
    edge = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, servedB]),
      httpRequests: DEFAULT_WORKSPACE_HTTP_REQUESTS,
    })
    memberOfRequest = boundMemberOfRequest({
      mode: 'hosted',
      factsOf: connectionFactsOf({ trustedProxyHops: 0 }),
    })
  })

  afterEach(async () => {
    await A.close()
  })

  /** Real host lifetimes over the same two identity-backed compositions. */
  function dataHost() {
    return new WorkspaceHost({
      exists: async (id) => id === servedA.id || id === servedB.id,
      compose: async (id) => ({
        ...(id === servedA.id ? servedA : servedB),
        close: async () => {},
      }),
    })
  }

  /** The edge, each class's admission step, and a handler that says where it landed. */
  function app(): Hono {
    const hono = new Hono()
    hono.use('*', edge.middleware)
    const guard = clientAuthGuard({ memberOfRequest, renew: async () => new Headers() })
    for (const prefix of ['/trpc/*', '/sync/*']) hono.use(prefix, guard)
    // As in server.ts: an artifact page's files are opened by the token in their path.
    hono.use('/files/*', (c, next) => (isArtifactViewPath(c.req.raw) ? next() : guard(c, next)))
    hono.use('/desktop-stream/*', (c, next) =>
      isDesktopViewPath(c.req.path) ? next() : guard(c, next),
    )
    hono.use('/auth/*', edge.signedInGate)
    // A route nobody listed is bound and members only, by the same guard.
    hono.use('/some/*', guard)
    hono.all('*', (c) => c.json({ bound: maybeBoundWorkspaceOf(c.req.raw) ?? null }))
    return hono
  }

  const call = (path: string, headers: Record<string, string>) =>
    app().request(`${ORIGIN}${path}`, { method: 'POST', headers })

  /** A socket upgrade as the server judges it: the edge, then the member for /client. */
  async function upgrade(path: string, headers: Record<string, string>) {
    const request = new Request(`${ORIGIN}${path}`, { headers })
    const answer = await edge.bind(request, true)
    if (answer.kind !== 'bound') return answer
    if (answer.entry.binding !== 'member') return answer
    const member = await memberOfRequest(request)
    return member.kind === 'member' ? answer : { kind: 'refused' as const, member }
  }

  it('enforces the workspace HTTP admission limit while another workspace is served', async () => {
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    let allStarted!: () => void
    const started = new Promise<void>((resolve) => {
      allStarted = resolve
    })
    const reached: string[] = []
    const hono = new Hono()
    hono.use('*', edge.middleware)
    hono.post('/trpc/probe', async (c) => {
      const workspace = boundWorkspaceOf(c.req.raw)
      reached.push(workspace)
      if (c.req.query('hold') === '1') {
        if (reached.length === 8) allStarted()
        await waiting
      }
      return c.json({ workspace })
    })
    hono.post('/sync/probe', (c) => c.json({ reached: true }))
    const send = (workspace: 'ws_a' | 'ws_b', hold = false) =>
      hono.request(`${ORIGIN}/trpc/probe${hold ? '?hold=1' : ''}`, {
        method: 'POST',
        headers: {
          'Podium-Workspace-Id': workspace,
          cookie: workspace === 'ws_a' ? aliceCookie : beaCookie,
        },
      })
    const pending = Array.from({ length: 8 }, async () => (await send('ws_a', true)).json())
    try {
      await started
      const overflow = await send('ws_a')
      expect({ status: overflow.status, reached: reached.length }).toEqual({
        status: 429,
        reached: 8,
      })
      expect(overflow.headers.get('retry-after')).toBe('1')
      expect(await overflow.json()).toMatchObject({
        error: { code: -32029, data: { code: 'TOO_MANY_REQUESTS', retryAfterMs: 1_000 } },
      })
      const plain = await hono.request(`${ORIGIN}/sync/probe`, {
        method: 'POST',
        headers: { 'Podium-Workspace-Id': 'ws_a', cookie: aliceCookie },
      })
      expect(plain.status).toBe(429)
      expect(await plain.json()).toMatchObject({ error: 'workspace_http_limit' })
      const client = createTRPCUntypedClient({
        links: [
          httpBatchLink({
            url: `${ORIGIN}/trpc`,
            fetch: async (input, init) =>
              hono.request(String(input), {
                ...init,
                headers: {
                  ...Object.fromEntries(new Headers(init?.headers)),
                  'Podium-Workspace-Id': 'ws_a',
                  cookie: aliceCookie,
                },
              }),
          }),
        ],
      })
      await expect(client.query('probe')).rejects.toMatchObject({
        message: 'Too many workspace HTTP requests; retry shortly.',
        data: {
          code: 'TOO_MANY_REQUESTS',
          refusalCode: 'workspace_http_limit',
          retryAfterMs: 1_000,
        },
      })
      const batch = await Promise.allSettled([client.query('probe'), client.query('other')])
      expect(batch).toMatchObject([
        { status: 'rejected', reason: { data: { path: 'probe', code: 'TOO_MANY_REQUESTS' } } },
        { status: 'rejected', reason: { data: { path: 'other', code: 'TOO_MANY_REQUESTS' } } },
      ])
      const other = await send('ws_b')
      expect(other.status).toBe(200)
      expect(await other.json()).toEqual({ workspace: 'ws_b' })
    } finally {
      release()
      await Promise.all(pending)
    }
    const recovered = await send('ws_a')
    expect(recovered.status).toBe(200)
    await recovered.arrayBuffer()
  })

  it.each([
    'query',
    'mutation',
  ] as const)('retries a burst of 50 real tRPC %s calls without losing or duplicating work', async (kind) => {
    let active = 0
    let peak = 0
    let refused = 0
    const reached: number[] = []
    const inputs: unknown[] = []
    const t = initTRPC.create()
    const schema = z.object({ id: z.number(), mutationId: z.string() })
    const handle = async ({ input }: { input: z.infer<typeof schema> }) => {
      peak = Math.max(peak, ++active)
      try {
        await new Promise((resolve) => setTimeout(resolve, 20))
        reached.push(input.id)
        return input.id
      } finally {
        active--
      }
    }
    const router = t.router({
      read: t.procedure.input(schema).query(handle),
      write: t.procedure.input(schema).mutation(handle),
    })
    const hono = new Hono()
    hono.use('*', edge.middleware)
    hono.all('/trpc/*', (c) =>
      fetchRequestHandler({
        endpoint: '/trpc',
        req: c.req.raw,
        router,
        createContext: () => ({}),
      }),
    )
    const client = createTRPCUntypedClient<typeof router>({
      links: [
        workspaceCapacityLink(),
        httpBatchLink({
          url: `${ORIGIN}/trpc`,
          maxItems: 1,
          headers: { 'Podium-Workspace-Id': 'ws_a', cookie: aliceCookie },
          fetch: async (url, init) => {
            if (kind === 'mutation') inputs.push(JSON.parse(String(init?.body)))
            const response = await hono.request(String(url), init)
            if (response.status === 429) {
              refused++
              expect(response.headers.get('retry-after')).toBe('1')
            }
            return response
          },
        }),
      ],
    })
    const ids = Array.from({ length: 50 }, (_, id) => id)
    const results = await Promise.all(
      ids.map((id) =>
        kind === 'query'
          ? client.query('read', { id, mutationId: `mut_${id}` })
          : client.mutation('write', { id, mutationId: `mut_${id}` }),
      ),
    )
    expect(results).toEqual(ids)
    expect(reached.sort((a, b) => a - b)).toEqual(ids)
    expect(refused).toBeGreaterThan(0)
    expect(peak).toBe(DEFAULT_WORKSPACE_HTTP_REQUESTS)
    expect(DEFAULT_WORKSPACE_HTTP_REQUESTS).toBe(8)
    for (const body of inputs)
      for (const sent of Object.values(body as Record<string, { id: number; mutationId: string }>))
        expect(sent.mutationId).toBe(`mut_${sent.id}`)
  }, 30_000)

  it.each([
    'finish',
    'cancel',
    'error',
  ] as const)('holds an HTTP slot until the streamed body ends by %s', async (ending) => {
    edge = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, servedB]),
      httpRequests: 1,
    })
    let source!: ReadableStreamDefaultController<Uint8Array>
    const hono = new Hono()
    hono.use('*', edge.middleware)
    hono.post(
      '/trpc/stream',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller
            },
          }),
        ),
    )
    hono.post('/trpc/ok', (c) => c.text('ok'))
    hono.post('/trpc/throw', () => {
      throw new Error('handler failed')
    })
    hono.onError((_error, c) => c.text('failed', 500))
    const send = (path: string, cookie = aliceCookie, workspace = 'ws_a') =>
      hono.request(`${ORIGIN}/trpc/${path}?workspace=${workspace}`, {
        method: 'POST',
        headers: { cookie },
      })
    const streamed = await send('stream')
    expect(streamed.status).toBe(200)
    // Neither alternate workspace selectors nor another route create a new budget.
    const refused = await call('/sync/bootstrap', {
      cookie: aliceCookie,
      'Podium-Workspace-Id': 'ws_a',
    })
    expect(refused.status).toBe(429)
    await refused.arrayBuffer()
    const other = await send('ok', beaCookie, 'ws_b')
    expect(other.status).toBe(200)
    await other.arrayBuffer()
    const preflight = await hono.request(`${ORIGIN}/trpc/ok`, { method: 'OPTIONS' })
    expect(preflight.status).toBe(404)
    const health = await app().request(`${ORIGIN}/health`)
    expect(await health.json()).toEqual({ bound: null })
    const socket = await upgrade('/client?workspace=ws_a', { cookie: aliceCookie })
    expect(socket.kind).toBe('bound')
    if (ending === 'finish') {
      source.close()
      await streamed.text()
    } else if (ending === 'cancel') {
      await streamed.body?.cancel()
    } else {
      source.error(new Error('stream failed'))
      await expect(streamed.text()).rejects.toThrow('stream failed')
    }
    // Handler failures release their slot too. Repeating also catches a double release.
    for (let i = 0; i < 2; i++) {
      const failed = await send('throw')
      expect(failed.status).toBe(500)
      await failed.arrayBuffer()
      const accepted = await send('ok')
      expect(accepted.status).toBe(200)
      const overflow = await send('ok')
      expect(overflow.status).toBe(429)
      await overflow.arrayBuffer()
      await accepted.arrayBuffer()
    }
  })

  it('refuses every bound entry point a request without a selector', async () => {
    for (const entry of [...HTTP_BOUND, fallbackEntry('POST')]) {
      const path = entry.path === '*' ? '/some/route' : samplePath(entry)
      const response = await call(path, { cookie: aliceCookie })
      expect(response.status, path).toBe(400)
      expect(await response.json(), path).toMatchObject({ error: 'workspace_required' })
    }
    for (const entry of SOCKETS) {
      const answer = await upgrade(entry.path, { cookie: aliceCookie })
      expect(answer, entry.path).toMatchObject({
        kind: 'refused',
        refusal: { status: 400, body: { error: 'workspace_required' } },
      })
    }
  })

  it('refuses a workspace this process has not loaded, on every bound entry point', async () => {
    for (const entry of HTTP_BOUND) {
      const response = await call(samplePath(entry), {
        cookie: aliceCookie,
        'Podium-Workspace-Id': 'ws_not_loaded',
      })
      expect(response.status, entry.path).toBe(404)
      expect(await response.json(), entry.path).toEqual({ error: 'workspace_not_found' })
    }
    for (const entry of SOCKETS) {
      expect(
        await upgrade(`${entry.path}?workspace=ws_not_loaded`, { cookie: aliceCookie }),
      ).toMatchObject({ kind: 'refused', refusal: { status: 404 } })
    }
  })

  it('answers every protected HTTP route and socket upgrade identically for an outsider and an unknown id', async () => {
    const expected = { status: 404, body: '{"error":"workspace_not_found"}' }
    for (const id of ['ws_b', 'ws_unknown']) {
      const headers = { cookie: aliceCookie, 'Podium-Workspace-Id': id }
      for (const entry of [...HTTP_BOUND, fallbackEntry('POST')]) {
        if (entry.binding === 'credential') continue
        const path = entry.path === '*' ? '/some/route' : samplePath(entry)
        const response = await call(path, headers)
        expect({ status: response.status, body: await response.text() }, path).toEqual(expected)
      }
      for (const path of ['/client', '/feed']) {
        const url = new URL(`${ORIGIN}${path}?cap=sync.http.v1`)
        const request = new Request(url, { headers: { ...headers, upgrade: 'websocket' } })
        const answer = await admitClientUpgrade(request, url, {
          bindWorkspace: async (req) => {
            const bound = await edge.bind(req, true)
            if (bound.kind !== 'refused') throw new Error('an outsider reached socket admission')
            return { refused: bound.refusal }
          },
          serves: () => true,
        })
        if (!('refused' in answer)) throw new Error('unexpected upgrade')
        expect({ status: answer.refused.status, body: await answer.refused.text() }, path).toEqual(
          expected,
        )
        edge.release(request, { linger: false })
      }
    }
  })

  it('uses shared identity before a load and reserves host errors for a member', async () => {
    const loads: string[] = []
    for (const code of [
      'workspace_loading',
      'workspace_moving',
      'workspace_unavailable',
      'server_at_capacity',
    ] as const) {
      edge = createWorkspaceEdge({
        mode: 'hosted',
        sharedIdentity: { core: identityA.core, factsOf: memberOfRequest.factsOf },
        host: {
          async acquire(id) {
            loads.push(id)
            throw new HostRefusal(code, id)
          },
        },
      })
      for (const id of ['ws_b', 'ws_unknown']) {
        const selector = { 'Podium-Workspace-Id': id }
        expect((await call('/trpc/x', selector)).status).toBe(401)
        for (const path of ['/trpc/x', '/auth/status', '/auth/members/list']) {
          const denied = await call(path, { ...selector, cookie: aliceCookie })
          expect(denied.status).toBe(404)
          expect(await denied.text()).toBe('{"error":"workspace_not_found"}')
        }
        expect(await upgrade('/client', { ...selector, cookie: aliceCookie })).toMatchObject({
          kind: 'refused',
          refusal: { status: 404, body: { error: 'workspace_not_found' } },
        })
      }
      expect(loads).toEqual([])
      const own = await call('/trpc/x', { 'Podium-Workspace-Id': 'ws_a', cookie: aliceCookie })
      expect(own.status).toBe(503)
      expect(await own.json()).toMatchObject({ error: code })
      expect(loads.splice(0)).toEqual(['ws_a'])
    }
  })

  describe('a suspended or deleted workspace (POD-8491)', () => {
    /** The host's refusal per workspace; any other id is unknown. Every acquire is counted. */
    let refused: Map<string, HostRefusal>
    let acquires: string[]
    let memberReads: string[]

    beforeEach(() => {
      refused = new Map()
      acquires = []
      memberReads = []
      edge = createWorkspaceEdge({
        mode: 'hosted',
        sharedIdentity: { core: identityA.core, factsOf: memberOfRequest.factsOf },
        accountMember: accountMemberTest({
          credentials: identityA.core.credentials,
          factsOf: memberOfRequest.factsOf,
          activeMemberOfAccount: async (id, accountId) => {
            memberReads.push(id)
            return await A.database.activeMemberOfAccount(id, accountId)
          },
        }),
        host: {
          async acquire(id) {
            acquires.push(id)
            throw refused.get(id) ?? new HostRefusal('workspace_not_served', id)
          },
        },
      })
    })

    const suspend = (kind: string, message = `${kind}: settle the invoice`) =>
      refused.set(
        'ws_a',
        new HostRefusal('workspace_suspended', testWorkspaceId('ws_a'), {
          suspension: { kind, message },
        }),
      )

    /** Every bound HTTP route's and socket upgrade's answer for `id`, as text. */
    async function answersFor(id: string, headers: Record<string, string>) {
      const answers: Record<string, { status: number; body: string }> = {}
      for (const entry of [...HTTP_BOUND, fallbackEntry('POST')]) {
        const path = entry.path === '*' ? '/some/route' : samplePath(entry)
        const response = await call(path, { ...headers, 'Podium-Workspace-Id': id })
        answers[`http ${entry.path}`] = { status: response.status, body: await response.text() }
      }
      for (const entry of SOCKETS) {
        // A machine link proves its key before it is told anything (its own test, below).
        if (MACHINE_LINKS.includes(entry.path)) continue
        const answer = await upgrade(`${samplePath(entry)}?workspace=${id}`, headers)
        answers[`socket ${entry.path}`] =
          answer.kind === 'refused' && 'refusal' in answer
            ? { status: answer.refusal.status, body: JSON.stringify(answer.refusal.body) }
            : { status: 0, body: answer.kind }
      }
      return answers
    }

    const MACHINE_LINKS: readonly string[] = ['/daemon', '/machine']

    it('admits a machine link with nothing loaded, to be closed once its key is proven', async () => {
      for (const [state, close] of [
        ['suspended', WORKSPACE_SUSPENDED_CLOSE],
        ['deleted', WORKSPACE_DELETED_CLOSE],
      ] as const) {
        if (state === 'suspended') suspend('abuse')
        else refused.set('ws_a', new HostRefusal('workspace_deleted', testWorkspaceId('ws_a')))
        for (const path of MACHINE_LINKS) {
          acquires.splice(0)
          const request = new Request(`${ORIGIN}${path}?workspace=ws_a`)
          const answer = await edge.bind(request, true)
          expect(answer, `${state} ${path}`).toMatchObject({
            kind: 'suspended',
            workspaceId: 'ws_a',
            close: { code: close.code, reason: close.reason },
          })
          // The host was asked, refused, and holds nothing; no member row was read.
          expect(acquires).toEqual(['ws_a'])
          expect(memberReads).toEqual([])
          edge.release(request, { linger: false })
        }
      }
    })

    it('tells a member why, with the kind of the suspension as its reason', async () => {
      for (const kind of ['billing', 'abuse', 'deletion']) {
        suspend(kind)
        const response = await call('/trpc/x', {
          cookie: aliceCookie,
          'Podium-Workspace-Id': 'ws_a',
        })
        expect(response.status, kind).toBe(403)
        expect(await response.json(), kind).toEqual({
          error: 'workspace_suspended',
          reason: kind,
          message: `${kind}: settle the invoice`,
        })
        expect(
          await upgrade('/client', { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_a' }),
        ).toMatchObject({
          kind: 'refused',
          refusal: { status: 403, body: { error: 'workspace_suspended', reason: kind } },
        })
      }
      refused.set('ws_a', new HostRefusal('workspace_deleted', testWorkspaceId('ws_a')))
      const deleted = await call('/sync/bootstrap', {
        cookie: aliceCookie,
        'Podium-Workspace-Id': 'ws_a',
      })
      expect(deleted.status).toBe(410)
      expect(await deleted.json()).toMatchObject({ error: 'workspace_deleted' })
    })

    it('answers a non-member and a signed-out caller byte for byte as for an unknown id', async () => {
      for (const state of ['suspended', 'deleted'] as const) {
        if (state === 'suspended') suspend('abuse')
        else refused.set('ws_a', new HostRefusal('workspace_deleted', testWorkspaceId('ws_a')))
        for (const [caller, headers] of [
          ['a non-member (Bea)', { cookie: beaCookie }],
          ['a signed-out caller', {}],
        ] as const) {
          const named = await answersFor('ws_a', headers)
          const unknown = await answersFor('ws_unknown', headers)
          for (const key of Object.keys(unknown)) {
            const nameless = (answer: { status: number; body: string } | undefined) => ({
              status: answer?.status,
              body: answer?.body.split('ws_a').join('<id>').split('ws_unknown').join('<id>'),
            })
            expect(nameless(named[key]), `${state}, ${caller}, ${key}`).toEqual(
              nameless(unknown[key]),
            )
          }
          // Nothing leaks a suspension or a deletion to them, on any entry point.
          expect(JSON.stringify(named)).not.toMatch(/suspended|deleted|abuse/)
        }
      }
    })

    it('the membership test loads no composition: one member row read, nothing written', async () => {
      suspend('billing')
      // The sign-in's own last-seen stamp (written at most every five minutes by any request it
      // makes, `touchLastSeen`) is taken first, so that what is counted is the answer alone.
      for (const cookie of [aliceCookie, beaCookie])
        await call('/trpc/x', { cookie, 'Podium-Workspace-Id': 'ws_a' })
      acquires.splice(0)
      memberReads.splice(0)
      // A member (Alice) and a non-member (Bea): the host is asked and refuses, so neither answer
      // builds a data or live composition; each reads its member row and writes nothing.
      const tally = await countStatements(A, async () => {
        const member = await call('/trpc/x', { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_a' })
        expect(member.status).toBe(403)
        const outsider = await call('/trpc/x', { cookie: beaCookie, 'Podium-Workspace-Id': 'ws_a' })
        expect(outsider.status).toBe(404)
      })
      // Bea is refused at the member gate, before the host is asked; Alice's ask is refused.
      expect(acquires).toEqual(['ws_a'])
      expect(memberReads).toEqual(['ws_a'])
      for (const query of tally.byQuery.keys()) expect(query).toMatch(/^\s*select\b/i)
      const alice = await A.users.byEmail('alice@example.test')
      if (!alice?.accountId) throw new Error('alice has no account')
      expect(await A.database.activeMemberOfAccount(testWorkspaceId('ws_a'), alice.accountId)).toBe(
        true,
      )
      // Alice is no member of B, and an account nobody has is nobody's.
      expect(await A.database.activeMemberOfAccount(testWorkspaceId('ws_b'), alice.accountId)).toBe(
        false,
      )
      expect(await A.database.activeMemberOfAccount(testWorkspaceId('ws_a'), 'acct_nobody')).toBe(
        false,
      )
    })
  })

  it('enforces a hosted plugin’s declared rows without help from the plugin', async () => {
    const plugin: PodiumPlugin = {
      name: 'probe',
      entryPoints: [
        { transport: 'socket', path: '/probe/dial', binding: 'signed-in', why: 'sign-in dial' },
        { transport: 'http', path: '/probe/data', binding: 'member', why: 'member data' },
        { transport: 'http', path: '/probe/status', binding: 'signed-in', why: 'sign-in status' },
      ],
      register({ hono }) {
        hono.get('/probe/*', (c) => c.text('reached'))
      },
    }
    const hono = new Hono()
    const hosted = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, servedB]),
      pluginEntryPoints: plugin.entryPoints ?? [],
    })
    hono.use('*', hosted.middleware)
    await plugin.register({ hono } as Parameters<PodiumPlugin['register']>[0])
    const get = (path: string, cookie = '') =>
      hono.request(ORIGIN + path, { headers: { cookie, 'Podium-Workspace-Id': 'ws_b' } })
    for (const path of ['/probe/data', '/probe/status']) {
      const denied = await get(path, aliceCookie)
      expect(denied.status).toBe(404)
      expect(await denied.text()).toBe('{"error":"workspace_not_found"}')
      expect(await (await get(path, beaCookie)).text()).toBe('reached')
    }
    const dial = new Request(ORIGIN + '/probe/dial', {
      headers: { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_b', upgrade: 'websocket' },
    })
    expect(await hosted.bind(dial, true)).toMatchObject({
      kind: 'refused',
      entry: { binding: 'signed-in', transport: 'socket' },
      refusal: { status: 404, body: { error: 'workspace_not_found' } },
    })
    hosted.release(dial, { linger: false })
    expect((await get('/probe/data')).status).toBe(401)
    expect(await (await get('/probe/status')).text()).toBe('reached')
  })

  it('refuses a caller over its failed admissions 429 before it holds the workspace (POD-8093)', async () => {
    const refusals = new AdmissionRefusals({ now: () => 0 })
    const fixed = fixedHost([servedA, servedB])
    const holds: { id: string; linger: boolean | undefined }[] = []
    edge = createWorkspaceEdge({
      mode: 'hosted',
      host: {
        async acquire(id) {
          const held = await fixed.acquire(id, 'request')
          return {
            workspace: held.workspace,
            release: (options) => holds.push({ id, linger: options?.linger }),
          }
        },
      },
      // Every request comes through the front, as on hosted.
      admission: admissionGuard(refusals, () => '10.0.0.1', {
        routers: resolveRouterAddresses({}, ['10.0.0.1']),
      }),
    })
    const signedIn = HTTP_BOUND.find((entry) => entry.path === '/auth/members/')
    if (!signedIn) throw new Error('no signed-in entry point')
    const from = (address: string) => ({
      cookie: aliceCookie,
      'Podium-Workspace-Id': 'ws_b',
      'x-forwarded-for': address,
    })
    // Ten refusals of a member of A in B, from one address: each loaded B and dropped it at once.
    for (let i = 0; i < ADMISSION_REFUSALS_BEFORE_BLOCK; i++) {
      const response = await call(samplePath(signedIn), from('203.0.113.7'))
      expect(response.status).toBe(404)
      // The hold ends with the body.
      await response.arrayBuffer()
    }
    expect(holds).toHaveLength(ADMISSION_REFUSALS_BEFORE_BLOCK)
    expect(holds.every((hold) => hold.id === 'ws_b' && hold.linger === false)).toBe(true)
    // The next request from that address, to either workspace, holds nothing.
    for (const workspace of ['ws_b', 'ws_a']) {
      const response = await call(samplePath(signedIn), {
        ...from('203.0.113.7'),
        'Podium-Workspace-Id': workspace,
      })
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('60')
      expect(await response.json()).toMatchObject({ error: 'admission_refused' })
    }
    expect(
      await upgrade('/client?workspace=ws_a', {
        cookie: aliceCookie,
        'x-forwarded-for': '203.0.113.7',
      }),
    ).toMatchObject({ kind: 'refused', refusal: { status: 429 } })
    expect(holds).toHaveLength(ADMISSION_REFUSALS_BEFORE_BLOCK)
    // Another address is not refused for it: Alice reaches A, and B still answers 404.
    const own = await call(samplePath(signedIn), {
      ...from('198.51.100.4'),
      'Podium-Workspace-Id': 'ws_a',
    })
    expect(own.status).toBe(200)
    await own.arrayBuffer()
    const other = await call(samplePath(signedIn), from('198.51.100.4'))
    expect(other.status).toBe(404)
    await other.arrayBuffer()
    expect(refusals.totals()).toEqual({ recorded: ADMISSION_REFUSALS_BEFORE_BLOCK + 1, blocked: 3 })
  })

  it('binds a credential entry point to the workspace it names, which then proves the credential there', async () => {
    for (const entry of HTTP_BOUND.filter((e) => e.binding === 'credential')) {
      const response = await call(samplePath(entry), {
        cookie: aliceCookie,
        'Podium-Workspace-Id': 'ws_b',
      })
      expect(await response.json(), entry.path).toEqual({ bound: 'ws_b' })
    }
    for (const entry of SOCKETS.filter((e) => e.binding === 'credential')) {
      expect(await upgrade(`${entry.path}?workspace=ws_b`, {})).toMatchObject({
        kind: 'bound',
        workspace: { id: 'ws_b' },
      })
    }
  })

  it('a hosted api process resolves a slug in the header or the query to the id it binds (POD-9106)', async () => {
    const asked: string[] = []
    const slugs = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, servedB]),
      resolveSlug: async (slug) => {
        asked.push(slug)
        if (slug === 'down') throw new Error('registry unreachable')
        return slug === 'beta' ? servedB.id : slug === 'acme' ? servedA.id : undefined
      },
    })
    const bind = (path: string, headers: Record<string, string> = {}) =>
      slugs.bind(new Request(`${ORIGIN}${path}`, { headers }), true)
    for (const [path, headers] of [
      ['/live/where', { 'Podium-Workspace': 'beta' }],
      ['/live/where?workspace=beta', {}],
      ['/live/where?workspace=beta', { 'Podium-Workspace': 'beta' }],
    ] as const)
      expect(await bind(path, headers)).toMatchObject({
        kind: 'bound',
        workspace: { id: servedB.id },
      })
    // A slug and an id that name two workspaces conflict, as two ids do.
    expect(
      await bind('/live/where', { 'Podium-Workspace': 'beta', 'Podium-Workspace-Id': servedA.id }),
    ).toMatchObject({ kind: 'refused' })
    // An unknown slug answers as an unknown id; a failed lookup is unavailable, not unknown.
    const unknown = await bind('/live/where?workspace=nobody')
    const unknownId = await edge.bind(
      new Request(`${ORIGIN}/live/where?workspace=ws_unknown`),
      true,
    )
    expect(unknown.kind === 'refused' && unknown.refusal.status).toBe(404)
    expect(unknownId.kind === 'refused' && unknownId.refusal.status).toBe(404)
    const down = await bind('/live/where?workspace=down')
    expect(down.kind === 'refused' && down.refusal.status).toBe(503)
    // An id-shaped query value is taken as an id, never looked up.
    asked.length = 0
    await bind(`/live/where?workspace=ws_${'0'.repeat(27)}`)
    expect(asked).toEqual([])
  })

  it('opens an artifact link that names its workspace by slug, as the web app builds it (POD-9421)', async () => {
    const bytes = (body: string) => ({
      readStream: async (_issue: unknown, _artifact: unknown, path: string) => ({
        body: new Response(body).body as ReadableStream<Uint8Array>,
        size: body.length,
        contentType: path.endsWith('.txt') ? 'text/plain' : 'text/html',
        etag: 'page',
      }),
    })
    const slugs = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, servedB]),
      // `old-acme` is a former slug of A, as the slug history resolves it.
      resolveSlug: async (slug) =>
        slug === 'beta' || slug === servedB.id
          ? servedB.id
          : slug === 'acme' || slug === 'old-acme' || slug === servedA.id
            ? servedA.id
            : undefined,
    })
    const hono = new Hono()
    hono.use('*', slugs.middleware)
    registerArtifactRoute(
      hono,
      (id) => bytes(id === servedA.id ? 'page of A' : 'page of B'),
      edgeWorkspaceBinding('hosted'),
      async () => Buffer.alloc(32, 7),
    )
    const open = (workspace: string, headers: Record<string, string> = {}, query = '') =>
      hono.request(
        `${ORIGIN}/files/artifact/workspace/${workspace}/iss_1/art_1/page.html${query}`,
        { headers: { cookie: aliceCookie, ...headers } },
      )
    for (const slug of ['acme', 'old-acme']) {
      const opened = await open(slug)
      expect(opened.status, slug).toBe(200)
      expect(await opened.text()).toBe('page of A')
    }
    // The view address (POD-9493) binds the workspace its path names, for a caller without a
    // sign-in; another workspace's token opens nothing there.
    const linkOf = async (slug: string) =>
      ((await (await open(slug, {}, '?view=link')).json()) as { path: string }).path
    const view = await linkOf('acme')
    expect(view.startsWith(`/files/view/workspace/${servedA.id}/`)).toBe(true)
    expect((await hono.request(`${ORIGIN}${view.replace(/page\.html$/, 'x.txt')}`)).status).toBe(
      200,
    )
    const elsewhere = view.replace(servedA.id, servedB.id).replace(/page\.html$/, 'x.txt')
    expect((await hono.request(`${ORIGIN}${elsewhere}`)).status).toBe(404)
    // The same workspace named twice is one workspace.
    expect((await open('acme', { 'Podium-Workspace-Id': servedA.id })).status).toBe(200)
    expect((await open('acme', {}, '?workspace=old-acme')).status).toBe(200)
    // Another workspace's slug and an unknown one answer alike; two workspaces conflict.
    for (const slug of ['beta', 'nobody']) {
      const refused = await open(slug)
      expect(refused.status, slug).toBe(404)
      expect(await refused.json()).toEqual({ error: 'workspace_not_found' })
    }
    expect((await open('beta', { 'Podium-Workspace-Id': servedA.id })).status).toBe(400)
  })

  it('a process without the slug lookup refuses a slug header 400', async () => {
    const refused = await edge.bind(
      new Request(`${ORIGIN}/live/where`, { headers: { 'Podium-Workspace': 'beta' } }),
      true,
    )
    expect(refused.kind === 'refused' && refused.refusal.status).toBe(400)
  })

  it('anonymous credential responses never start an idle timer, at any status', async () => {
    for (const status of [200, 400, 403, 404, 429, 500] as const) {
      const host = dataHost()
      const hosted = createWorkspaceEdge({ mode: 'hosted', host })
      const hono = new Hono()
      hono.use('*', hosted.middleware)
      hono.post('/mcp', (c) => c.json({ result: 'credential handler reached' }, status))
      try {
        const response = await hono.request(`${ORIGIN}/mcp?workspace=ws_a`, { method: 'POST' })
        expect(response.status).toBe(status)
        expect(host.counts().loaded).toBe(1)
        await response.arrayBuffer()
        expect(host.counts()).toMatchObject({ loaded: 0, loads: 1 })
      } finally {
        await host.close()
      }
    }
  })

  it('a credential request from an active member may retain its data composition', async () => {
    const host = dataHost()
    const hosted = createWorkspaceEdge({ mode: 'hosted', host })
    const hono = new Hono()
    hono.use('*', hosted.middleware)
    hono.post('/mcp', (c) => c.json({ reached: true }))
    try {
      const response = await hono.request(`${ORIGIN}/mcp?workspace=ws_a`, {
        method: 'POST',
        headers: { cookie: aliceCookie },
      })
      expect(response.status).toBe(200)
      await response.arrayBuffer()
      expect(host.counts()).toMatchObject({ loaded: 1, loads: 1 })
    } finally {
      await host.close()
    }
  })

  it('admits a member to their own workspace, named by id, and binds it', async () => {
    for (const entry of HTTP_BOUND) {
      for (const naming of [{ 'Podium-Workspace-Id': 'ws_a' }] as Record<string, string>[]) {
        const response = await call(samplePath(entry), { cookie: aliceCookie, ...naming })
        expect(response.status, entry.path).toBe(200)
        expect(await response.json(), entry.path).toEqual({ bound: 'ws_a' })
      }
    }
    // The member resolution carries the workspace it was resolved in.
    const own = new Request(`${ORIGIN}/trpc/x`, {
      headers: { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_a' },
    })
    await edge.bind(own)
    expect(await memberOfRequest(own)).toMatchObject({ kind: 'member', workspaceId: 'ws_a' })
    expect(await upgrade('/client?workspace=ws_a', { cookie: aliceCookie })).toMatchObject({
      kind: 'bound',
      workspace: { id: 'ws_a' },
    })
    // And the other way round: B's member in B, refused in A.
    expect(
      (await call('/trpc/x', { cookie: beaCookie, 'Podium-Workspace-Id': 'ws_b' })).status,
    ).toBe(200)
    expect(
      (await call('/trpc/x', { cookie: beaCookie, 'Podium-Workspace-Id': 'ws_a' })).status,
    ).toBe(404)
  })

  it('refuses a member whose resolver stamps another workspace, as nobody here (POD-7483)', async () => {
    // A misconfigured edge: B is served with A's member resolver, so Alice
    // resolves as a member and her principal names ws_a, not ws_b.
    const miswired = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([servedA, { ...servedB, memberOfRequest: servedA.memberOfRequest }]),
    })
    const request = new Request(`${ORIGIN}/trpc/x`, {
      headers: { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_b' },
    })
    expect(await miswired.bind(request)).toMatchObject({
      kind: 'refused',
      refusal: { status: 404 },
    })
    expect(
      await boundMemberOfRequest({
        mode: 'hosted',
        factsOf: connectionFactsOf({ trustedProxyHops: 0 }),
      })(request),
    ).toEqual({
      kind: 'not-a-member',
      accountId: expect.any(String),
    })
    // In her own workspace the same resolver still admits her.
    const own = new Request(`${ORIGIN}/trpc/x`, {
      headers: { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_a' },
    })
    await miswired.bind(own)
    expect(
      await boundMemberOfRequest({
        mode: 'hosted',
        factsOf: connectionFactsOf({ trustedProxyHops: 0 }),
      })(own),
    ).toMatchObject({
      kind: 'member',
      workspaceId: 'ws_a',
      principal: { workspaceId: 'ws_a' },
    })
  })

  it('classifies the decoded path Hono routes, so a percent-encoded path is no way around it (review F1)', async () => {
    /** The row's sample path with its first letter percent-encoded. */
    const encoded = (path: string) =>
      path.replace(
        /^(\/(?:auth\/)?)([a-z])/,
        (_m, head: string, letter: string) => `${head}%${letter.charCodeAt(0).toString(16)}`,
      )
    const named = [
      '/%66iles/asset',
      '/%74rpc/machines.list',
      '/%73ync/bootstrap',
      '/auth/%6dobile-pair/start',
    ]
    const paths = [...named, ...HTTP_BOUND.map((entry) => encoded(samplePath(entry)))]
    for (const path of paths) {
      expect(path, path).toMatch(/%/)
      for (const method of ['GET', 'POST']) {
        const none = await app().request(`${ORIGIN}${path}`, {
          method,
          headers: { cookie: aliceCookie },
        })
        expect(none.status, `${method} ${path}`).toBe(400)
        expect(await none.json(), path).toMatchObject({ error: 'workspace_required' })
      }
    }
    // Named B: refused as the canonical path is, on every member and signed-in row.
    for (const path of [
      '/%66iles/asset',
      '/%74rpc/x',
      '/%73ync/bootstrap',
      '/auth/%6dobile-pair/start',
      '/auth/%6dembers/list',
      '/auth/%61dmin/viewer',
    ]) {
      const response = await call(path, { cookie: aliceCookie, 'Podium-Workspace-Id': 'ws_b' })
      expect(response.status, path).toBe(404)
    }
  })

  it('binds an unlisted GET on hosted and admits only a member, except the static files (review F2)', async () => {
    expect(
      (await app().request(`${ORIGIN}/some/route`, { headers: { cookie: aliceCookie } })).status,
    ).toBe(400)
    const named = (headers: Record<string, string>) =>
      app().request(`${ORIGIN}/some/route`, {
        headers: { 'Podium-Workspace-Id': 'ws_a', ...headers },
      })
    expect((await named({})).status).toBe(401)
    expect((await named({ cookie: beaCookie })).status).toBe(404)
    expect(await (await named({ cookie: aliceCookie })).json()).toEqual({ bound: 'ws_a' })
    for (const path of ['/', '/w/acme/issues', '/mobile/', '/assets/index-1.js', '/icon.png']) {
      expect(await (await app().request(`${ORIGIN}${path}`)).json(), path).toEqual({ bound: null })
    }
    expect(entryPointOf('GET', '/some/route', false, 'hosted').binding).toBe('member')
    expect(entryPointOf('GET', '/some/route', false, 'self-hosted').binding).toBe('unbound')
  })

  it('resolves an unbound request on hosted as nobody, whatever it carries (review F1)', async () => {
    const page = new Request(`${ORIGIN}/w/acme/issues`, { headers: { cookie: aliceCookie } })
    expect(await edge.bind(page)).toMatchObject({ kind: 'unbound' })
    expect(await memberOfRequest(page)).toEqual({ kind: 'unauthenticated' })
  })

  it('matches a plugin row after the server rows, never before them', () => {
    const plugin = [
      { transport: 'http', path: '/hooks/', binding: 'credential', why: 'a plugin webhook' },
      { transport: 'http', path: '/trpc/', binding: 'unbound', why: 'a plugin trying to shadow' },
    ] as const
    expect(entryPointOf('POST', '/hooks/stripe', false, 'hosted', plugin).binding).toBe(
      'credential',
    )
    expect(entryPointOf('POST', '/trpc/x', false, 'hosted', plugin).binding).toBe('member')
  })

  it('does not name a workspace by its slug: a hosted selector is an id (POD-8102, POD-8095)', async () => {
    expect(
      (await call('/trpc/x', { cookie: aliceCookie, 'Podium-Workspace-Id': 'acme' })).status,
    ).toBe(404)
    // The slug header is a hosted api process's to resolve (POD-9106): a process without that
    // lookup refuses it here, whatever it says, beside a matching id too.
    for (const headers of [
      { 'Podium-Workspace': 'acme' },
      { 'Podium-Workspace': 'ws_a' },
      { 'Podium-Workspace-Id': 'ws_a', 'Podium-Workspace': 'ws_a' },
    ] as Record<string, string>[]) {
      const response = await call('/trpc/x', { cookie: aliceCookie, ...headers })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: 'workspace_selector_invalid',
        message: expect.stringContaining('Podium-Workspace-Id'),
      })
    }
  })

  it('refuses a request whose selectors name two workspaces', async () => {
    const response = await call('/trpc/x?workspace=ws_b', {
      cookie: aliceCookie,
      'Podium-Workspace-Id': 'ws_a',
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'workspace_selector_conflict' })
    const artifact = await call('/files/artifact/workspace/ws_b/iss/art/x', {
      cookie: aliceCookie,
      'Podium-Workspace-Id': 'ws_a',
    })
    expect(artifact.status).toBe(400)
  })

  it('passes unbound routes and CORS preflights through without a selector or binding', async () => {
    for (const entry of ROUTED.filter((e) => e.binding === 'unbound')) {
      const response = await call(samplePath(entry), {})
      expect(await response.json(), entry.path).toEqual({ bound: null })
    }
    const page = await app().request(`${ORIGIN}/w/acme/issues`)
    expect(await page.json()).toEqual({ bound: null })
    const preflight = await app().request(`${ORIGIN}/trpc/x`, { method: 'OPTIONS' })
    expect(await preflight.json()).toEqual({ bound: null })
  })

  it('does not accept a sign-in made for workspace A in workspace B (one core, one secret)', async () => {
    const request = new Request(`${ORIGIN}/trpc/x`, { headers: { cookie: aliceCookie } })
    // The same signed token, valid for the process, resolved in each workspace.
    expect(await identityA.resolve(request, httpsFacts())).toMatchObject({ kind: 'member' })
    expect(await identityB.resolve(request, httpsFacts())).toMatchObject({
      kind: 'not-a-member',
      membership: 'none',
    })
    expect(await servedB.memberOfRequest(request)).toMatchObject({ kind: 'not-a-member' })
    // The same holds the other way round, for B's sign-in in A.
    const bea = new Request(`${ORIGIN}/trpc/x`, { headers: { cookie: beaCookie } })
    expect(await identityA.resolve(bea, httpsFacts())).toMatchObject({ kind: 'not-a-member' })
  })

  /**
   * THE REAL CREDENTIAL ROUTES (review F3). One app per loaded workspace with
   * that workspace's own sign-in, invitation, pairing and MCP routes, behind
   * one edge that dispatches each request to its bound workspace's app, as a
   * process holding one registry per workspace would.
   */
  describe('credential routes of the bound workspace', () => {
    const SECRET = Buffer.alloc(32, 7)
    const CLAIM_HASH = createHash('sha256').update(SECRET).digest('hex')
    const SESSION_TOKEN = { ws_a: 'mcp-session-of-a', ws_b: 'mcp-session-of-b' } as const

    const credentialNotFound = (request: Request, workspaceId: WorkspaceId) =>
      unresolvedCredentialResponse(request, workspaceId, {
        core: identityA.core,
        factsOf: memberOfRequest.factsOf,
        allowedOrigins: new Set(),
        publicUrl: () => ORIGIN,
        readiness: () => ({
          state: 'ready',
          reason: null,
          dataPlane: 'available',
          controlPlane: 'available',
        }),
      })

    beforeEach(() => {
      edge = createWorkspaceEdge({
        mode: 'hosted',
        host: fixedHost([servedA, servedB]),
        credentialNotFound,
      })
    })

    function workspaceApp(store: SessionStore, identity: WorkspaceIdentity): Hono {
      const sub = new Hono()
      const memberOfAccount = (id: string) => store.users.findMemberByAccount(id)
      registerAuthRoute(sub, () => ({
        identity,
        memberOfRequest,
        memberOfAccount,
        syncBoundaryId: (request) => maybeBoundWorkspaceOf(request),
      }))
      registerMemberRoutes(sub, () => ({
        users: store.users,
        identity,
        resolveUserId: async (request) => {
          const member = await memberOfRequest(request)
          return member.kind === 'member' ? member.memberId : undefined
        },
        appUrl: () => ORIGIN,
      }))
      registerMobilePairingRoutes(sub, () => ({
        identity,
        memberOfRequest,
        memberOfAccount,
        serverIdentity: () => ({
          publicUrl: ORIGIN,
          instanceId: 'instance',
          workspaceId: store.workspaceId,
        }),
      }))
      registerMcpRoute(
        sub,
        { mcpToolSpecs: async () => [], callMcpTool: async () => 'called' },
        {
          resolveSession: async (token) =>
            token === SESSION_TOKEN[store.workspaceId as keyof typeof SESSION_TOKEN]
              ? asSessionId(`session-${store.workspaceId}`)
              : undefined,
        },
      )
      return sub
    }

    function server(): Hono {
      const apps = new Map([
        [A.workspaceId as string, workspaceApp(A, identityA)],
        [B.workspaceId as string, workspaceApp(B, identityB)],
      ])
      const hono = new Hono()
      hono.use('*', edge.middleware)
      hono.use('/auth/*', edge.signedInGate)
      hono.all('*', async (c) => {
        const bound = maybeBoundWorkspaceOf(c.req.raw)
        const app = bound && apps.get(bound)
        return app ? await app.fetch(c.req.raw) : c.json({ error: 'unbound' }, 404)
      })
      return hono
    }

    const post = (path: string, naming: string, body: unknown, headers = {}) =>
      server().request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Podium-Workspace-Id': naming, ...headers },
        body: JSON.stringify(body),
      })

    it('keeps credential refusals private across lifecycle states', async () => {
      for (const code of ['workspace_suspended', 'workspace_deleted'] as const) {
        edge = createWorkspaceEdge({
          mode: 'hosted',
          host: {
            async acquire(id) {
              throw new HostRefusal(id === servedA.id ? code : 'workspace_not_served', id)
            },
          },
          accountMember: accountMemberTest({
            credentials: identityA.core.credentials,
            factsOf: memberOfRequest.factsOf,
            activeMemberOfAccount: (id, accountId) =>
              A.database.activeMemberOfAccount(id, accountId),
          }),
          credentialNotFound,
        })
        for (const path of ['/mcp', '/auth/login']) {
          for (const cookie of ['', beaCookie]) {
            const answers = []
            for (const id of ['ws_a', '__unresolved_workspace__']) {
              const response = await post(
                path,
                id,
                {},
                {
                  cookie,
                  origin: 'https://untrusted.example.com',
                },
              )
              answers.push({ status: response.status, body: await response.text() })
            }
            expect(answers[1]).toEqual(answers[0])
          }
          const member = await post(path, 'ws_a', {}, { cookie: aliceCookie })
          expect(member.status).toBe(code === 'workspace_deleted' ? 410 : 403)
        }
      }
    })

    it('uses the real login refusals for a missing workspace, including invalid input and passwords', async () => {
      for (const [body, headers] of [
        [{}, { origin: 'https://untrusted.example.com' }],
        [{ email: 123 }, {}],
        [{ delivery: 'native' }, {}],
        [{ delivery: 'native' }, { origin: ORIGIN }],
        [{ password: 'wrong password' }, {}],
        [{ email: 'alice@example.test', password: PASSWORDS.alice }, {}],
      ] as const) {
        const answers = []
        // Alice is a nonmember of B, just as every account is a nonmember of a missing id.
        for (const id of ['ws_b', '__unresolved_workspace__']) {
          const response = await post('/auth/login', id, body, headers)
          answers.push({
            status: response.status,
            body: await response.text(),
            cookies: response.headers.getSetCookie(),
          })
        }
        expect(answers[1]).toEqual(answers[0])
        expect(answers[0]?.status).toBeGreaterThanOrEqual(400)
        expect(answers[0]?.cookies).toEqual([])
      }
    })

    it('uses MCP token refusals and method negotiation for missing workspaces', async () => {
      const credentials: Record<string, string>[] = [
        {},
        { authorization: 'Bearer invalid' },
        { 'x-podium-mcp-session': 'forged' },
        { 'x-podium-mcp-token': 'forged' },
        { cookie: aliceCookie },
        { 'x-podium-mcp-session': SESSION_TOKEN.ws_a },
      ]
      for (const method of ['GET', 'DELETE', 'POST']) {
        for (const headers of credentials) {
          const answers = []
          for (const id of ['ws_b', '__unresolved_workspace__']) {
            const response = await server().request(`${ORIGIN}/mcp`, {
              method,
              headers: { ...headers, 'Podium-Workspace-Id': id },
              ...(method === 'POST' ? { body: '{}' } : {}),
            })
            answers.push({
              status: response.status,
              body: await response.text(),
              allow: response.headers.get('allow'),
            })
          }
          expect(answers[1]).toEqual(answers[0])
          expect(answers[0]?.status).toBe(method === 'POST' ? 401 : 405)
        }
      }
    })

    it('anonymous status requests do not retain cold data compositions', async () => {
      const ordinary = await server().request(`${ORIGIN}/auth/status?workspace=ws_a`)
      const expected = await ordinary.json()
      expect(expected).toMatchObject({ needsAuth: true, authed: false })
      const host = dataHost()
      edge = createWorkspaceEdge({
        mode: 'hosted',
        host,
        sharedIdentity: { core: identityA.core, factsOf: memberOfRequest.factsOf },
      })
      try {
        for (const id of [servedA.id, servedB.id, 'ws_unknown']) {
          const response = await server().request(`${ORIGIN}/auth/status?workspace=${id}`)
          expect(response.status).toBe(200)
          expect(response.headers.get('cache-control')).toBe('no-store')
          expect(await response.json()).toEqual(expected)
        }
        expect(host.counts()).toMatchObject({ loaded: 0, loads: 0 })
      } finally {
        await host.close()
      }
    })

    it('answers anonymous member requests identically for existing and unresolved workspaces', async () => {
      const host = dataHost()
      edge = createWorkspaceEdge({
        mode: 'hosted',
        host,
        sharedIdentity: { core: identityA.core, factsOf: memberOfRequest.factsOf },
      })
      try {
        const anonymousCredentials: Record<string, string>[] = [
          {},
          { authorization: 'Bearer invalid' },
          { cookie: 'unrelated=1' },
        ]
        for (const credentials of anonymousCredentials) {
          for (const id of [servedA.id, servedB.id, '__unresolved_workspace__']) {
            const response = await call('/trpc/issues.list', {
              ...credentials,
              'Podium-Workspace-Id': id,
            })
            expect({ status: response.status, body: await response.text() }).toEqual({
              status: 401,
              body: '{"error":"unauthorized"}',
            })
          }
        }
        expect(host.counts()).toMatchObject({ loaded: 0, loads: 0 })
      } finally {
        await host.close()
      }
    })

    it("refuses A's password at B's login, and signs in at A's", async () => {
      const login = { email: 'alice@example.test', password: PASSWORDS.alice }
      const inB = await post('/auth/login', 'ws_b', login)
      expect(inB.status).toBe(401)
      expect(await inB.json()).toEqual({ error: 'invalid password' })
      expect(inB.headers.getSetCookie()).toEqual([])
      const inA = await post('/auth/login', 'ws_a', login)
      expect(inA.status).toBe(200)
      expect(await inA.json()).toMatchObject({ ok: true, syncBoundaryId: 'ws_a' })
    })

    it("reports A's sign-in as no member at B's status, and as A's member at A's", async () => {
      const status = (naming: string) =>
        server().request(`${ORIGIN}/auth/status`, {
          headers: { cookie: aliceCookie, 'Podium-Workspace-Id': naming },
        })
      const inB = await status('ws_b')
      expect(inB.status).toBe(404)
      expect(await inB.json()).toEqual({ error: 'workspace_not_found' })
      expect(await (await status('ws_a')).json()).toMatchObject({
        authed: true,
        syncBoundaryId: 'ws_a',
      })
    })

    it("finds no invitation of A at B's inspect and complete", async () => {
      const alice = (await A.users.earliestAdmin())?.id
      if (!alice) throw new Error('A has no admin')
      const { invitation } = await identityA.memberships.invite({
        actor: { memberId: alice },
        role: 'member',
        email: 'carol@example.test',
      })
      const inspectB = await post('/auth/members/inspect', 'ws_b', { token: invitation.token })
      expect(inspectB.status).toBe(400)
      const completeB = await post('/auth/members/complete', 'ws_b', {
        token: invitation.token,
        email: 'carol@example.test',
        password: 'carol password 1',
        displayName: 'Carol',
      })
      expect(completeB.status).toBe(400)
      const emailsOfB = (await identityB.memberships.list()).map((m) => m.account?.email)
      expect(emailsOfB).not.toContain('carol@example.test')
      const inspectA = await post('/auth/members/inspect', 'ws_a', { token: invitation.token })
      expect(inspectA.status).toBe(200)
      expect(await inspectA.json()).toMatchObject({ kind: 'invitation' })
    })

    it("refuses A's phone code at B's claim and completion without consuming A's attempt", async () => {
      const start = await post('/auth/mobile-pair/start', 'ws_a', {}, { cookie: aliceCookie })
      expect(start.status).toBe(200)
      const started = (await start.json()) as { pairingId: string; envelope: string }
      const envelope = decodePairingEnvelope(started.envelope)
      if (envelope.v !== 2 || envelope.mode !== 'pair') throw new Error('wrong envelope')
      // The envelope names the workspace the pairing was started in.
      expect(envelope).toMatchObject({ workspaceId: 'ws_a' })
      // Starting, reading and approving in B are refused for A's member.
      for (const path of ['/auth/mobile-pair/start', '/auth/mobile-pair/approve']) {
        const refused = await post(
          path,
          'ws_b',
          { pairingId: started.pairingId },
          {
            cookie: aliceCookie,
          },
        )
        expect(refused.status, path).toBe(404)
        expect(await refused.json(), path).toMatchObject({ error: 'workspace_not_found' })
      }
      const input = {
        pairCode: envelope.pairCode,
        claimHash: CLAIM_HASH,
        deviceId: 'device-1',
        deviceName: 'Phone',
        platform: 'ios',
        delivery: 'browser',
      }
      const wrongClaim = await post('/auth/mobile-pair/claim', 'ws_b', input)
      expect(wrongClaim.status).toBe(400)
      expect(await wrongClaim.json()).toEqual({ error: 'pairing unavailable' })
      const claim = await post('/auth/mobile-pair/claim', 'ws_a', input)
      expect(claim.status).toBe(200)
      const { claimId } = (await claim.json()) as { claimId: string }
      const approved = await post(
        '/auth/mobile-pair/approve',
        'ws_a',
        { pairingId: started.pairingId },
        { cookie: aliceCookie },
      )
      expect(approved.status).toBe(200)
      const complete = await post('/auth/mobile-pair/complete', 'ws_b', {
        claimId,
        claimSecret: SECRET.toString('base64url'),
      })
      expect(complete.status).toBe(400)
      expect(await complete.json()).toEqual({ error: 'pairing unavailable' })
      const alice = await A.users.earliestAdmin()
      const accountId = alice ? (await A.users.get(asUserId(alice.id)))?.accountId : undefined
      if (!accountId) throw new Error('Alice has no account')
      const phones = (await identityA.core.deviceSignIns.listForAccount(accountId)).filter(
        (signIn) => signIn.kind === 'phone',
      )
      expect(phones).toEqual([])
      expect(
        (
          await post('/auth/mobile-pair/complete', 'ws_a', {
            claimId,
            claimSecret: SECRET.toString('base64url'),
          })
        ).status,
      ).toBe(200)
    })

    it("refuses A's session tool token at B's /mcp", async () => {
      const call = (naming: string, sessionToken: string) =>
        post(
          '/mcp',
          naming,
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          { 'x-podium-mcp-session': sessionToken },
        )
      expect((await call('ws_b', SESSION_TOKEN.ws_a)).status).toBe(401)
      expect((await call('ws_a', SESSION_TOKEN.ws_a)).status).toBe(200)
      expect((await call('ws_b', SESSION_TOKEN.ws_b)).status).toBe(200)
      expect((await call('ws_a', SESSION_TOKEN.ws_b)).status).toBe(401)
    })
  })
})

describe('a `token` entry point (POD-9276)', () => {
  const served = (id: string): ServedWorkspace => ({
    id: testWorkspaceId(id),
    slug: null,
    memberOfRequest: Object.assign(
      async (): Promise<never> => {
        throw new Error('the edge read a sign-in')
      },
      { factsOf: () => ({ scheme: 'https' as const, sameMachine: false, clientAddress: null }) },
    ),
  })
  const naming = (workspaceId: WorkspaceId) => async () => ({
    workspaceId,
    refused: (code: string) => new Response(code, { status: 418 }),
  })
  const request = () =>
    new Request(`${ORIGIN}/assistant/mcp?workspace=ws_other&workspace=ws_third`, {
      method: 'POST',
      headers: { 'Podium-Workspace-Id': 'ws_other', 'Podium-Workspace': 'other' },
    })

  it('binds the workspace the route names, and reads no selector and no sign-in', async () => {
    const [mine, other] = [served('ws_mine'), served('ws_other')]
    const edge = createWorkspaceEdge({
      mode: 'hosted',
      host: fixedHost([mine, other]),
      tokenWorkspace: naming(mine.id),
    })
    const asked = request()
    expect(await edge.bind(asked)).toMatchObject({ kind: 'bound', workspace: { id: mine.id } })
    expect(boundWorkspaceOf(asked)).toBe(mine.id)
  })

  it('answers what the route answers, for a bad token and for a workspace not held', async () => {
    const host = fixedHost([served('ws_mine')])
    const refusing = createWorkspaceEdge({
      mode: 'hosted',
      host,
      tokenWorkspace: async () => new Response('sign in', { status: 401 }),
    })
    const app = new Hono()
    app.use('*', async (c, next) => await refusing.middleware(c, next))
    app.all('*', (c) => c.text('reached'))
    expect((await app.fetch(request())).status).toBe(401)
    const gone = createWorkspaceEdge({
      mode: 'hosted',
      host,
      tokenWorkspace: naming(testWorkspaceId('ws_gone')),
    })
    const answer = await gone.bind(request())
    if (answer.kind !== 'answered' || !(answer.answer instanceof Response))
      throw new Error('not answered by the route')
    expect(await answer.answer.text()).toBe('workspace_not_served')
  })

  it('is not found on a server without the route, hosted or not', async () => {
    for (const mode of ['hosted', 'self-hosted'] as const) {
      const edge = createWorkspaceEdge({ mode, host: fixedHost([served('ws_mine')]) })
      expect(await edge.bind(request())).toMatchObject({
        kind: 'refused',
        refusal: { status: 404, body: { error: 'not_found' } },
      })
    }
  })
})

describe('self-hosted edge', () => {
  const served: ServedWorkspace = {
    id: SELF_HOSTED_WORKSPACE_ID,
    slug: null,
    memberOfRequest: Object.assign(async () => ({ kind: 'unauthenticated' as const }), {
      factsOf: () => ({ scheme: 'https' as const, sameMachine: false, clientAddress: null }),
    }),
  }

  it('binds every request to its one workspace and reads no selector', async () => {
    const edge = createWorkspaceEdge({ mode: 'self-hosted', host: fixedHost([served]) })
    for (const headers of [
      {},
      { 'Podium-Workspace': 'some-slug' },
      { 'Podium-Workspace-Id': 'ws_x' },
    ] as Record<string, string>[]) {
      const answer = await edge.bind(new Request(`${ORIGIN}/trpc/x?workspace=other`, { headers }))
      expect(answer).toMatchObject({ kind: 'bound', workspace: { id: SELF_HOSTED_WORKSPACE_ID } })
    }
  })

  it('asks its host for only the self-hosted workspace', async () => {
    const edge = createWorkspaceEdge({
      mode: 'self-hosted',
      host: fixedHost([served, { ...served, id: testWorkspaceId('ws_b') }]),
    })
    const request = new Request(`${ORIGIN}/trpc/x?workspace=ws_b`)
    expect(await edge.bind(request)).toMatchObject({
      kind: 'bound',
      workspace: { id: SELF_HOSTED_WORKSPACE_ID },
    })
  })

  it('exempts self-hosted requests from the hosted HTTP concurrency limit', async () => {
    const edge = createWorkspaceEdge({
      mode: 'self-hosted',
      host: fixedHost([served]),
      httpRequests: 1,
    })
    const hono = new Hono()
    hono.use('*', edge.middleware)
    hono.post('/trpc/probe', (c) => c.text('ok'))
    const responses = await Promise.all(
      Array.from({ length: 9 }, () => hono.request(`${ORIGIN}/trpc/probe`, { method: 'POST' })),
    )
    for (const response of responses) {
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }
  })
})
