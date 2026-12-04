import { createHash } from 'node:crypto'
import { canonicalHeadlessContractFacts } from '@podium/harness/driver'
import { attachTestClient } from './test-support/client-transport'
// Headless superagent turns (concierge unification, Phase B): threads are
// persistent harness sessions — sendTurn acks before completion, progress fans
// out as headlessActivity frames, the harness session id becomes the thread's
// resume value, and "open in terminal" takes a one-writer lock.

import {
  type AccountId,
  asAccountId,
  asIssueId,
  asSessionId,
  asThreadId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  type CredentialId,
  firstAdminMemberId,
  parseSpawnedBy,
  type UserId,
} from '@podium/model'
import { DEFAULT_SESSION_POSTURE, type ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { type HarnessAgent, nativeAccountId } from '@podium/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { harnessResumeKind } from './harness-manifest'
import type { EventMap } from './modules/bus'
import { ACCESS_REFUSAL_MESSAGES } from './modules/credentials/access'
import { CREDENTIAL_RESOURCE_KIND } from './modules/credentials/may-use'
import {
  buildHandoffSeed,
  explicitlyRequestsExpandedResponse,
  hasDurableHeadlessResultIdentity,
  NORMAL_RESPONSE_WORD_LIMIT,
  SUPERAGENT_HARNESS_TIMEOUT_MS,
  SuperagentService,
  superagentResponseContract,
  TURN_FAILED_MARKER,
  TURN_REAP_GRACE_MS,
} from './modules/superagent'
import { SessionRegistry } from './relay'
import { RepoRegistry } from './repo-registry'
import { memberFacts } from './store/fixtures/test-support'
import { attachHostDaemon } from './test-support/host-daemon'
import { seedLegacyKeyCredential } from './test-support/legacy-key-credential'
import { runStarted } from './test-support/session-run'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

type TurnReq = {
  requestId: string
  turnId: string
  sessionId: string
  accountId: AccountId
  requestDigest: string
  prompt: string
  contextPrompt?: string
  systemPrompt?: string
  permissionMode?: string
  posture?: unknown
  resumeValue?: string
  sessionUuid?: string
  model?: string
  effort?: string
  mcpConfig?: string
  allowedTools?: string[]
  toolPolicy?: 'none'
  timeoutMs?: number
  agent?: string
  cwd?: string
  env?: Record<string, string>
  /** The frame as sent, for the mixed-version digest check. */
  frame?: Record<string, unknown>
}
type BindReq = Extract<ControlMessage, { type: 'reattach' }> & { resumeValue?: string }
type TurnAck = Extract<ControlMessage, { type: 'headlessTurnAck' }>
type SpawnMsg = Extract<ControlMessage, { type: 'spawn' }>

async function reportInventory(registry: SessionRegistry) {
  await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
    type: 'inventoryReport',
    machineId: registry.sessionStore.hostMachine!.id,
    inventory: {
      os: 'linux',
      arch: 'x64',
      homePath: '/home/u',
      agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        login: { state: 'in' as const },
      })),
      tools: [],
    },
  })
}

/**
 * `members`: people besides the first admin, made members of the workspace. Only a member may
 * use a credential, their own or one shared with them (POD-7594).
 */
async function harness(opts: { members?: readonly UserId[] } = {}) {
  const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(registry)
  for (const id of opts.members ?? []) {
    await memberFacts(registry.sessionStore).create(
      {
        id,
        displayName: id,
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'not-a-real-hash',
    )
  }
  const host = registry.sessionStore.hostMachine!.id
  await (
    registry.sessionStore as unknown as {
      machines: {
        upsertMachine(i: unknown): Promise<void>
        setServiceAssignment(id: unknown, a: unknown): Promise<void>
      }
    }
  ).machines.upsertMachine({
    id: host,
    name: 'host',
    hostname: 'host',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: true, agentExecution: true },
  })
  await (
    registry.sessionStore as unknown as {
      machines: { setServiceAssignment(id: unknown, a: unknown): Promise<void> }
    }
  ).machines.setServiceAssignment(host, { server: true, agentExecution: true })
  const turnReqs: TurnReq[] = []
  const bindReqs: BindReq[] = []
  const turnAcks: TurnAck[] = []
  const spawns: SpawnMsg[] = []
  /** The sessions a stop was made for: their `session.interrupt` machine commands (POD-7675). */
  const interrupts = async (): Promise<string[]> =>
    (
      await registry.sessionStore.machineCommands.waitingAbove(
        registry.sessionStore.hostMachine!.id,
        0,
        64,
      )
    )
      .filter((row) => row.kind === 'session.interrupt')
      .map((row) => (JSON.parse(row.bodyJson) as { sessionId: string }).sessionId)
  const runtimeHistoryReqs: string[] = []
  const epochs = new Map<string, number>()
  const pendingResults = new Map<string, { harnessSessionId?: string; output?: string }>()
  const sessionInfo = new Map<string, { agent: string; cwd: string }>()
  await attachHostDaemon(registry, (m) => {
    if (m.type === 'spawn') {
      sessionInfo.set(m.sessionId, { agent: m.agentKind, cwd: m.cwd })
    }
    if (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') {
      const epoch = (epochs.get(m.sessionId) ?? 0) + 1
      epochs.set(m.sessionId, epoch)
      const info = sessionInfo.get(m.sessionId)
      turnReqs.push({
        requestId: m.requestId,
        turnId: m.turnId,
        sessionId: m.sessionId,
        accountId: (m.accountId ?? '') as AccountId,
        requestDigest: m.requestDigest ?? '0'.repeat(64),
        prompt: m.text,
        ...(m.contextPrompt ? { contextPrompt: m.contextPrompt } : {}),
        ...(m.systemPrompt ? { systemPrompt: m.systemPrompt } : {}),
        ...(m.permissionMode ? { permissionMode: m.permissionMode } : {}),
        ...((m as { posture?: unknown }).posture
          ? { posture: (m as { posture?: unknown }).posture }
          : {}),
        ...(m.resumeValue ? { resumeValue: m.resumeValue } : {}),
        ...(m.sessionUuid ? { sessionUuid: m.sessionUuid } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        ...(m.mcpConfig ? { mcpConfig: m.mcpConfig } : {}),
        ...(m.allowedTools ? { allowedTools: [...m.allowedTools] } : {}),
        ...(m.toolPolicy ? { toolPolicy: m.toolPolicy } : {}),
        ...(m.timeoutMs ? { timeoutMs: m.timeoutMs } : {}),
        // The credential the turn delivers, as `{ variable: secret }` (it rides `access`).
        ...(m.access?.delivery.kind === 'env'
          ? { env: { [m.access.delivery.variable]: m.access.delivery.secret } }
          : {}),
        ...(info ? { agent: info.agent, cwd: info.cwd } : {}),
        frame: { ...m } as Record<string, unknown>,
      })
      return
    }
    if (m.type === 'reattach' && m.requestedDriverId === 'headless') {
      bindReqs.push({
        ...m,
        resumeValue: m.resume?.value,
      } as BindReq)
      return
    }
    if (m.type === 'headlessTurnAck') turnAcks.push(m)
    if (m.type === 'spawn') spawns.push(m)
    if (m.type === 'runtimeHistoryRequest') {
      // The server must stop SENDING runtimeHistoryRequest (POD-4783): the
      // headless turn now reads through the shared transcriptRead. Record and
      // refuse so a regressed sender goes red on its output assertion below.
      runtimeHistoryReqs.push(m.sessionId)
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'runtimeHistoryResult',
          requestId: m.requestId,
          sessionId: m.sessionId,
          result: { reason: 'not_running' },
        }),
      )
      return
    }
    if (m.type === 'runtimeSnapshotRequest') {
      const pending = pendingResults.get(m.sessionId)
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'runtimeSnapshotResult',
          requestId: m.requestId,
          sessionId: m.sessionId,
          result: {
            snapshot: {
              binding: {
                sessionId: m.sessionId,
                driver: 'headless',
                family: 'server',
                harness: 'claude-code',
                workdir: '/r',
                resume: pending?.harnessSessionId
                  ? { kind: 'headless-session', value: pending.harnessSessionId }
                  : null,
                process: { key: 'test' },
                bindingVersion: 1,
              },
              state: {},
              cursor: { segmentId: 's', components: {} },
              observerGeneration: 1,
              turnEpoch: epochs.get(m.sessionId) ?? 1,
              interactions: [],
              at: new Date().toISOString(),
            },
          },
        }),
      )
      return
    }
    if (m.type === 'repoOpRequest') {
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'repoOpResult',
          requestId: m.requestId,
          ok: true,
          output: '',
        }),
      )
    }
    if (m.type === 'transcriptRead') {
      // The one shared transcript read serves the just-finished turn's items
      // from the Store — no sleep, no live-API re-read (POD-4739 §4 timing).
      const pending = pendingResults.get(m.sessionId)
      const output = pending?.output
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'transcriptReadResult',
          requestId: m.requestId,
          sessionId: m.sessionId,
          items: output
            ? [{ id: 'item-1', role: 'assistant', text: output, ts: new Date().toISOString() }]
            : [],
          hasMore: false,
        }),
      )
    }
  })
  // Awaited: the report seeds the superagent's default harness (POD-1313), and
  // a real daemon's report lands long before anyone's first turn.
  await reportInventory(registry)
  const repos = new RepoRegistry(registry, registry.sessionStore)
  vi.spyOn(registry.modules.rpc, 'scanRepos').mockResolvedValue({
    repositories: [],
    diagnostics: [],
  })
  await repos.add(repos.serverWriter, '/r', registry.sessionStore.hostMachine!.id)
  const sa = await SuperagentService.create(registry.modules, repos, registry.sessionStore)
  // A connected web client, to observe headlessActivity broadcasts.
  const clientMsgs: ServerMessage[] = []
  attachTestClient(registry.clientGateway, (m) => clientMsgs.push(m))
  const activity = () => clientMsgs.flatMap((m) => (m.type === 'headlessActivity' ? [m] : []))
  /** How many turns the test resolved, by session. */
  const resolvedTurns = new Map<string, number>()
  const resolveTurn = (
    req: TurnReq,
    result?: { ok?: boolean; error?: string; harnessSessionId?: string; output?: string },
  ) => {
    resolvedTurns.set(req.sessionId, (resolvedTurns.get(req.sessionId) ?? 0) + 1)
    const epoch = epochs.get(req.sessionId) ?? 1
    pendingResults.set(req.sessionId, {
      ...(result?.harnessSessionId ? { harnessSessionId: result.harnessSessionId } : {}),
      ...(result?.output ? { output: result.output } : {}),
    })
    // Receipt first (accepted with epoch), then the causal terminal events.
    // Events go straight through the gateway (not the mux) so the test does
    // not depend on daemon-frame routing for the contract stream.
    void registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'runtimeSendResult',
      requestId: req.requestId,
      sessionId: req.sessionId as never,
      receipt: {
        outcome: 'accepted',
        turnEpoch: epoch,
        deliveredAs: 'when-ready',
        provenBy: 'protocol-ack',
        at: new Date().toISOString(),
      },
    })
    const at = new Date().toISOString()
    const gateway = registry.modules.sessions.runtimeGateway
    const host = registry.sessionStore.hostMachine!.id
    void (async () => {
      await gateway.record(host, {
        sessionId: req.sessionId as never,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: epoch, origin: 'system' },
          cursor: { segmentId: 's', components: { seq: epoch * 2 - 1 } },
          observerGeneration: 1,
          turnEpoch: epoch,
          provenance: 'live',
          at,
        } as never,
      })
      const ok = result?.ok ?? true
      await gateway.record(host, {
        sessionId: req.sessionId as never,
        event: ok
          ? ({
              t: 'turn',
              ev: { ev: 'completed', turnEpoch: epoch, verdict: 'done' },
              cursor: { segmentId: 's', components: { seq: epoch * 2 } },
              observerGeneration: 1,
              turnEpoch: epoch,
              provenance: 'live',
              at,
            } as never)
          : ({
              t: 'turn',
              ev: {
                ev: 'failed',
                turnEpoch: epoch,
                reason: 'provider-error',
                disposition: 'fatal',
                detail: result?.error ?? 'error',
              },
              cursor: { segmentId: 's', components: { seq: epoch * 2 } },
              observerGeneration: 1,
              turnEpoch: epoch,
              provenance: 'live',
              at,
            } as never),
      })
    })()
  }
  // EVERY SUPERAGENT TURN THE TEST RESOLVED HAS ENDED when `settle()` returns: the thread's lock
  // released, the harness session bound, a failure notice saved and the next queued turn started
  // all come before its `superagent.turnEnded`. One timer tick is not enough for that: a runtime
  // event that arrives after 8 ms of quiet first waits one timer itself (94f2c9fc09). A turn on a
  // session the superagent did not start (a bare headless turn) ends without that event.
  const ended = new Map<string, number>()
  registry.modules.bus.on('superagent.turnEnded', ({ podiumSessionId }) => {
    ended.set(podiumSessionId, (ended.get(podiumSessionId) ?? 0) + 1)
  })
  const settle = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r))
    for (const [sessionId, count] of resolvedTurns) {
      if ((ended.get(sessionId) ?? 0) >= count) continue
      const session = await registry.modules.sessions.sessionById(asSessionId(sessionId))
      if (parseSpawnedBy(session?.spawnedBy)?.kind !== 'superagent') continue
      await vi.waitFor(() => {
        const seen = ended.get(sessionId) ?? 0
        if (seen < count) throw new Error(`${seen} of ${count} turns on ${sessionId} ended`)
      })
    }
  }
  // The `index`th turn request, once its frame is out. A turn asks the
  // credential resolver (store reads) before it sends, so the frame can trail
  // the `sendTurn` that started it.
  const turnReq = (index: number): Promise<TurnReq> =>
    vi.waitFor(() => {
      const req = turnReqs[index]
      if (!req) throw new Error(`turn request ${index} was not sent`)
      return req
    })
  return {
    registry,
    repos,
    sa,
    turnReqs,
    turnReq,
    bindReqs,
    turnAcks,
    spawns,
    interrupts,
    runtimeHistoryReqs,
    activity,
    resolveTurn,
    settle,
  }
}

