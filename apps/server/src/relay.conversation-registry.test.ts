import {
  type ConversationDiscoveryWire,
  type ConversationDiscoveryWireInput,
  type ConversationSummaryWire,
  firstAdminMemberId,
} from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from './relay'
import { attachTestClient } from './test-support/client-transport'
import { relayFeed } from './test-support/relay-feed'
import { attachHostDaemon } from './test-support/host-daemon'

// Registry wiring at the observation seams (docs/spec/conversation-registry.md):
// scans mint identities + enrich the wire, sessionResumeRef stamps sessions and
// links live-rolls, and identity survives across the roll.
describe('SessionRegistry conversation registry', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  async function makeRegistry(): Promise<SessionRegistry> {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    return registry
  }

  const conv = (
    id: string,
    extra: Partial<ConversationDiscoveryWireInput> = {},
  ): ConversationDiscoveryWire =>
    ({ id, agentKind: 'claude-code', providerId: 'claude-code-jsonl', ...extra }) as never

  it('scan mints podium ids, enriches broadcasts, and resolves subagent parents', async () => {
    const registry = await makeRegistry()
    // The daemon machine the sessions are placed on: an assigned row with a
    // daemon attached is the only default machine there is (34aa06cf2).
    await registry.sessionStore.machines.upsertMachine({
      id: 'm1',
      name: 'm1',
      hostname: 'm1',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    await registry.gateway.attachDaemon('m1', () => {})
    for (const conversationId of ['parent-1', 'sub-1']) {
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/owned/' + conversationId,
      })
      await registry.gateway.routeDaemonFrame('m1', {
        type: 'sessionResumeRef',
        sessionId,
        resume: { kind: 'claude-session', value: conversationId },
      })
    }
    await registry.modules.sessions.flushBroadcasts()
    const inbox: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (m) => inbox.push(m))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'hello',
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
    })
    // Saved data comes on the app's `/feed` socket (POD-7769).
    relayFeed(registry).attach((m) => inbox.push(m))
    await expect.poll(() => inbox.some((m) => m.type === 'feedResume')).toBe(true)
    inbox.length = 0
    await registry.gateway.routeDaemonFrame('m1', {
      type: 'conversationsChanged',
      conversations: [conv('parent-1'), conv('sub-1', { parentConversationId: 'parent-1' })],
      diagnostics: [],
    })
    // Serving is coalesced onto the microtask boundary (POD-1203); this is the
    // deterministic seam. Without it the last `conversationsChanged` in the inbox
    // is still the one the ATTACH produced, before the scan committed anything.
    await relayFeed(registry).flush()
    await expect
      .poll(
        () =>
          inbox
            .flatMap((m) => (m.type === 'feedDelta' ? m.changes : []))
            .filter((c) => c.entity === 'conversation' && c.op === 'upsert').length,
      )
      .toBe(2)
    const byId = new Map(
      inbox
        .flatMap((message) => (message.type === 'feedDelta' ? message.changes : []))
        .filter((change) => change.entity === 'conversation' && change.op === 'upsert')
        .map((change) => {
          const conversation = change.value as ConversationSummaryWire
          return [conversation.id, conversation] as const
        }),
    )
    const parent = byId.get('parent-1')
    const sub = byId.get('sub-1')
    expect(parent?.podiumId).toMatch(/^conv_/)
    expect(sub?.podiumId).toMatch(/^conv_/)
    expect(sub?.podiumId).not.toBe(parent?.podiumId)

    // Re-scan: identities are stable, not re-minted.
    await registry.gateway.routeDaemonFrame('m1', {
      type: 'conversationsChanged',
      conversations: [conv('parent-1')],
      diagnostics: [],
    })
    const again = (await registry.modules.memory.allConversations()).find(
      (conversation) => conversation.id === 'parent-1',
    )
    expect(again?.podiumId).toBe(parent?.podiumId)
  })

  it('transcriptRead carries the recorded segment path as pathHint', async () => {
    const registry = await makeRegistry()
    const daemon: unknown[] = []
    await attachHostDaemon(registry, (m) => {
      daemon.push(m)
      if (m.type === 'transcriptRead') {
        void registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'transcriptReadResult',
          requestId: m.requestId,
          sessionId: m.sessionId,
          items: [],
          hasMore: false,
        })
      }
    })
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/moved/to',
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-x' },
    })
    // A discovery scan recorded where the file actually lives (original bucket).
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'conversationsChanged',
      conversations: [
        conv('native-x', { path: '/home/u/.claude/projects/-original-spot/native-x.jsonl' }),
      ],
      diagnostics: [],
    })
    await registry.modules.rpc.readTranscript(
      { sessionId, direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    const read = daemon.find((m) => (m as { type: string }).type === 'transcriptRead') as {
      pathHint?: string
      cwd: string
    }
    expect(read.cwd).toBe('/moved/to') // restamped cwd still sent (fallback input)
    expect(read.pathHint).toBe('/home/u/.claude/projects/-original-spot/native-x.jsonl')
  })

  it('sessionResumeRef stamps the session and a roll keeps the same identity', async () => {
    const registry = await makeRegistry()
    await attachHostDaemon(registry, () => {})
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })

    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-first' },
    })
    const meta1 = (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    const podiumId = meta1?.conversationPodiumId
    expect(podiumId).toMatch(/^conv_/)

    // The harness rolls into a fresh file (resume): new native id, SAME identity.
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-rolled' },
    })
    const meta2 = (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(meta2?.conversationPodiumId).toBe(podiumId)
    expect(meta2?.resume?.value).toBe('native-rolled')
  })
})
