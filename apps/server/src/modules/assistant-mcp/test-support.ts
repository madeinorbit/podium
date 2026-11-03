/**
 * Test support for the assistant MCP (POD-6314), shared with the tool tasks
 * (POD-6315, POD-6316):
 *
 *  - {@link createTestIssuer}: an authorization server stand-in. It holds ES256
 *    signing keys, serves their JWKS (counting fetches), rotates keys, and mints
 *    access tokens that follow design §3.1 by default, with any claim or header
 *    overridable to build the negative cases.
 *  - {@link assistantMcpHarness}: an in-memory store, the real issue service and
 *    command dispatcher, the real connection service, and the route mounted on a
 *    bare Hono app at `https://podium.test`. Its self-hosted issuer is a test
 *    issuer whose JWKS is answered through `selfFetch`, the same in-process path
 *    production uses.
 *  - {@link mcpClient}: the official MCP SDK client over the app's fetch, for
 *    either protocol era.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  asSessionId,
  firstAdminMemberId,
  newMemberId,
  type SessionMeta,
  type UserId,
} from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { MutationLedger } from '@podium/sync'
import { Hono } from 'hono'
import {
  exportJWK,
  type FetchImplementation,
  generateKeyPair,
  type JWK,
  type JWTPayload,
  SignJWT,
} from 'jose'
import { vi } from 'vitest'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionReadPorts } from '../../test-support/session-facts'
import { AssistantConnectionService } from '../assistant-connections/service'
import { InteractionService } from '../interactions/service'
import { IssueCommandDispatcher } from '../issues/dispatcher'
import { type IssueDeps, IssueService } from '../issues/service'
import { issueTestPlumbing } from '../issues/service/test-plumbing'
import type { AssistantMcpLimits } from './limits'
import { ASSISTANT_SCOPE, assistantMcpResource, SELF_JWKS_PATH } from './resource'
import {
  type AssistantAuditLine,
  type AssistantIssuerSeam,
  registerAssistantMcpRoute,
} from './route'
import type { AssistantReads, AssistantTool } from './tools'

export const TEST_ORIGIN = 'https://podium.test'
export const TEST_RESOURCE = assistantMcpResource(TEST_ORIGIN)

interface SigningKey {
  kid: string
  privateKey: CryptoKey
  publicJwk: JWK
}

async function newSigningKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true })
  return {
    kid,
    privateKey,
    publicJwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' },
  }
}

export interface MintOptions {
  /** Claims to set or override; `undefined` removes a default claim. */
  claims?: Record<string, unknown>
  /** JOSE `typ`; default `at+jwt`. */
  typ?: string
  /** Sign with this key instead of the issuer's current one. */
  key?: SigningKey
  /** Lifetime in seconds from `iat`; default 3600. */
  expiresIn?: number
  /** `iat` in seconds; default now. */
  issuedAt?: number
}

export type TestIssuer = Awaited<ReturnType<typeof createTestIssuer>>

/** An authorization server stand-in: signing keys, a served JWKS, token minting. */
export async function createTestIssuer(
  issuer: string,
  opts: { resource?: string; jwksPath?: string } = {},
) {
  const first = await newSigningKey('key-1')
  const keys: SigningKey[] = [first]
  let fetches = 0
  let next = 2
  const jwksUri = `${issuer}${opts.jwksPath ?? '/jwks'}`
  const jwks = () => ({ keys: keys.map((k) => k.publicJwk) })
  /** Answers the JWKS URL like a real authorization server. */
  const fetch: FetchImplementation = async (url) => {
    if (url !== jwksUri) return new Response('not found', { status: 404 })
    fetches += 1
    return Response.json(jwks())
  }
  return {
    issuer,
    jwksUri,
    jwks,
    fetch,
    fetchCount: () => fetches,
    /** Add a new signing key in front (it signs from now on); the old one stays published. */
    rotate: async () => {
      const key = await newSigningKey(`key-${next++}`)
      keys.unshift(key)
      return key
    },
    /** A key this issuer never publishes (for bad-signature tokens). */
    strayKey: async (kid = 'key-1') => await newSigningKey(kid),
    /** Mint an access token: design §3.1 claims, plus the overrides. */
    mint: async (sub: string, mint: MintOptions = {}) => {
      const key = mint.key ?? keys[0] ?? first
      const iat = mint.issuedAt ?? Math.floor(Date.now() / 1000)
      const payload: JWTPayload = {
        iss: issuer,
        aud: opts.resource ?? TEST_RESOURCE,
        sub,
        client_id: 'https://chatgpt.com/oauth/client.json',
        client_name: 'ChatGPT',
        scope: ASSISTANT_SCOPE,
        iat,
        exp: iat + (mint.expiresIn ?? 3600),
        jti: crypto.randomUUID(),
      }
      for (const [claim, value] of Object.entries(mint.claims ?? {})) {
        if (value === undefined) delete payload[claim]
        else payload[claim] = value
      }
      return await new SignJWT(payload)
        .setProtectedHeader({ alg: 'ES256', kid: key.kid, typ: mint.typ ?? 'at+jwt' })
        .sign(key.privateKey)
    },
  }
}