describe('superagent response contract', () => {
  it('retains a complete durable identity when a legacy generic account is empty', () => {
    expect(
      hasDurableHeadlessResultIdentity({
        requestDigest: 'a'.repeat(64),
        accountId: asAccountId(''),
      }),
    ).toBe(true)
  })

  it.each([
    'Why?',
    'How did this happen?',
    'Explain the failure',
    'Why? Explain briefly.',
  ])('keeps ordinary diagnostics inside the normal budget: %s', (prompt) => {
    expect(explicitlyRequestsExpandedResponse(prompt)).toBe(false)
    expect(superagentResponseContract(prompt)).toContain(
      'HARD LIMIT ' + NORMAL_RESPONSE_WORD_LIMIT + ' words',
    )
  })

  it.each([
    'Give me a detailed explanation.',
    'I want a thorough answer.',
    'Provide a walkthrough of the failure.',
  ])('allows expansion only for an explicit cue: %s', (prompt) => {
    expect(explicitlyRequestsExpandedResponse(prompt)).toBe(true)
    expect(superagentResponseContract(prompt)).toContain('EXPANDED:')
  })

  it.each([
    "Don't give me a detailed answer.",
    'Is the detailed log present?',
    'Why is the walkthrough test failing?',
  ])('does not treat a negated or incidental cue as an opt-in: %s', (prompt) => {
    expect(explicitlyRequestsExpandedResponse(prompt)).toBe(false)
  })
})

/**
 * A MANAGED ACCOUNT SERVES A HEADLESS (SUPERAGENT) TURN (POD-6733), through
 * the credential resolver (credential management §9): an old `managed:*` id
 * names the session owner's own credential, and with none, a key another
 * member shared with them (as it did before credentials, POD-6937); a
 * credential id names that credential, which another member may use once its
 * owner shares it. A choice
 * with no usable credential is refused with the resolver's sentence, never run
 * on the machine's native login (`managed:claude-oauth` included).
 *
 * Alice is the first admin and looks after the host machine; Bob is a second
 * member running there.
 */
describe('managed credential on headless turns (two members)', () => {
  const ALICE = firstAdminMemberId()
  const BOB = asUserId('user:bob-6733')
  const ALICE_KEY = 'sk-ant-alice-6733-0000000000'
  const ALICE_TOKEN = 'sk-ant-oat-alice-6733-000000'
  const BOB_KEY = 'sk-ant-bob-6733-00000000000'

  /** A key stored under an old account id, as the one-time move left it. */
  const connect = async (
    h: Awaited<ReturnType<typeof harness>>,
    owner: typeof ALICE,
    accountKey: string,
    credential: string,
  ): Promise<CredentialId> => {
    return await seedLegacyKeyCredential(h.registry.sessionStore, {
      owner,
      accountKey,
      type: accountKey === 'managed:claude-oauth' ? 'anthropic.claude-token' : 'anthropic.api-key',
      secret: credential,
    })
  }

  const turnFor = async (
    h: Awaited<ReturnType<typeof harness>>,
    owner: typeof ALICE,
    accountId: string,
    turnId: string,
  ) => {
    const { sessionId } = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        sessionId: asSessionId(`managed-6733:${turnId}`),
        ownerUserId: owner,
        agentKind: 'claude-code',
        cwd: '/r',
        machineId: h.registry.sessionStore.hostMachine!.id,
        accountId: asAccountId(accountId),
      },
    )
    const before = h.turnReqs.length
    const turn = h.registry.modules.sessions.headless.headlessTurn({
      turnId,
      sessionId,
      threadId: asThreadId(`managed-6733:${turnId}`),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'hi',
    })
    // The frame goes out after the resolver's reads; a refusal ends the turn
    // without one.
    let ended = false
    void turn.then(() => {
      ended = true
    })
    const request = await vi.waitFor(() => {
      if (h.turnReqs.length > before) return h.turnReqs.at(-1)
      if (ended) return undefined
      throw new Error(`turn ${turnId} was neither sent nor refused`)
    })
    if (request) h.resolveTurn(request, { output: 'ok' })
    return { result: await turn, request }
  }

  it('runs on the member’s own key, never another member’s unshared one, then on an explicit share', async () => {
    const h = await harness({ members: [BOB] })
    const aliceKey = await connect(h, ALICE, 'managed:anthropic', ALICE_KEY)

    // Alice's own key reaches her turn.
    const alice = await turnFor(h, ALICE, 'managed:anthropic', 'alice-own')
    expect(alice.result).toMatchObject({ ok: true })
    expect(alice.request?.env).toEqual({ ANTHROPIC_API_KEY: ALICE_KEY })

    // Bob's `managed:anthropic` names his own key, and he has none, and nobody
    // shares one with him: refused before any dispatch, never served by
    // Alice's unshared key instead.
    const bob = await turnFor(h, BOB, 'managed:anthropic', 'bob-own')
    expect(bob.request).toBeUndefined()
    expect(bob.result).toMatchObject({ ok: false, error: ACCESS_REFUSAL_MESSAGES['not-found'] })

    // Naming Alice's key before she shares it is refused too, and her key
    // never leaves the server for Bob.
    const unshared = await turnFor(h, BOB, aliceKey, 'bob-unshared')
    expect(unshared.request).toBeUndefined()
    expect(unshared.result).toMatchObject({
      ok: false,
      error: ACCESS_REFUSAL_MESSAGES['not-yours'],
    })
    expect(JSON.stringify(h.turnReqs.filter((r) => r.turnId.startsWith('bob-')))).not.toContain(
      ALICE_KEY,
    )

    // Once Alice shares it with Bob explicitly, Bob's turn runs on it.
    await h.registry.sessionStore.grants.upsert({
      resourceKind: CREDENTIAL_RESOURCE_KIND,
      resourceId: aliceKey,
      grantee: BOB,
      verb: 'use',
      owner: ALICE,
      visibility: 'secret',
      createdAt: new Date().toISOString(),
      actorKind: 'user',
      actorId: ALICE,
      onBehalfOf: ALICE,
    })
    const shared = await turnFor(h, BOB, aliceKey, 'bob-shared')
    expect(shared.result).toMatchObject({ ok: true })
    expect(shared.request?.env).toEqual({ ANTHROPIC_API_KEY: ALICE_KEY })

    // And Bob's old `managed:anthropic`, with no key of his own, reaches the
    // key Alice shares with him, as it did before credentials (POD-6937).
    const legacy = await turnFor(h, BOB, 'managed:anthropic', 'bob-legacy-shared')
    expect(legacy.result).toMatchObject({ ok: true })
    expect(legacy.request?.env).toEqual({ ANTHROPIC_API_KEY: ALICE_KEY })

    // Alice stops sharing: the old id names nothing again, and her key is not sent.
    await h.registry.sessionStore.grants.remove(CREDENTIAL_RESOURCE_KIND, aliceKey, BOB, 'use')
    const unsharedAgain = await turnFor(h, BOB, 'managed:anthropic', 'bob-legacy-unshared')
    expect(unsharedAgain.request).toBeUndefined()
    expect(unsharedAgain.result).toMatchObject({
      ok: false,
      error: ACCESS_REFUSAL_MESSAGES['not-found'],
    })
  })

  it('a managed:claude-oauth selection with no token is refused, never run on the native login', async () => {
    const h = await harness({ members: [BOB] })
    const missing = await turnFor(h, BOB, 'managed:claude-oauth', 'bob-oauth-missing')
    expect(missing.request).toBeUndefined()
    expect(missing.result.error).toBe(ACCESS_REFUSAL_MESSAGES['not-found'])

    await connect(h, ALICE, 'managed:claude-oauth', ALICE_TOKEN)
    const own = await turnFor(h, ALICE, 'managed:claude-oauth', 'alice-oauth')
    expect(own.request?.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: ALICE_TOKEN })
    // Alice's token is hers: Bob's own id still names nothing of his.
    const bob = await turnFor(h, BOB, 'managed:claude-oauth', 'bob-oauth-unshared')
    expect(bob.request).toBeUndefined()
    expect(bob.result.error).toBe(ACCESS_REFUSAL_MESSAGES['not-found'])
  })

  it('a native account carries no credential env, as before', async () => {
    const h = await harness({ members: [BOB] })
    await connect(h, ALICE, 'managed:anthropic', ALICE_KEY)
    const native = await turnFor(h, ALICE, 'native:claude-code', 'alice-native')
    expect(native.result).toMatchObject({ ok: true })
    expect(native.request?.env).toBeUndefined()
  })

  it('the superagent role’s managed account serves the superagent turn', async () => {
    const h = await harness({ members: [BOB] })
    const aliceKey = await connect(h, ALICE, 'managed:anthropic', ALICE_KEY)
    // The member's own preference row (it wins over the instance blob).
    const current = await h.registry.sessionStore.settings.getSettingsFor(ALICE)
    await h.registry.sessionStore.settings.setSettingsFor(
      ALICE,
      {
        ...current,
        roles: {
          ...current.roles,
          superagent: {
            ...current.roles.superagent,
            harness: 'claude-code',
            accountId: asAccountId('managed:anthropic'),
          },
        },
      },
      new Date().toISOString(),
    )
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: ALICE,
      threadId: asThreadId('global'),
      text: 'hi',
    })
    // The turn names the credential the role's old id became.
    expect(await h.turnReq(0)).toMatchObject({
      agent: 'claude-code',
      accountId: aliceKey,
      env: { ANTHROPIC_API_KEY: ALICE_KEY },
    })
  })

  it('a member’s account switch reaches their existing thread; another member’s stays put; a read error keeps the row (POD-6738)', async () => {
    const h = await harness({ members: [BOB] })
    const send = async (owner: typeof ALICE, text: string) => {
      const before = h.turnReqs.length
      await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: owner,
        threadId: asThreadId('global'),
        text,
      })
      // The frame goes out after the resolver's reads.
      const request = await vi.waitFor(() => {
        const sent = h.turnReqs.slice(before).at(-1)
        if (!sent) throw new Error(`no turn sent for ${owner}`)
        return sent
      })
      h.resolveTurn(request, { harnessSessionId: `harness-${owner}`, output: 'ok' })
      await h.settle()
      return request
    }
    // Alice runs the superagent on Claude Code's native login on her own
    // machine; Bob, on her machine, on his own key sent there (her native
    // login is hers, POD-6740).
    const useAccount = async (owner: typeof ALICE, accountId: string) => {
      const current = await h.registry.sessionStore.settings.getSettingsFor(owner)
      await h.registry.sessionStore.settings.setSettingsFor(
        owner,
        {
          ...current,
          roles: {
            ...current.roles,
            superagent: {
              ...current.roles.superagent,
              harness: 'claude-code',
              accountId: asAccountId(accountId),
            },
          },
        },
        new Date().toISOString(),
      )
    }
    await useAccount(ALICE, 'native:claude-code')
    const bobKey = await connect(h, BOB, 'managed:anthropic', BOB_KEY)
    // The machine Bob sent his key to, as the one-time move allowed it.
    await h.registry.sessionStore.credentials.allowMachine(
      bobKey,
      h.registry.sessionStore.hostMachine!.id,
      BOB,
    )
    await useAccount(BOB, 'managed:anthropic')
    const aliceFirst = await send(ALICE, 'hi')
    const bobFirst = await send(BOB, 'hi')
    expect(aliceFirst.accountId).toMatch(/^native:claude-code/)
    // The turn names the credential Bob's `managed:anthropic` became.
    expect(bobFirst.accountId).toBe(bobKey)
    expect(aliceFirst.sessionId).not.toBe(bobFirst.sessionId)

    // Alice switches the superagent to her managed key.
    const aliceKey = await connect(h, ALICE, 'managed:anthropic', ALICE_KEY)
    await useAccount(ALICE, 'managed:anthropic')

    // Her next turn on the SAME thread runs on a new row with the new account,
    // and resumes the conversation it already had.
    const aliceSwitched = await send(ALICE, 'again')
    expect(aliceSwitched.sessionId).not.toBe(aliceFirst.sessionId)
    expect(aliceSwitched).toMatchObject({
      accountId: aliceKey,
      env: { ANTHROPIC_API_KEY: ALICE_KEY },
      resumeValue: `harness-${ALICE}`,
    })
    // A further turn keeps the reminted row: no churn once it matches.
    const aliceSteady = await send(ALICE, 'steady')
    expect(aliceSteady.sessionId).toBe(aliceSwitched.sessionId)

    // Bob changed nothing: his thread keeps its row and his own key.
    const bobAgain = await send(BOB, 'again')
    expect(bobAgain.sessionId).toBe(bobFirst.sessionId)
    expect(bobAgain.accountId).toBe(bobFirst.accountId)
    expect(bobAgain.env).toEqual({ ANTHROPIC_API_KEY: BOB_KEY })

    // Alice switches back, but her preference cannot be read right now: the
    // bound row stays (a transient error is not a switch).
    await useAccount(ALICE, 'native:claude-code')
    const read = vi
      .spyOn(h.registry.sessionStore.settings, 'getSettingsFor')
      .mockRejectedValue(new Error('settings read failed'))
    const kept = await h.sa.ensureSession(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: ALICE,
      threadId: asThreadId('global'),
    })
    expect(read).toHaveBeenCalled()
    read.mockRestore()
    expect(kept.podiumSessionId).toBe(aliceSwitched.sessionId)
    // Once it reads again, the switch back lands.
    const back = await h.sa.ensureSession(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: ALICE,
      threadId: asThreadId('global'),
    })
    expect(back.podiumSessionId).not.toBe(aliceSwitched.sessionId)
    expect(
      (await h.registry.modules.sessions.sessionById(back.podiumSessionId))?.accountId,
    ).toMatch(/^native:claude-code/)
  })
})

/**
 * A SUPERAGENT NEVER RUNS ON SOMEONE ELSE'S LOGIN (POD-6740, decision POD-6739
 * (a)). The coding spawn's custodian rule (the credential resolver) holds for the
 * superagent's headless turns too: a native account on a machine another
 * member looks after is refused before anything runs, and the refusal names
 * the fix. Alice is the first admin and looks after the host machine.
 */
describe('native superagent on a machine someone else looks after (two members)', () => {
  const ALICE = firstAdminMemberId()
  const BOB = asUserId('user:bob-6740')
  const BOB_KEY = 'sk-ant-bob-6740-00000000000'

  const selectSuperagentAccount = async (
    h: Awaited<ReturnType<typeof harness>>,
    owner: typeof ALICE,
    accountId: string,
  ) => {
    const current = await h.registry.sessionStore.settings.getSettingsFor(owner)
    await h.registry.sessionStore.settings.setSettingsFor(
      owner,
      {
        ...current,
        roles: {
          ...current.roles,
          superagent: {
            ...current.roles.superagent,
            harness: 'claude-code',
            accountId: asAccountId(accountId),
          },
        },
      },
      new Date().toISOString(),
    )
  }

  // `dispatched`: wait for the frame, which trails the resolver's reads; a
  // refusal ends the turn before dispatch, so there is nothing to wait for.
  const send = async (
    h: Awaited<ReturnType<typeof harness>>,
    owner: typeof ALICE,
    dispatched = true,
  ) => {
    const before = h.turnReqs.length
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: owner,
      threadId: asThreadId('global'),
      text: 'hi',
    })
    await h.settle()
    const request = dispatched ? await h.turnReq(before) : h.turnReqs[before]
    if (request) h.resolveTurn(request, { output: 'ok' })
    await h.settle()
    return request
  }

  it('refuses Bob’s native superagent on Alice’s machine; Alice’s own still runs', async () => {
    const h = await harness({ members: [BOB] })
    const host = h.registry.sessionStore.hostMachine!.id
    expect(await h.registry.sessionStore.machines.custodian(host)).toBe(ALICE)

    // Bob, native, on Alice's machine: refused with the fix, and no harness runs.
    await selectSuperagentAccount(h, BOB, nativeAccountId('claude-code'))
    expect(await send(h, BOB, false)).toBeUndefined()
    const notice = (await h.sa.history(BOB, asThreadId('global'))).find((m) =>
      m.content.startsWith(TURN_FAILED_MARKER),
    )
    expect(notice?.content).toMatch(/someone else's machine/)
    expect(notice?.content).toMatch(
      /connect your own account in Settings → Credentials and select it for the superagent role/i,
    )
    expect(h.turnReqs).toHaveLength(0)

    // Alice, native, on her own machine: runs on its login, as before.
    await selectSuperagentAccount(h, ALICE, nativeAccountId('claude-code'))
    const alice = await send(h, ALICE)
    expect(alice).toMatchObject({ agent: 'claude-code' })
    expect(alice?.env).toBeUndefined()
  })

  it('runs Bob’s superagent on Alice’s machine with his own managed key sent there', async () => {
    const h = await harness({ members: [BOB] })
    const host = h.registry.sessionStore.hostMachine!.id
    // Bob's key as the one-time move left it: his credential, sent to the host.
    const bobKey = await seedLegacyKeyCredential(h.registry.sessionStore, {
      owner: BOB,
      accountKey: 'managed:anthropic',
      type: 'anthropic.api-key',
      secret: BOB_KEY,
      sentTo: [host],
    })
    await selectSuperagentAccount(h, BOB, 'managed:anthropic')
    // The turn names the credential Bob's `managed:anthropic` became.
    expect(await send(h, BOB)).toMatchObject({
      accountId: bobKey,
      env: { ANTHROPIC_API_KEY: BOB_KEY },
    })
  })
})

describe('bounded headless session identity', () => {
  it('persists personal ownership, attribution, issue, account fingerprint, and launch route', async () => {
    const h = await harness()
    const sessionId = asSessionId('shipwright:attempt:3:mechanic:0')
    const issueId = asIssueId('issue:shipwright')
    const accountId = asAccountId('native:claude-code:fingerprint-1')
    const createdBy = {
      actor: { kind: 'user' as const, id: firstAdminMemberId() },
      onBehalfOf: firstAdminMemberId(),
    }
    const input = {
      sessionId,
      agentKind: 'claude-code' as const,
      cwd: '/r',
      machineId: h.registry.sessionStore.hostMachine!.id,
      ownerUserId: firstAdminMemberId(),
      createdBy,
      issueId,
      accountId,
      model: 'repair-model',
      effort: 'high',
      requireNoTools: true,
    }

    expect(
      await h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        input,
      ),
    ).toEqual({
      sessionId,
    })
    expect(
      await h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        input,
      ),
    ).toEqual({
      sessionId,
    })
    expect(
      (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (row) => row.sessionId === sessionId,
      ),
    ).toMatchObject({
      createdBy,
      issueId,
      accountId,
      model: 'repair-model',
      effort: 'high',
      headless: true,
    })
    expect(await h.registry.sessionStore.sessions.getSession(sessionId)).toMatchObject({
      ownerUserId: firstAdminMemberId(),
      createdBy,
      issueId,
      accountId,
    })
    const turn = h.registry.modules.sessions.headless.headlessTurn({
      turnId: 'turn:repair',
      sessionId,
      threadId: asThreadId('shipping:order'),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'bounded repair',
      toolPolicy: 'none',
    })
    await h.settle()
    const request = h.turnReqs.at(-1)
    if (!request) throw new Error('repair request was not dispatched')
    // Owner/createdBy/issueId ride the session row (asserted above), not the
    // turn wire; the wire carries the durable account identity.
    expect(request).toMatchObject({
      accountId,
    })
    h.resolveTurn(request, { output: '{}' })
    await expect(turn).resolves.toMatchObject({ ok: true })
    await expect(
      h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        {
          ...input,
          accountId: asAccountId('native:claude-code:different'),
        },
      ),
    ).rejects.toThrow(/mismatched headless session/)
    await expect(
      h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        {
          ...input,
          createdBy: {
            actor: { kind: 'user', id: asUserId('user:different') },
            onBehalfOf: firstAdminMemberId(),
          },
        },
      ),
    ).rejects.toThrow(/mismatched headless session/)
  })

  it('refuses unsupported no-tools sessions before dispatch', async () => {
    const h = await harness()
    await expect(
      h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        {
          ownerUserId: firstAdminMemberId(),
          agentKind: 'codex',
          cwd: '/r',
          requireNoTools: true,
        },
      ),
    ).rejects.toThrow(/cannot enforce a no-tools headless session/)
    await expect(
      h.registry.modules.sessions.headless.createHeadlessSession(
        h.registry.modules.superagentTurnsWriter,
        {
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/r',
          accountId: asAccountId('native:claude-code'),
          requireNoTools: true,
        },
      ),
    ).rejects.toThrow(/exact native account fingerprint/)
    expect(h.turnReqs).toHaveLength(0)
  })

  it('keeps ordinary legacy headless sessions runnable without a bound account', async () => {
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
      },
    )
    const turn = h.registry.modules.sessions.headless.headlessTurn({
      turnId: 'turn:legacy',
      sessionId,
      threadId: asThreadId('legacy'),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'continue',
    })
    await h.settle()
    const request = h.turnReqs.at(-1)
    if (!request) throw new Error('legacy request was not dispatched')
    expect(request.accountId).toBe('')
    h.resolveTurn(request, { output: 'done' })
    await expect(turn).resolves.toMatchObject({ ok: true, output: 'done' })
  })

  it('collects the finished turn through the shared transcriptRead, never runtimeHistory', async () => {
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
      },
    )
    const turn = h.registry.modules.sessions.headless.headlessTurn({
      turnId: 'turn:shared-read',
      sessionId,
      threadId: asThreadId('shared-read'),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'continue',
    })
    await h.settle()
    const request = h.turnReqs.at(-1)
    if (!request) throw new Error('turn request was not dispatched')
    // The Store already holds the just-finished reply when the terminal event
    // lands (no sleep: the fake transcriptRead answers from pendingResults,
    // the way the daemon's Store read answers from disk after the flush).
    h.resolveTurn(request, { output: 'shared answer' })
    await expect(turn).resolves.toMatchObject({ ok: true, output: 'shared answer' })
    expect(h.runtimeHistoryReqs).toEqual([])
  })
})