/** Run a fetch against a Hono app as if over the network. */
export function appFetch(app: Hono): FetchImplementation & typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    await app.fetch(new Request(input, init))) as FetchImplementation & typeof fetch
}

export interface HarnessOptions {
  tools?: readonly AssistantTool[]
  limits?: AssistantMcpLimits
  allowedOrigins?: ReadonlySet<string>
  /** Extra setup on the app before the route (e.g. the internal /mcp). */
  before?(app: Hono): void
  /**
   * Build over this store instead of a fresh one, e.g. the store a POD-6318
   * OAuth harness opened, so its consent and this route share connections.
   */
  store?: Awaited<ReturnType<typeof openTestStore>>
}

/** The route over the real connection + issue services, on an in-memory store. */
export async function assistantMcpHarness(opts: HarnessOptions = {}) {
  let clock = Date.now()
  const nowIso = () => new Date(clock).toISOString()
  const store = opts.store ?? (await openTestStore(':memory:'))
  if (!(await store.repos.listRepoPaths()).includes('/r'))
    await store.repos.addRepo('/r', store.hostMachineId)
  /**
   * The session fleet the issue service and dispatcher read (deck seats, the
   * issue's sessions and their offers). Tests push `SessionMeta` literals.
   */
  const fleet: SessionMeta[] = []
  const sessionReads = sessionReadPorts(() => fleet)
  /** Podium's close hook (relay.ts: closing stops the issue's sessions). */
  const onIssueClosed = vi.fn<NonNullable<IssueDeps['onIssueClosed']>>(async () => {})
  const spawnSession = vi.fn<IssueDeps['spawnSession']>(async () => ({
    sessionId: asSessionId('ses_spawned'),
    machine: 'machine-under-test',
  }))
  const svc = await IssueService.create({
    store,
    ...sessionReads,
    onIssueClosed,
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          mergeStyle: 'ff-only',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession,
    repoOp: vi.fn(async () => ({ ok: true, output: '' })),
    resolveMachine: vi.fn(async () => store.hostMachineId),
    ...issueTestPlumbing(),
    now: nowIso,
  })
  const notUsed = async (): Promise<never> => {
    throw new Error('not used')
  }
  const issueCommands = new IssueCommandDispatcher({
    issues: svc,
    shipping: {
      enqueueCurrent: notUsed,
      resolveHold: notUsed,
      cancel: notUsed,
      deliveryReceipt: () => {
        throw new Error('not used')
      },
    },
    arbitration: { run: (_input, operation) => operation() },
    deleteIssue: () => undefined,
    attachSession: async (_caller, input) => await svc.attention.attachSession(input),
    restoreIssue: () => undefined,
    // The store's own applied-mutations ledger, as production wires it, so a
    // replayed mutationId returns the recorded result.
    mutations: new MutationLedger(store.sync, () => clock),
    sessionById: sessionReads.sessionById,
    listSessionsForIssue: sessionReads.listSessionsForIssue,
    repoPaths: () => ['/r'],
    inferRepoFromPath: () => undefined,
  })
  const connections = new AssistantConnectionService({
    store,
    issues: svc,
    defaultHomeRepoPath: async () => (await store.repos.listRepoPaths())[0],
    now: nowIso,
  })
  // The real interaction aggregate over the store (the deck counts the same rows).
  const interactions = new InteractionService({
    store: store.interactions,
    now: nowIso,
    publish: async () => {},
    deliver: async () => ({ ok: false, reason: 'not used' }) as never,
    readTranscript: async () => ({ items: [] }),
    policyPrincipal: () => ({
      kind: 'system',
      attribution: { actor: { kind: 'system', job: 'assistant-mcp-test' }, onBehalfOf: null },
      principalRef: 'assistant-mcp-test',
      delegation: null,
    }),
  })
  /** The tools' reads, wired as server.ts wires them. */
  const reads: AssistantReads = {
    repoPaths: async () => await store.repos.listRepoPaths(),
    openInteractions: async (sessionIds) =>
      (await Promise.all(sessionIds.map(async (id) => await interactions.listOpen(id)))).flat(),
    createdBy: async (issueId) => (await svc.reports.getMeta(issueId))?.createdByActor ?? null,
  }
  const self = await createTestIssuer(TEST_ORIGIN, { jwksPath: SELF_JWKS_PATH })
  const issuers: AssistantIssuerSeam = { issuers: [], trustSelfIssuer: true }
  const audit: AssistantAuditLine[] = []
  /** Mount the route on `app`, reading the self issuer's JWKS through `selfFetch`. */
  const mountOn = (app: Hono, selfFetch: FetchImplementation) =>
    registerAssistantMcpRoute(app, {
      publicUrl: () => `${TEST_ORIGIN}/`,
      issuers,
      selfFetch,
      users: store.users,
      connections,
      issueCommands,
      tools: opts.tools ?? [],
      reads,
      clientIp: (request) => request.headers.get('x-test-ip') ?? '203.0.113.7',
      ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
      ...(opts.limits ? { limits: opts.limits } : {}),
      // Refetch on an unknown key id at once, so rotation is observable in a test.
      jwks: { cooldownMs: 0 },
      audit: (line) => audit.push(line),
      now: () => clock,
    })
  const app = new Hono()
  opts.before?.(app)
  mountOn(app, self.fetch)
  const admin = firstAdminMemberId() as unknown as UserId
  return {
    app,
    store,
    svc,
    connections,
    issueCommands,
    self,
    issuers,
    audit,
    admin,
    spawnSession,
    fleet,
    interactions,
    onIssueClosed,
    fetch: appFetch(app),
    /** Mount the same route (same services, issuers, audit) on another app, e.g. POD-6318's. */
    mountOn,
    /** Move the route's and the services' clock (rate-limit windows, revoke times). */
    advance: (ms: number) => {
      clock += ms
    },
    /** A second, non-admin member. */
    addMember: async (): Promise<UserId> => {
      const id = newMemberId()
      await store.users.create(
        { id, displayName: 'Robin', role: 'member', createdAt: nowIso(), disabledAt: null },
        'hash',
      )
      return id as unknown as UserId
    },
    /** POST one JSON-RPC message (2025 shape unless headers say otherwise). */
    post: async (
      body: unknown,
      init: { token?: string; headers?: Record<string, string> } = {},
    ): Promise<Response> =>
      await app.fetch(
        new Request(TEST_RESOURCE, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
            ...init.headers,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      ),
  }
}

export type AssistantMcpHarness = Awaited<ReturnType<typeof assistantMcpHarness>>

/** A 2025-11-25 `initialize` request body. */
export const INITIALIZE_2025 = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test-assistant', version: '0.1' },
  },
}

/**
 * The official MCP SDK client over `fetch`, bearing `token`. `era: 'legacy'`
 * negotiates 2025-11-25 with `initialize`; `'modern'` pins 2026-07-28 and opens
 * with `server/discover`.
 */
export async function mcpClient(
  fetchImpl: typeof fetch,
  token: string,
  era: 'legacy' | 'modern',
  url: string = TEST_RESOURCE,
): Promise<Client> {
  const client = new Client(
    { name: `test-assistant-${era}`, version: '0.1' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  )
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: fetchImpl,
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  return client
}