describe('headless turn refusal surfacing (POD-4409)', () => {
  // The migrated turn path (superagent + shipwright) reports a driver refusal
  // here INSTEAD of the legacy headless port POD-4279 deletes. Neutering the
  // `receipt.outcome === 'refused'` guard must turn every test below red: with
  // the guard gone the refusal is never surfaced and the turn waits out its
  // transport budget instead of reporting the fence.
  const refuseTurn = (
    h: Awaited<ReturnType<typeof harness>>,
    req: TurnReq,
    refusal: { reason: 'invalid_value' | 'not_running' | 'unsupported'; detail?: string },
  ) => {
    const host = h.registry.sessionStore.hostMachine!.id
    void h.registry.gateway.routeDaemonFrame(host, {
      type: 'runtimeSendResult',
      requestId: req.requestId,
      sessionId: req.sessionId as never,
      receipt: { outcome: 'refused', refusal },
    })
    // Poison for the neutered guard: with `if (receipt.outcome === 'refused')`
    // replaced by `if (false)` the turn falls through to the accepted branch
    // and waits for a terminal event that a real refusal never sends — a
    // 610s transport wait (test timeout, not an assertion). Emitting the
    // terminal here makes the mutant resolve ok:true in milliseconds, so the
    // mutation proof fails fast on the assertion below. The correct code has
    // already returned and unsubscribed, so these events are never observed.
    const at = new Date().toISOString()
    const gateway = h.registry.modules.sessions.runtimeGateway
    void (async () => {
      await gateway.record(host, {
        sessionId: req.sessionId as never,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 1, origin: 'system' },
          cursor: { segmentId: 's', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
          provenance: 'live',
          at,
        } as never,
      })
      await gateway.record(host, {
        sessionId: req.sessionId as never,
        event: {
          t: 'turn',
          ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
          cursor: { segmentId: 's', components: { seq: 2 } },
          observerGeneration: 1,
          turnEpoch: 1,
          provenance: 'live',
          at,
        } as never,
      })
    })()
  }

  const startProbeTurn = async (h: Awaited<ReturnType<typeof harness>>, turnId: string) => {
    const { sessionId } = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
      },
    )
    const turn = h.registry.modules.sessions.headless.headlessTurn({
      turnId,
      sessionId,
      threadId: asThreadId('refusal-probe'),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'probe the fence',
    })
    await h.settle()
    const req = h.turnReqs.at(-1)
    if (!req) throw new Error('refusal probe was not dispatched')
    return { turn, req }
  }

  it('surfaces a digest-mismatch refusal as an identity mismatch', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:digest-probe')
    // Exact daemon fence detail (POD-4386): packages/harness/src/driver/families/headless/runtime.ts
    refuseTurn(h, req, { reason: 'invalid_value', detail: 'headless request digest mismatch' })
    const result = await turn
    expect(result).toMatchObject({ ok: false, error: 'headless result identity mismatch' })
    expect(result.retryable).toBeUndefined()
  })

  it('surfaces an account-fingerprint mismatch refusal as an identity mismatch', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:account-probe')
    // Exact daemon fence detail (POD-4392): assertNativeHeadlessAccount, families/headless/runtime.ts
    refuseTurn(h, req, {
      reason: 'invalid_value',
      detail: 'native claude-code account fingerprint changed before launch',
    })
    const result = await turn
    expect(result).toMatchObject({ ok: false, error: 'headless result identity mismatch' })
    expect(result.retryable).toBeUndefined()
  })

  it('passes a not_running refusal through as retryable with its detail', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:not-running-probe')
    refuseTurn(h, req, { reason: 'not_running', detail: 'headless session has ended' })
    await expect(turn).resolves.toMatchObject({
      ok: false,
      error: 'headless session has ended',
      retryable: true,
    })
  })

  it('ends an unverified direct relay as unknown without authorizing a resend', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:unverified-probe')
    await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'runtimeSendResult',
      requestId: req.requestId,
      sessionId: asSessionId(req.sessionId),
      receipt: {
        outcome: 'unverified',
        deliveredAs: 'when-ready',
        verificationWindowMs: 0,
        at: new Date().toISOString(),
      },
    })
    const result = await turn
    expect(result).toMatchObject({ ok: false, deliveryStatus: 'unknown' })
    expect(result.error).toMatch(/delivery could not be proven/i)
    expect(result.retryable).toBeUndefined()
  })

  it('keeps a dropped relay connection unknown because the write may have happened', async () => {
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
      },
    )
    vi.spyOn(h.registry.modules.sessions.runtimeGateway, 'send').mockRejectedValueOnce(
      new Error('connection dropped after dispatch'),
    )
    const result = await h.registry.modules.sessions.headless.headlessTurn({
      turnId: 'turn:dropped-probe',
      sessionId,
      threadId: asThreadId('dropped-probe'),
      agent: 'claude-code',
      cwd: '/r',
      prompt: 'a write with no answer',
    })
    expect(result).toMatchObject({ ok: false, deliveryStatus: 'unknown' })
    expect(result.error).toMatch(/delivery could not be proven/i)
    expect(result.retryable).toBeUndefined()
  })

  it('ends a turn-result timeout as unknown even when the interrupt succeeds', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:timeout-probe')
    vi.useFakeTimers()
    try {
      await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: req.requestId,
        sessionId: asSessionId(req.sessionId),
        receipt: {
          outcome: 'accepted',
          deliveredAs: 'when-ready',
          turnEpoch: 1,
          provenBy: 'protocol-ack',
          at: new Date().toISOString(),
        },
      })
      await vi.advanceTimersByTimeAsync(610_000)
      const result = await turn
      expect(result).toMatchObject({ ok: false, deliveryStatus: 'unknown' })
      expect(result.error).toMatch(/delivery could not be proven/i)
      expect(result.retryable).toBeUndefined()
      expect(await h.interrupts()).toContain(req.sessionId)
    } finally {
      h.sa.dispose()
      vi.useRealTimers()
    }
  })

  it('sendTurn ends an unverified message as unknown and does not dispatch it again', async () => {
    const h = await harness()
    const ended: EventMap['superagent.turnEnded'][] = []
    h.registry.modules.bus.on('superagent.turnEnded', (event) => {
      ended.push(event)
    })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'may already have reached the conversation',
    })
    const req = await h.turnReq(0)
    vi.useFakeTimers()
    try {
      await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: req.requestId,
        sessionId: asSessionId(req.sessionId),
        receipt: {
          outcome: 'unverified',
          deliveredAs: 'when-ready',
          verificationWindowMs: 0,
          at: new Date().toISOString(),
        },
      })
      await vi.advanceTimersByTimeAsync(31_000)
      expect(ended).toEqual([expect.objectContaining({ ok: false, deliveryStatus: 'unknown' })])
      expect(await h.registry.sessionStore.superagent.listPendingTurns()).toEqual([])
      expect(h.turnReqs).toHaveLength(1)
      expect(h.turnAcks).toHaveLength(0)
      const history = await h.sa.history(firstAdminMemberId(), asThreadId('global'))
      expect(history.some((m) => /delivery could not be proven/i.test(m.content))).toBe(true)
      expect(history.some((m) => m.content.startsWith(TURN_FAILED_MARKER))).toBe(false)
      expect(h.activity().at(-1)?.event).toMatchObject({
        kind: 'turn-end',
        error: expect.stringMatching(/delivery could not be proven/i),
      })
    } finally {
      h.sa.dispose()
      vi.useRealTimers()
    }
  })

  it('passes a non-identity refusal through with its detail verbatim', async () => {
    const h = await harness()
    const { turn, req } = await startProbeTurn(h, 'turn:policy-probe')
    // invalid_value WITHOUT a digest/identity/account keyword: not the identity
    // fence, so the driver detail itself is the error (no normalization).
    refuseTurn(h, req, {
      reason: 'invalid_value',
      detail: 'harness codex cannot enforce a no-tools headless turn',
    })
    const result = await turn
    expect(result).toMatchObject({
      ok: false,
      error: 'harness codex cannot enforce a no-tools headless turn',
    })
    expect(result.retryable).toBeUndefined()
  })

  it('sendTurn keeps a genuine pre-write refusal failed', async () => {
    const h = await harness()
    const ended: EventMap['superagent.turnEnded'][] = []
    h.registry.modules.bus.on('superagent.turnEnded', (event) => {
      ended.push(event)
    })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'refuse before writing',
    })
    refuseTurn(h, await h.turnReq(0), {
      reason: 'unsupported',
      detail: 'the harness cannot enforce the requested tool policy',
    })
    await h.settle()

    expect(ended).toHaveLength(1)
    expect(ended[0]).toMatchObject({
      ok: false,
      error: 'the harness cannot enforce the requested tool policy',
    })
    expect(ended[0]?.deliveryStatus).toBeUndefined()
    const history = await h.sa.history(firstAdminMemberId(), asThreadId('global'))
    expect(history.some((m) => m.content.startsWith(TURN_FAILED_MARKER))).toBe(true)
    expect(await h.registry.sessionStore.superagent.listPendingTurns()).toEqual([])
    expect(h.turnReqs).toHaveLength(1)
  })
})

describe('superagent turn reaper uncertainty', () => {
  const REAP_MS = 1_000

  it.each([
    { budget: 'default', timeoutMs: undefined },
    { budget: 'persisted', timeoutMs: 1_000 },
  ])('ends an expired pending turn as unknown with the $budget budget', async ({ timeoutMs }) => {
    const h = await harness()
    h.sa.dispose()
    // A durable row from a previous process has no live result promise here.
    const pending = await h.registry.sessionStore.superagent.putPendingTurn({
      turnId: 'turn:orphaned-reaper',
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      podiumSessionId: asSessionId('orphaned-reaper'),
      firstTurn: true,
      payload: {
        agent: 'claude-code',
        cwd: '/r',
        prompt: 'may already be running',
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    })
    const ended: EventMap['superagent.turnEnded'][] = []
    h.registry.modules.bus.on('superagent.turnEnded', (event) => {
      ended.push(event)
    })
    vi.useFakeTimers()
    const sa = await SuperagentService.create(
      h.registry.modules,
      h.repos,
      h.registry.sessionStore,
      {
        reapIntervalMs: REAP_MS,
      },
    )
    h.registry.adoptSuperagent(sa)
    try {
      const expiry =
        Date.parse(pending.createdAt) +
        (timeoutMs ?? SUPERAGENT_HARNESS_TIMEOUT_MS) +
        TURN_REAP_GRACE_MS
      vi.setSystemTime(expiry - REAP_MS - 1)
      await vi.advanceTimersByTimeAsync(REAP_MS)
      expect(await h.registry.sessionStore.superagent.listPendingTurns()).toEqual([pending])
      expect(ended).toEqual([])
      expect(h.activity()).toEqual([])

      vi.setSystemTime(expiry - REAP_MS)
      await vi.advanceTimersByTimeAsync(REAP_MS)
      expect(ended).toEqual([
        expect.objectContaining({
          threadId: pending.threadId,
          podiumSessionId: pending.podiumSessionId,
          ok: false,
          deliveryStatus: 'unknown',
        }),
      ])
      expect(ended[0]?.harnessErrorKind).toBeUndefined()
      const notice = ended[0]?.error
      expect(notice).toMatch(/outcome is unknown/i)
      expect(notice).toMatch(/may have received.*may still answer/i)
      expect(notice).not.toMatch(/lost|send (?:it )?again|resend|retry/i)
      expect(await sa.history(firstAdminMemberId(), pending.threadId)).toEqual([
        expect.objectContaining({ role: 'assistant', content: notice }),
      ])
      expect(notice).not.toContain(TURN_FAILED_MARKER)
      expect(h.activity().map((m) => m.event)).toEqual([{ kind: 'turn-end', error: notice }])
      expect(await h.registry.sessionStore.superagent.listPendingTurns()).toEqual([])

      // Later ticks neither finish it twice nor replay an unproven send.
      await vi.advanceTimersByTimeAsync(31_000)
      expect(ended).toHaveLength(1)
      expect(h.activity()).toHaveLength(1)
      expect(h.turnReqs).toEqual([])
      expect(h.turnAcks).toEqual([])
    } finally {
      sa.dispose()
      vi.useRealTimers()
    }
  })

  it('leaves an old turn with a live result promise pending', async () => {
    const h = await harness()
    h.sa.dispose()
    const ended: EventMap['superagent.turnEnded'][] = []
    h.registry.modules.bus.on('superagent.turnEnded', (event) => {
      ended.push(event)
    })
    vi.useFakeTimers()
    const sa = await SuperagentService.create(
      h.registry.modules,
      h.repos,
      h.registry.sessionStore,
      {
        reapIntervalMs: REAP_MS,
      },
    )
    h.registry.adoptSuperagent(sa)
    try {
      await sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'still waiting on the harness',
      })
      const pending = (await h.registry.sessionStore.superagent.listPendingTurns())[0]!
      vi.setSystemTime(
        Date.parse(pending.createdAt) + SUPERAGENT_HARNESS_TIMEOUT_MS + TURN_REAP_GRACE_MS,
      )
      await vi.advanceTimersByTimeAsync(REAP_MS)

      expect(await h.registry.sessionStore.superagent.listPendingTurns()).toEqual([pending])
      expect(ended).toEqual([])
      expect(h.activity().some((m) => m.event.kind === 'turn-end')).toBe(false)
      expect(h.turnReqs).toHaveLength(1)
    } finally {
      sa.dispose()
      vi.useRealTimers()
    }
  })
})

describe('global thread priming, clear, and per-turn user focus (#225)', () => {
  it('re-primes with the seed after clear() — a cleared thread starts a fresh harness session', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'one',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1' })
    await h.settle()
    const first = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    expect(first?.harnessSessionId).toBe('h1')
    const oldSessionId = first?.podiumSessionId
    expect(oldSessionId).toBeTruthy()

    await h.sa.clear(firstAdminMemberId(), asThreadId('global'))

    // Binding dropped + old headless row disposed.
    const cleared = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    expect(cleared?.harnessSessionId).toBeUndefined()
    expect(cleared?.podiumSessionId).toBeUndefined()
    expect(
      (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === oldSessionId,
      ),
    ).toBeUndefined()

    // The next turn is a FIRST turn again: new session, no resume, re-primed.
    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'two',
    })
    expect(ack.podiumSessionId).not.toBe(oldSessionId)
    const req = await h.turnReq(1)
    expect(req.resumeValue).toBeUndefined()
    expect(req.prompt).toBe('two')
    expect(req.contextPrompt).toContain('[SUPERAGENT CONTEXT]')
  })

  it('binds the harness session even when the FIRST turn fails — the thread keeps its conversation', async () => {
    const h = await harness()
    const { podiumSessionId } = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    // The harness minted a session, then the turn died (interrupt / tool crash /
    // error_during_execution). The conversation exists on disk.
    h.resolveTurn(await h.turnReq(0), {
      ok: false,
      error: 'claude turn failed: error_during_execution',
      harnessSessionId: 'h1',
    })
    // The failed turn binds the harness session after its own writes, not within one tick.
    await vi.waitFor(async () =>
      expect(
        (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.harnessSessionId,
      ).toBe('h1'),
    )
    // The headless session carries the resume ref, so its transcript binds...
    const meta = (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === podiumSessionId,
    )
    expect(meta?.resume).toMatchObject({
      kind: harnessResumeKind(meta?.agentKind ?? 'codex'),
      value: 'h1',
    })
    // ...and the NEXT turn RESUMES rather than silently starting a new conversation.
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    expect((await h.turnReq(1)).resumeValue).toBe('h1')
    h.resolveTurn(await h.turnReq(1))
    await h.settle()
    // "Open in terminal" is available again (it gates on harnessSessionId).
    await expect(
      h.sa.openInTerminal({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('global') }),
    ).resolves.toBeDefined()
  })

  /**
   * POD-782 INVERTED THIS. `clear` used to REFUSE while a turn was running, so
   * the one state the reset exists for — a turn whose result never came — was
   * the one state it would not act on, and the operator was stranded on a thread
   * they could neither chat with nor reset. Clearing IS "throw away what is
   * happening here", so it now abandons the turn: the pending row goes, the
   * thread stops being in-flight, and a turn-end reopens the composer.
   */
  it('ABANDONS a running turn rather than refusing to clear', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    await expect(h.sa.clear(firstAdminMemberId(), asThreadId('global'))).resolves.toBeUndefined()
    // The thread is usable again immediately — the whole point of the hatch.
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'after the reset',
      }),
    ).resolves.toMatchObject({ queued: false })
  })

  it('clear RELEASES a terminal lock — a locked thread can always be reset', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1' })
    await h.settle()
    const { sessionId } = await h.sa.openInTerminal({
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
    })
    await runStarted(h.registry, sessionId)
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'x',
      }),
    ).rejects.toThrow(/open in a terminal/)

    await h.sa.clear(firstAdminMemberId(), asThreadId('global'))

    const thread = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    expect(thread?.terminalSessionId).toBeUndefined()
    // The PTY session the user opened keeps running — only the binding was dropped.
    expect(
      (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      ),
    ).toBeTruthy()
    // And chatting works again, from a freshly primed session.
    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'back to chat',
    })
    expect(ack.podiumSessionId).toBeTruthy()
    expect((await h.turnReq(1)).prompt).toBe('back to chat')
    expect((await h.turnReq(1)).contextPrompt).toContain('[SUPERAGENT CONTEXT]')
  })

  it('prepends what the user is looking at to EVERY turn, resolving ids server-side', async () => {
    const h = await harness()
    // A real session to focus, and the issue it belongs to.
    const issue = await h.registry.issues.crud.create(
      h.registry.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Fix the thing',
        startNow: false,
      },
    )
    const { sessionId } = await h.registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(h.registry, sessionId)

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'why is this stuck?',
      focus: {
        view: 'workspace',
        worktreePath: '/r',
        issueId: issue.id,
        focusedSessionId: sessionId,
        visibleSessionIds: [sessionId],
      },
    })
    expect((await h.turnReq(0)).prompt).toBe('why is this stuck?')
    const first = (await h.turnReq(0)).contextPrompt ?? ''
    expect(first).toContain('[USER VIEW @')
    expect(first).toContain(`#${issue.seq} "Fix the thing"`)
    expect(first).toContain('Worktree in view: /r')
    expect(first).toContain('Focused pane:')
    // The block sits closest to the user's message.
    expect(first.indexOf('[USER VIEW @')).toBeGreaterThan(first.indexOf('[SUPERAGENT CONTEXT]'))

    // And on LATER turns too — not just the primed first one.
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1' })
    await h.settle()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'and now?',
      focus: { view: 'issues' },
    })
    expect((await h.turnReq(1)).prompt).toBe('and now?')
    const second = (await h.turnReq(1)).contextPrompt ?? ''
    expect(second).toContain('[USER VIEW @')
    expect(second).toContain('Screen: issues')
    expect(second).not.toContain('[SUPERAGENT CONTEXT]') // seed is first-turn only
  })

  it('omits the block entirely when the caller reports no focus (MCP/automation turns)', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    expect((await h.turnReq(0)).prompt).toBe('hi')
    expect((await h.turnReq(0)).contextPrompt).not.toContain('[USER VIEW')
  })
})

describe('sendTurn (headless harness turns)', () => {
  it('cleans up an ordinary durable turn with the resolved harness account', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'ordinary turn',
    })
    const request = await h.turnReq(0)
    // The turn carries the session's resolved harness account (POD-4827): an
    // empty account mints a digest the real daemon refuses as invalid_value,
    // so the fake daemon's acceptance here only means something with an
    // account behind it.
    const meta = (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === request.sessionId,
    )
    expect(meta?.accountId).toMatch(/^native:/)
    expect(request.accountId).toBe(meta?.accountId)

    h.resolveTurn(request, { harnessSessionId: 'ordinary-harness' })
    await h.settle()

    expect(await h.registry.sessionStore.superagent.listPendingTurns()).toHaveLength(0)
    expect(h.turnAcks).toContainEqual({
      type: 'headlessTurnAck',
      sessionId: request.sessionId,
      turnId: request.turnId,
      requestDigest: request.requestDigest,
      accountId: meta?.accountId,
    })
  })

  it('acks before completion, creates the headless session, and dispatches the turn', async () => {
    const h = await harness()
    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hello',
    })
    expect(ack.threadId).toBe('global')
    expect(ack.podiumSessionId).toBeTruthy()
    // The turn was DISPATCHED but not completed — ack came first.
    const req = await h.turnReq(0)
    expect(h.turnReqs).toHaveLength(1)
    // Global thread: machine context stays separate from the human message.
    expect(req.prompt).toBe('hello')
    expect(req.contextPrompt).toContain('[SUPERAGENT CONTEXT]')
    expect(req.contextPrompt).toContain('/r')
    // The launch terms in Podium's words (POD-6858 Task 9), and the old word
    // beside them for a daemon that predates posture.
    expect(req.posture).toEqual(DEFAULT_SESSION_POSTURE)
    expect(req.permissionMode).toBe('auto')
    expect(req.systemPrompt).toContain('superagent')
    expect(req.resumeValue).toBeUndefined() // first turn
    // First-turn sessionUuid is harness-specific (claude premints, codex does
    // not); the contract carries it when the caller mints one.
    // The headless Podium session exists: live, PTY-less, flagged, established
    // via spawn with requestedDriverId headless (settings default frozen on).
    const meta = (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === ack.podiumSessionId,
    )
    expect(meta).toMatchObject({ status: 'live', headless: true, spawnedBy: 'superagent:global' })
    expect(meta?.agentKind).toBeTruthy()
    expect(h.spawns).toHaveLength(1)
    expect(h.spawns[0]).toMatchObject({
      sessionId: ack.podiumSessionId,
      agentKind: meta?.agentKind,
      requestedDriverId: 'headless',
    })
    // The agent is frozen onto the thread row.
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.agentKind,
    ).toBe(meta?.agentKind)
    expect(
      (await h.registry.sessionStore.superagent.listSuperagentThreads(firstAdminMemberId())).find(
        (thread) => thread.id === 'global',
      )?.turnRunning,
    ).toBe(true)
    // The API ack reserves the thread, but this fake daemon has not reported
    // any activity yet. Only the driver's causal state stream owns the phase.
    await expect(
      h.registry.modules.readToolkit.status(ack.podiumSessionId, 'operator'),
    ).resolves.toMatchObject({
      phase: 'idle',
    })
    h.resolveTurn(req, { harnessSessionId: 'h1' })
    await h.settle()
    expect(
      (await h.registry.sessionStore.superagent.listSuperagentThreads(firstAdminMemberId())).find(
        (thread) => thread.id === 'global',
      )?.turnRunning,
    ).toBe(false)
    await expect(
      h.registry.modules.readToolkit.status(ack.podiumSessionId, 'operator'),
    ).resolves.toMatchObject({
      phase: 'idle',
    })
  })

  it('forwards turn events + boundary markers as headlessActivity broadcasts', async () => {
    const h = await harness()
    const { podiumSessionId } = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    const req = await h.turnReq(0)
    await h.registry.modules.sessions.runtimeGateway.record(
      h.registry.sessionStore.hostMachine!.id,
      {
        sessionId: podiumSessionId as never,
        event: {
          t: 'item',
          item: {
            kind: 'partial',
            item: {
              id: `headless:${req.turnId}:text`,
              role: 'assistant',
              text: 'thinking…',
              ts: new Date().toISOString(),
            },
          },
          cursor: { segmentId: 's', components: { seq: 99 } },
          observerGeneration: 1,
          turnEpoch: 1,
          provenance: 'live',
          at: new Date().toISOString(),
        } as never,
      },
    )
    h.resolveTurn(req, { harnessSessionId: 'h1' })
    await h.settle()
    const events = h.activity().map((m) => m.event)
    expect(events[0]).toEqual({ kind: 'turn-start' })
    expect(events).toContainEqual({ kind: 'partial-text', text: 'thinking…', itemHint: 'text' })
    expect(events.at(-1)).toEqual({ kind: 'turn-end' })
    expect(h.activity().every((m) => m.sessionId === podiumSessionId)).toBe(true)
  })

  it('persists the harness session id as the resume value after the first turn', async () => {
    const h = await harness()
    const { podiumSessionId } = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'harness-1' })
    await h.settle()
    // Thread row carries the harness session id…
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.harnessSessionId,
    ).toBe('harness-1')
    // …and the session's resume ref uses the same per-kind convention PTY rows use.
    const meta = (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === podiumSessionId,
    )
    const kind = harnessResumeKind(meta?.agentKind ?? 'codex')
    expect(meta?.resume).toEqual({ kind, value: 'harness-1' })
    // Persisted (survives a reload).
    const row = (await h.registry.sessionStore.sessions.loadSessions()).find(
      (r) => r.id === podiumSessionId,
    )
    expect(row).toMatchObject({ resumeKind: kind, resumeValue: 'harness-1' })
    // The second turn resumes — same session, resumeValue set, no new uuid.
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    const second = await h.turnReq(1)
    expect(second.sessionId).toBe(podiumSessionId)
    expect(second.resumeValue).toBe('harness-1')
    expect(second.sessionUuid).toBeUndefined()
  })

  it('reasserts the normal budget on a resumed Claude thread after an expanded turn', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'Give me a detailed walkthrough.',
    })
    const first = await h.turnReq(0)
    expect(first.systemPrompt).toContain('EXPANDED:')
    h.resolveTurn(first, { harnessSessionId: 'claude-thread-1' })
    await h.settle()

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'Why?',
    })
    const resumed = await h.turnReq(1)
    expect(resumed.resumeValue).toBe('claude-thread-1')
    expect(resumed.systemPrompt).toContain(
      'NORMAL: HARD LIMIT ' + NORMAL_RESPONSE_WORD_LIMIT + ' words',
    )
    expect(resumed.systemPrompt).not.toContain('EXPANDED:')
  })

  /**
   * POD-782 INVERTED THIS TOO. A second send used to be REJECTED with "a turn is
   * already running" — the superagent was the one surface in the product where
   * typing a second thought lost it, and it has the longest turns in the
   * product, which is exactly when a person types again. It is now queued
   * durably and drained in arrival order when the running turn ends.
   *
   * ONE TURN AT A TIME IS UNCHANGED and is the invariant this asserts: the
   * queued message must NOT reach the daemon while the first turn is live (two
   * writers on one harness session), and must reach it — with its own text, in
   * order — the moment the first one finishes.
   */
  it('QUEUES a second send while a turn is running, and drains it in order', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'one',
    })
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'two',
      }),
    ).resolves.toMatchObject({ queued: true })
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'three',
      }),
    ).resolves.toMatchObject({ queued: true })
    // Still exactly ONE turn in flight — the queue is not a second writer.
    const first = await h.turnReq(0)
    expect(h.turnReqs).toHaveLength(1)

    h.resolveTurn(first, { harnessSessionId: 'h1' })
    await h.settle()
    // The drain took the OLDEST waiting message, not the newest.
    const second = await h.turnReq(1)
    expect(h.turnReqs).toHaveLength(2)
    expect(second.prompt).toBe('two')

    h.resolveTurn(second, { harnessSessionId: 'h1' })
    await h.settle()
    const third = await h.turnReq(2)
    expect(h.turnReqs).toHaveLength(3)
    expect(third.prompt).toBe('three')
  })

  it('a failed turn records a persisted notice, broadcasts the error, and unlocks', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { ok: false, error: 'claude: command not found' })
    await h.settle()
    // Honest, persisted failure — no silent fallback to the buffered path. The
    // raw harness stderr is interpreted into a user-facing message (POD-1021):
    // "command not found" → a "CLI couldn't be launched" notice.
    const notice = (await h.sa.history(firstAdminMemberId(), asThreadId('global'))).find((m) =>
      m.content.startsWith(TURN_FAILED_MARKER),
    )
    expect(notice?.content).toMatch(/CLI couldn't be launched/)
    const last = h
      .activity()
      .map((m) => m.event)
      .at(-1)
    expect(last).toMatchObject({ kind: 'turn-end' })
    expect((last as { error?: string }).error).toMatch(/CLI couldn't be launched/)
    // No harness session was learned; the next send is a fresh first turn again.
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.harnessSessionId,
    ).toBeUndefined()
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'retry',
      }),
    ).resolves.toBeTruthy()
  })

  it('keeps legacy buffered history readable; successful turns add nothing to it', async () => {
    const h = await harness()
    const store = h.registry.sessionStore
    await store.superagent.appendSuperagentMessage(asThreadId('global'), {
      role: 'user',
      content: 'old question',
    })
    await store.superagent.appendSuperagentMessage(asThreadId('global'), {
      role: 'assistant',
      content: 'old answer',
    })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'new turn',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1', output: 'new answer' })
    await h.settle()
    // The transcript is the truth for new turns — superagent_messages is frozen.
    expect(
      (await h.sa.history(firstAdminMemberId(), asThreadId('global'))).map((m) => m.content),
    ).toEqual(['old question', 'old answer'])
  })

  it('rejects an unknown thread', async () => {
    const h = await harness()
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('btw_nope'),
        text: 'x',
      }),
    ).rejects.toThrow(/unknown thread/)
  })

  it('mints the digest an older daemon recomputes after it strips posture (POD-6858)', async () => {
    // A daemon that predates posture parses the frame without it and
    // recomputes the digest over the fields it knows, the old
    // permissionMode and allowedTools among them.
    const h = await harness()
    await h.sa.setMcpEndpoint('http://127.0.0.1:1878/mcp', 'route-tok', ['issue_list'])
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    // The turn is sent once its credential resolves (credential management §9).
    const { posture, ...old } = (await h.turnReq(0)).frame as Record<string, unknown> & {
      text: string
      turnId: string
      sessionId: string
      accountId: string
      requestDigest: string
    }
    expect(posture).toEqual(DEFAULT_SESSION_POSTURE)
    const pick = (key: string) => (old[key] !== undefined ? { [key]: old[key] } : {})
    const recomputed = createHash('sha256')
      .update(
        canonicalHeadlessContractFacts({
          prompt: old.text,
          ...pick('model'),
          ...pick('effort'),
          ...pick('allowedTools'),
          ...pick('permissionMode'),
          ...pick('toolPolicy'),
          ...pick('mcpConfig'),
          ...pick('resumeValue'),
          ...pick('sessionUuid'),
          ...pick('structuredPermissions'),
          ...pick('contextPrompt'),
          ...pick('systemPrompt'),
          ...pick('timeoutMs'),
          turnId: old.turnId,
          sessionId: old.sessionId,
          accountId: old.accountId,
        }),
      )
      .digest('hex')
    expect(old.permissionMode).toBe('auto')
    expect(old.allowedTools).toContain('mcp__podium__issue_list')
    expect(recomputed).toBe(old.requestDigest)
  })

  it('mounts MCP config + allowedTools for MCP-capable agents when the endpoint is up', async () => {
    const h = await harness()
    await h.sa.setMcpEndpoint('http://127.0.0.1:1878/mcp', 'route-tok', [
      'list_sessions',
      'issue_list',
    ])
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    const req = await h.turnReq(0)
    expect(req.allowedTools).toContain('mcp__podium__issue_list')
    const cfg = JSON.parse(req.mcpConfig ?? '{}') as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>
    }
    expect(cfg.mcpServers.podium?.url).toBe('http://127.0.0.1:1878/mcp')
    expect(cfg.mcpServers.podium?.headers['x-podium-mcp-token']).toBe('route-tok')
    expect(
      h.sa.threadForMcpToken(cfg.mcpServers.podium?.headers['x-podium-mcp-thread'] ?? ''),
    ).toBe('global')
  })
})

describe('conciergeTurn / startBtwTurn (thread creation on the headless path)', () => {
  it('first concierge turn prepends the tracker seed; re-entry prepends the event delta', async () => {
    const h = await harness()
    await h.registry.issues.crud.create(h.registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    const a = await h.sa.conciergeTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      repoPath: '/r',
      text: 'status?',
    })
    expect(a.isNew).toBe(true)
    const first = await h.turnReq(0)
    expect(first.prompt).toBe('status?')
    expect(first.contextPrompt).toContain('[CONCIERGE CONTEXT]')
    expect(first.contextPrompt).toContain('Fix login')
    expect(first.systemPrompt).toContain('concierge for /r')
    expect(first.cwd).toBe('/r')
    h.resolveTurn(first, { harnessSessionId: 'hc1' })
    await h.settle()
    // New tracker activity → the next turn carries a delta, not a re-seed.
    await h.registry.issues.crud.create(h.registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'New work',
      startNow: false,
    })
    const b = await h.sa.conciergeTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      repoPath: '/r',
      text: 'what changed?',
    })
    expect(b.isNew).toBe(false)
    expect(b.threadId).toBe(a.threadId)
    const second = await h.turnReq(1)
    expect(second.resumeValue).toBe('hc1')
    expect(second.prompt).toBe('what changed?')
    expect(second.contextPrompt).toContain('[CONCIERGE UPDATE')
    expect(second.contextPrompt).toContain('created "New work"')
    expect(second.contextPrompt).not.toContain('[CONCIERGE CONTEXT]')
    // No gap → no delta block on the third turn.
    h.resolveTurn(second)
    await h.settle()
    await h.sa.conciergeTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      repoPath: '/r',
      text: 'and now?',
    })
    expect((await h.turnReq(2)).prompt).toBe('and now?')
    expect((await h.turnReq(2)).contextPrompt).toBeUndefined()
  })

  it('rejects an unregistered repo without minting a thread', async () => {
    const h = await harness()
    await expect(
      h.sa.conciergeTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        repoPath: '/typo',
        text: 'hi',
      }),
    ).rejects.toThrow(/unknown repo/)
    expect(
      (await h.registry.sessionStore.superagent.listSuperagentThreads(firstAdminMemberId())).filter(
        (t) => t.kind === 'concierge',
      ),
    ).toHaveLength(0)
  })

  it('startBtwTurn ensures the thread; the first send seeds from the origin transcript', async () => {
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(h.registry, sessionId)
    const res = await h.sa.startBtwTurn({ ownerUserId: firstAdminMemberId(), sessionId })
    expect(res).toEqual({ threadId: `btw_${sessionId}`, isNew: true })
    expect(await h.sa.startBtwTurn({ ownerUserId: firstAdminMemberId(), sessionId })).toEqual({
      threadId: `btw_${sessionId}`,
      isNew: false,
    })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: res.threadId,
      text: 'what is this session doing?',
    })
    const req = await h.turnReq(0)
    expect(req.prompt).toBe('what is this session doing?')
    expect(req.contextPrompt).toContain('[BTW CONTEXT]')
    expect(req.contextPrompt).toContain(sessionId)
    // Origin session's cwd rides the headless spawn, not the turn.
    const spawn = h.spawns.find((s) => s.sessionId === req.sessionId)
    expect(spawn?.cwd).toBe('/w')
  })

  it('attaches a session to a GLOBAL turn — the btw digest without the btw thread', async () => {
    // POD-1069: what "Ask superagent (BTW)" does now. The web pane binds the one
    // global thread (POD-782), so pointing it at `btw_<sessionId>` left it
    // rendering a thread with no headless session — blank, composer-less, and
    // stuck there until a reload. The digest rides the turn instead.
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(h.registry, sessionId)

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'what is this session doing?',
      attachSessionId: sessionId,
    })

    const req = await h.turnReq(0)
    expect(req.prompt).toBe('what is this session doing?')
    expect(req.contextPrompt).toContain('[BTW CONTEXT]')
    expect(req.contextPrompt).toContain(sessionId)
    // NO SECOND THREAD. The old action minted one per session; a thread nothing
    // renders is the whole defect, so this path must not create one.
    expect(
      (await h.registry.sessionStore.superagent.listSuperagentThreads(firstAdminMemberId())).filter(
        (t) => t.kind === 'btw',
      ),
    ).toHaveLength(0)
    // The turn still runs where the GLOBAL thread runs — an attachment is
    // context, not a change of machine or checkout.
    const spawn = h.spawns.find((s) => s.sessionId === req.sessionId)
    expect(spawn?.cwd).not.toBe('/w')
  })

  it('carries the attachment across the queue, so a turn that waits keeps its context', async () => {
    // The attachment is a column on the queued input, not an in-memory side map:
    // a second send lands behind a running turn and may only reach the harness
    // after a restart. Losing the session there would silently turn the
    // operator's question about a specific session into a general one.
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(h.registry, sessionId)

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'first',
    })
    const second = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'and about this one?',
      attachSessionId: sessionId,
    })
    expect(second.queued).toBe(true)

    const queued = (
      await h.registry.sessionStore.superagent.listQueuedInputs(asThreadId('global'))
    ).find((row) => row.text === 'and about this one?')
    expect(queued?.attachSessionId).toBe(sessionId)
  })
})

describe('openInTerminal + one-writer lock', () => {
  async function threadWithHarnessSession() {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1' })
    await h.settle()
    return h
  }

  it('opens a normal PTY session with the per-agent resume ref and locks the thread', async () => {
    const h = await threadWithHarnessSession()
    const { sessionId } = await h.sa.openInTerminal({
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
    })
    await runStarted(h.registry, sessionId)
    // A REAL spawn went to the daemon, carrying the harness resume ref.
    // (Plus the headless establishment spawn from the first turn.)
    expect(h.spawns).toHaveLength(2)
    const pty = h.spawns.find((s) => s.sessionId === sessionId)
    expect(pty).toMatchObject({
      sessionId,
      resume: { kind: harnessResumeKind(pty?.agentKind ?? 'codex'), value: 'h1' },
    })
    const meta = (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(meta?.headless).toBeUndefined() // a normal PTY session
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.terminalSessionId,
    ).toBe(sessionId)
    // One writer: sendTurn refuses while the terminal session is alive.
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'x',
      }),
    ).rejects.toThrow(/open in a terminal/)
    // The lock clears lazily once the terminal session is gone.
    await h.registry.modules.sessions.killSession(h.registry.modules.sessions.serverWriter, {
      sessionId,
    })
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'x',
      }),
    ).resolves.toBeTruthy()
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.terminalSessionId,
    ).toBeUndefined()
  })

  it('refuses before a harness session exists and while a turn is running', async () => {
    const h = await harness()
    await expect(
      h.sa.openInTerminal({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('global') }),
    ).rejects.toThrow(/no harness session/)
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    await expect(
      h.sa.openInTerminal({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('global') }),
    ).rejects.toThrow(/turn is running/)
  })

  it('interruptTurn routes to the headless session', async () => {
    const h = await harness()
    const { podiumSessionId } = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    await h.sa.interruptTurn({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('global') })
    expect(await h.interrupts()).toEqual([podiumSessionId])
    await expect(
      h.sa.interruptTurn({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('btw_none') }),
    ).rejects.toThrow(/unknown thread/)
  })
})

describe('boot reconciliation for headless sessions', () => {
  it('persists raw input before async context preparation and resumes it after restart', async () => {
    const h = await harness()
    const stalled = h.sa as unknown as {
      composeContext: () => Promise<undefined>
    }
    let preparationStarted!: () => void
    const preparing = new Promise<void>((resolve) => {
      preparationStarted = resolve
    })
    stalled.composeContext = () => {
      preparationStarted()
      return new Promise(() => {})
    }

    void h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'accepted before preparation',
      focus: { view: 'issues' },
    })
    await preparing
    expect(await h.registry.sessionStore.superagent.listQueuedInputs()).toMatchObject([
      {
        threadId: asThreadId('global'),
        text: 'accepted before preparation',
        focus: { view: 'issues' },
      },
    ])
    expect(await h.registry.sessionStore.superagent.listPendingTurns()).toHaveLength(0)

    const store = h.registry.sessionStore
    const reborn = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reborn)
    const replayed: TurnReq[] = []
    await attachHostDaemon(reborn, (message) => {
      // POD-4393 (9b1c0e65a/2824b653b): turns ride the driver-contract relay
      // (runtimeSendRequest), not the retired headlessTurnRequest — the same
      // capture the passing sibling below already uses.
      if (message.type === 'runtimeSendRequest' || message.type === 'runtimeDurableSendRequest') {
        replayed.push({
          requestId: message.requestId,
          turnId: message.turnId,
          sessionId: message.sessionId,
          accountId: (message.accountId ?? '') as AccountId,
          requestDigest: message.requestDigest ?? '0'.repeat(64),
          prompt: message.text,
          ...(message.contextPrompt ? { contextPrompt: message.contextPrompt } : {}),
          ...(message.systemPrompt ? { systemPrompt: message.systemPrompt } : {}),
          ...(message.model ? { model: message.model } : {}),
          ...(message.effort ? { effort: message.effort } : {}),
        })
      }
    })
    await reportInventory(reborn)
    const repos = new RepoRegistry(reborn, store)
    const superagent = await SuperagentService.create(reborn.modules, repos, store)
    await superagent.setMcpEndpoint('http://127.0.0.1:1878/mcp', 'fresh-token')
    await new Promise((resolve) => setTimeout(resolve))

    expect(await store.superagent.listQueuedInputs()).toHaveLength(0)
    expect(await store.superagent.listPendingTurns()).toHaveLength(1)
    expect(replayed).toHaveLength(1)
    expect(replayed[0]).toMatchObject({
      prompt: 'accepted before preparation',
      contextPrompt: expect.stringContaining('[USER VIEW @'),
    })
  })

  it('a prompt-box connector pick on a queued turn survives process restart', async () => {
    const h = await harness()
    const stalled = h.sa as unknown as {
      composeContext: () => Promise<undefined>
    }
    let preparationStarted!: () => void
    const preparing = new Promise<void>((resolve) => {
      preparationStarted = resolve
    })
    stalled.composeContext = () => {
      preparationStarted()
      return new Promise(() => {})
    }

    void h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'run on grok',
      agentKind: 'grok',
      model: 'grok-4.5',
    })
    await preparing
    expect((await h.registry.sessionStore.superagent.listQueuedInputs())[0]?.agentKind).toBe('grok')

    const store = h.registry.sessionStore
    const reborn = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reborn)
    const replayed: TurnReq[] = []
    await attachHostDaemon(reborn, (message) => {
      // Same contract-relay capture as the test above (POD-4393): the wire
      // carries model/prompt but not the harness identity, so agent/model
      // survival is read off the durable pending payload below.
      if (message.type === 'runtimeSendRequest' || message.type === 'runtimeDurableSendRequest') {
        replayed.push({
          requestId: message.requestId,
          turnId: message.turnId,
          sessionId: message.sessionId,
          accountId: (message.accountId ?? '') as AccountId,
          requestDigest: message.requestDigest ?? '0'.repeat(64),
          prompt: message.text,
          ...(message.contextPrompt ? { contextPrompt: message.contextPrompt } : {}),
          ...(message.systemPrompt ? { systemPrompt: message.systemPrompt } : {}),
          ...(message.model ? { model: message.model } : {}),
          ...(message.effort ? { effort: message.effort } : {}),
        })
      }
    })
    await reportInventory(reborn)
    const repos = new RepoRegistry(reborn, store)
    const superagent = await SuperagentService.create(reborn.modules, repos, store)
    await superagent.setMcpEndpoint('http://127.0.0.1:1878/mcp', 'fresh-token')
    await new Promise((resolve) => setTimeout(resolve))

    expect(replayed).toHaveLength(1)
    expect(replayed[0]).toMatchObject({
      model: 'grok-4.5',
      prompt: 'run on grok',
    })
    expect(await store.superagent.listPendingTurns()).toHaveLength(1)
    expect((await store.superagent.listPendingTurns())[0]?.payload).toMatchObject({
      agent: 'grok',
      model: 'grok-4.5',
      prompt: 'run on grok',
    })
  })

  it('replays an accepted in-flight message with the same turn id after a server restart', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'survive restart',
    })
    const original = await h.turnReq(0)
    expect(await h.registry.sessionStore.superagent.listPendingTurns()).toHaveLength(1)
    // The running turn is synced status on the thread's record (POD-6675).
    const running = async () =>
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.turnRunning
    expect(await running()).toBe(true)

    const store = h.registry.sessionStore
    const reborn = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reborn)
    // A restart mid-turn keeps it: the pending row says the turn is still out.
    expect(await running()).toBe(true)
    const replayed: TurnReq[] = []
    const acknowledgements: TurnAck[] = []
    const rebornEpochs = new Map<string, number>()
    const rebornPending = new Map<string, { harnessSessionId?: string; output?: string }>()
    await attachHostDaemon(reborn, (message) => {
      if (message.type === 'runtimeSendRequest' || message.type === 'runtimeDurableSendRequest') {
        const epoch = (rebornEpochs.get(message.sessionId) ?? 0) + 1
        rebornEpochs.set(message.sessionId, epoch)
        replayed.push({
          requestId: message.requestId,
          turnId: message.turnId,
          sessionId: message.sessionId,
          accountId: (message.accountId ?? '') as AccountId,
          requestDigest: message.requestDigest ?? '0'.repeat(64),
          prompt: message.text,
          ...(message.contextPrompt ? { contextPrompt: message.contextPrompt } : {}),
          ...(message.systemPrompt ? { systemPrompt: message.systemPrompt } : {}),
        })
        return
      }
      if (message.type === 'headlessTurnAck') acknowledgements.push(message)
      if (message.type === 'runtimeHistoryRequest') {
        queueMicrotask(() =>
          reborn.gateway.routeDaemonFrame(reborn.sessionStore.hostMachine!.id, {
            type: 'runtimeHistoryResult',
            requestId: message.requestId,
            sessionId: message.sessionId,
            result: { reason: 'not_running' },
          }),
        )
        return
      }
      if (message.type === 'transcriptRead') {
        const pending = rebornPending.get(message.sessionId)
        queueMicrotask(() =>
          reborn.gateway.routeDaemonFrame(reborn.sessionStore.hostMachine!.id, {
            type: 'transcriptReadResult',
            requestId: message.requestId,
            sessionId: message.sessionId,
            items: pending?.output
              ? [
                  {
                    id: 'item-1',
                    role: 'assistant',
                    text: pending.output,
                    ts: new Date().toISOString(),
                  },
                ]
              : [],
            hasMore: false,
          }),
        )
        return
      }
      if (message.type === 'runtimeSnapshotRequest') {
        const pending = rebornPending.get(message.sessionId)
        queueMicrotask(() =>
          reborn.gateway.routeDaemonFrame(reborn.sessionStore.hostMachine!.id, {
            type: 'runtimeSnapshotResult',
            requestId: message.requestId,
            sessionId: message.sessionId,
            result: {
              snapshot: {
                binding: {
                  sessionId: message.sessionId,
                  driver: 'headless',
                  family: 'server',
                  harness: 'codex',
                  workdir: '/r',
                  resume: pending?.harnessSessionId
                    ? { kind: 'headless-session', value: pending.harnessSessionId }
                    : null,
                  process: { key: 'test' },
                  bindingVersion: 1,
                },
                state: {},
                cursor: { segmentId: 's', components: {} },
                observerGeneration: 1,
                turnEpoch: rebornEpochs.get(message.sessionId) ?? 1,
                interactions: [],
                at: new Date().toISOString(),
              },
            },
          }),
        )
        return
      }
    })
    await reportInventory(reborn)
    const repos = new RepoRegistry(reborn, store)
    const superagent = await SuperagentService.create(reborn.modules, repos, store)
    await superagent.setMcpEndpoint('http://127.0.0.1:1878/mcp', 'fresh-token')
    await new Promise((resolve) => setTimeout(resolve))

    expect(replayed).toHaveLength(1)
    const replay = replayed[0]
    if (!replay) throw new Error('pending turn was not replayed')
    expect(replay).toMatchObject({
      turnId: original.turnId,
      sessionId: original.sessionId,
      prompt: 'survive restart',
    })
    expect(replay.contextPrompt).toContain('[SUPERAGENT CONTEXT]')

    // Same turnId replayed after restart (no rerun identity fork).
    rebornPending.set(replay.sessionId, { harnessSessionId: 'recovered-harness', output: 'done' })
    const epoch = rebornEpochs.get(replay.sessionId) ?? 1
    await reborn.gateway.routeDaemonFrame(reborn.sessionStore.hostMachine!.id, {
      type: 'runtimeSendResult',
      requestId: replay.requestId,
      sessionId: replay.sessionId as never,
      receipt: {
        outcome: 'accepted',
        turnEpoch: epoch,
        deliveredAs: 'when-ready',
        provenBy: 'protocol-ack',
        at: new Date().toISOString(),
      },
    })
    const at = new Date().toISOString()
    const gateway = reborn.modules.sessions.runtimeGateway
    const host = reborn.sessionStore.hostMachine!.id
    await gateway.record(host, {
      sessionId: replay.sessionId as never,
      event: {
        t: 'turn',
        ev: { ev: 'started', turnEpoch: epoch, origin: 'system' },
        cursor: { segmentId: 's', components: { seq: 1 } },
        observerGeneration: 1,
        turnEpoch: epoch,
        provenance: 'live',
        at,
      } as never,
    })
    await gateway.record(host, {
      sessionId: replay.sessionId as never,
      event: {
        t: 'turn',
        ev: { ev: 'completed', turnEpoch: epoch, verdict: 'done' },
        cursor: { segmentId: 's', components: { seq: 2 } },
        observerGeneration: 1,
        turnEpoch: epoch,
        provenance: 'live',
        at,
      } as never,
    })
    await new Promise((resolve) => setTimeout(resolve))

    expect(await store.superagent.listPendingTurns()).toHaveLength(0)
    // The replayed turn ended: the record says so, on every device.
    expect(await running()).toBe(false)
    expect(acknowledgements).toContainEqual({
      type: 'headlessTurnAck',
      turnId: original.turnId,
      sessionId: original.sessionId,
      accountId: replay.accountId,
      requestDigest: replay.requestDigest,
    })
    await expect(
      superagent.sendTurn(reborn.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'next message',
      }),
    ).resolves.toBeTruthy()
  })

  it('stays live across a restart and rebinds tails via headlessBind (no reattach probe)', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'h1' })
    await h.settle()
    const sessionId = (await h.registry.sessionStore.superagent.getSuperagentThread('global'))
      ?.podiumSessionId
    // "Restart": a fresh registry over the same store.
    const store = h.registry.sessionStore
    const reborn = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reborn)
    const binds: BindReq[] = []
    const reattaches: string[] = []
    await attachHostDaemon(reborn, (m) => {
      if (m.type === 'reattach' && m.requestedDriverId === 'headless') {
        binds.push({ ...m, resumeValue: m.resume?.value } as BindReq)
        return
      }
      if (m.type === 'reattach') reattaches.push(m.sessionId)
    })
    await new Promise((r) => setTimeout(r))
    const meta = (await reborn.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    // Not demoted to reconnecting/exited — headless sessions have no PTY to probe.
    expect(meta?.status).toBe('live')
    expect(meta?.headless).toBe(true)
    expect(reattaches).not.toContain(sessionId)
    expect(binds).toHaveLength(1)
    expect(binds[0]).toMatchObject({
      sessionId,
      resumeValue: 'h1',
    })
  })
})

describe('harness switch + effort (#199)', () => {
  const setSuperagentHarness = async (
    h: Awaited<ReturnType<typeof harness>>,
    patch: { harness?: HarnessAgent; model?: string; effort?: string },
  ) => {
    const cur = await h.registry.sessionStore.settings.getSettings()
    const harness = patch.harness ?? 'claude-code'
    await h.registry.sessionStore.settings.setSettings({
      ...cur,
      roles: {
        ...cur.roles,
        superagent: {
          ...cur.roles.superagent,
          accountId: nativeAccountId(harness),
          harness,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        },
      },
    })
  }

  it('switches the harness when the setting changes, starting a fresh session', async () => {
    const h = await harness()
    // First turn freezes claude-code (explicit pick, not settings default)
    // and learns a harness session id.
    const first = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      agentKind: 'claude-code',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    expect((await h.turnReq(0)).agent).toBeTruthy()

    // User picks a different harness in settings.
    await setSuperagentHarness(h, { harness: 'codex' })
    const second = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'still there?',
    })

    const req = await h.turnReq(1)
    expect(req.agent).toBe('codex') // switched
    expect(req.resumeValue).toBeUndefined() // fresh session, not resuming claude-1
    expect(second.podiumSessionId).not.toBe(first.podiumSessionId) // new headless row
    // The thread is re-bound to the new harness.
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.agentKind,
    ).toBe('codex')
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.harnessSessionId,
    ).toBeFalsy()
  })

  it('does not switch when the setting is unchanged (resumes)', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    expect((await h.turnReq(1)).agent).toBe((await h.turnReq(0)).agent)
    expect((await h.turnReq(1)).resumeValue).toBe('claude-1') // same session
  })

  it('restartThread resets the harness session so the next turn is fresh', async () => {
    const h = await harness()
    const first = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      agentKind: 'claude-code',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    await h.sa.restartThread({ ownerUserId: firstAdminMemberId(), threadId: asThreadId('global') })
    const row = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    expect(row?.harnessSessionId).toBeFalsy()
    expect(row?.podiumSessionId).toBeFalsy()
    expect(row?.agentKind).toBe('claude-code') // agent kept, only the session reset
    const second = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    expect(second.podiumSessionId).not.toBe(first.podiumSessionId) // fresh session
    expect((await h.turnReq(1)).resumeValue).toBeUndefined()
  })

  it('plumbs harnessEffort into the turn request; auto sends none', async () => {
    const h = await harness()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      effort: 'high',
    })
    expect((await h.turnReq(0)).effort).toBe('high')

    const h2 = await harness()
    // A fresh install's superagent role is seeded to a picked harness
    // (0f3b49482: codex/gpt-5.6-luna/max), so an unpinned role no longer reads
    // 'auto' and an auto input would follow the role to 'max'. Pin the whole
    // backend (harness + model + effort) to isolate this test's unit — input
    // filtering — from the seeding policy, which superagent-default.test.ts
    // already pins. All four leaves matter: the seeder only skips a backend
    // with opinions, so a model/effort-only pin still races it.
    await setSuperagentHarness(h2, { harness: 'claude-code', model: 'auto', effort: 'auto' })
    await h2.registry.sessionStore.settings.applyPreferencePatch(
      firstAdminMemberId(),
      { 'roles.superagent.model': 'auto', 'roles.superagent.effort': 'auto' },
      new Date().toISOString(),
    )
    await h2.sa.sendTurn(h2.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      effort: 'auto',
    })
    expect((await h2.turnReq(0)).effort).toBeUndefined()
  })

  it('switches harness from a prompt-box agentKind without a settings change', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    expect((await h.turnReq(0)).agent).toBeTruthy()

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'now grok',
      agentKind: 'grok',
      model: 'grok-4.5',
    })
    const req = await h.turnReq(1)
    expect(req.agent).toBe('grok')
    expect(req.model).toBe('grok-4.5')
    expect(req.resumeValue).toBeUndefined()
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.agentKind,
    ).toBe('grok')
  })

  it('Auto after an explicit pick returns the thread to the settings harness', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      agentKind: 'grok',
      model: 'grok-4.5',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'grok-1' })
    await h.settle()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'back to default',
      model: 'auto',
    })
    // Back to the settings harness (a fresh session, not resuming grok-1).
    expect((await h.turnReq(1)).agent).toBeTruthy()
    expect((await h.turnReq(1)).agent).not.toBe('grok')
    expect((await h.turnReq(1)).resumeValue).toBeUndefined()
  })

  it('drains a queued connector pick onto a fresh harness session', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'one',
    })
    await expect(
      h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
        ownerUserId: firstAdminMemberId(),
        threadId: asThreadId('global'),
        text: 'two on grok',
        agentKind: 'grok',
        model: 'grok-4.5',
      }),
    ).resolves.toMatchObject({ queued: true })
    expect(
      (await h.registry.sessionStore.superagent.listQueuedInputs(asThreadId('global')))[0]
        ?.agentKind,
    ).toBe('grok')
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    expect((await h.turnReq(1)).agent).toBe('grok')
    expect((await h.turnReq(1)).model).toBe('grok-4.5')
    expect((await h.turnReq(1)).resumeValue).toBeUndefined()
  })

  it('keeps a model override on its frozen harness when settings later change', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      model: 'opus',
    })
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()
    // The thread's own choice is the owner's edit of its record (POD-6675):
    // records.superagentThread.edit writes the model through this store call.
    await h.registry.sessionStore.superagent.updateSuperagentThreadBinding('global', {
      model: 'opus',
    })
    await setSuperagentHarness(h, { harness: 'codex' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    // Frozen on the first harness despite the settings change.
    expect((await h.turnReq(1)).agent).toBe((await h.turnReq(0)).agent)
    expect((await h.turnReq(1)).resumeValue).toBe('claude-1')
    expect((await h.turnReq(1)).model).toBe('opus')
  })

  it('a send’s model and effort run its own turn and are never written to the thread (POD-6675)', async () => {
    const h = await harness()
    await setSuperagentHarness(h, { harness: 'claude-code' })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      model: 'opus',
      effort: 'high',
    })
    expect(await h.turnReq(0)).toMatchObject({ model: 'opus', effort: 'high' })
    // One writer for the thread's spec fields: the owner's generic edit.
    const thread = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    expect(thread?.model).toBeUndefined()
    expect(thread?.effort).toBeUndefined()
    h.resolveTurn(await h.turnReq(0), { harnessSessionId: 'claude-1' })
    await h.settle()

    // The thread's own choice (the edit) runs the next turn that carries none,
    // and `auto` on a send follows the role for that turn whatever it holds.
    await h.registry.sessionStore.superagent.updateSuperagentThreadBinding('global', {
      model: 'sonnet',
    })
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'again',
    })
    expect((await h.turnReq(1)).model).toBe('sonnet')
    h.resolveTurn(await h.turnReq(1), { harnessSessionId: 'claude-1' })
    await h.settle()
    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'role please',
      model: 'auto',
    })
    expect((await h.turnReq(2)).model).not.toBe('sonnet')
    expect((await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.model).toBe(
      'sonnet',
    )
  })

  it('uses a native Codex superagent model even when coding uses another harness', async () => {
    const h = await harness()
    const current = await h.registry.sessionStore.settings.getSettings()
    await h.registry.sessionStore.settings.setSettings({
      ...current,
      roles: {
        ...current.roles,
        coding: {
          ...current.roles.coding,
          accountId: nativeAccountId('grok'),
          model: 'grok-build',
          effort: 'low',
        },
        // Existing settings blobs can predate the explicit harness field.
        superagent: {
          accountId: nativeAccountId('codex'),
          model: 'gpt-5.5',
          effort: 'xhigh',
        },
      },
    })

    await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
    })

    // Uses a native Codex model (gpt-*, not claude) even when coding uses another harness.
    expect((await h.turnReq(0)).agent).toBe('codex')
    expect((await h.turnReq(0)).model).toMatch(/^gpt-/)
    expect((await h.turnReq(0)).effort).toBeTruthy()
  })
})

describe('buildHandoffSeed (#199)', () => {
  it('frames the handoff and digests the outgoing transcript', () => {
    const seed = buildHandoffSeed({
      from: 'claude-code',
      to: 'codex',
      items: [
        { id: '1', role: 'user', text: 'add a login page', ts: 't1' },
        { id: '2', role: 'assistant', text: 'done', ts: 't2' },
        { id: '3', role: 'tool', toolName: 'Edit', toolInput: 'login.tsx', text: '', ts: 't3' },
      ],
    })
    expect(seed).toContain('[HANDOFF]')
    expect(seed).toContain('from claude-code')
    expect(seed).toContain('to codex')
    expect(seed).toContain('add a login page') // user message carried verbatim
    expect(seed).toContain('Recap:') // deterministic recap included
  })

  it('is empty-safe', () => {
    expect(() => buildHandoffSeed({ from: 'codex', to: 'grok', items: [] })).not.toThrow()
  })
})

it.each([
  '/src/podium',
  'C:\\src\\podium',
])('machine paths: headless session titles and reuse from %s', async (cwd) => {
  const h = await harness()
  const sessionId = asSessionId('machine-paths-headless')
  const input = {
    sessionId,
    agentKind: 'claude-code' as const,
    cwd,
    machineId: h.registry.sessionStore.hostMachine!.id,
    ownerUserId: firstAdminMemberId(),
  }
  await h.registry.modules.sessions.headless.createHeadlessSession(
    h.registry.modules.superagentTurnsWriter,
    input,
  )
  expect(
    (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (row) => row.sessionId === sessionId,
    )?.title,
  ).toBe('podium')
  await expect(
    h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        ...input,
        cwd: cwd.replaceAll('\\', '/'),
      },
    ),
  ).resolves.toEqual({ sessionId })
})
