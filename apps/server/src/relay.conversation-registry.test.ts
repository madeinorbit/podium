import {
  asMachineId,
  type ConversationDiscoveryWire,
  type ConversationDiscoveryWireInput,
  type ConversationSummaryWire,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from './live/relay'
import { transcriptContext } from './modules/sessions/context-reads'
import { attachTestClient } from './test-support/client-transport'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportFoundConversations } from './test-support/machine-reports'
import { relayFeed } from './test-support/relay-feed'
import { runStarted } from './test-support/session-run'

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
    const machineId = asMachineId('m1')
    await attachHostDaemon(registry, () => {}, {
      machine: { id: machineId, owner: firstAdminMemberId() },
    })
    for (const conversationId of ['parent-1', 'sub-1']) {
      const { sessionId } = await registry.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/owned/' + conversationId,
      })
      await runStarted(registry, sessionId)
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'sessionResumeRef',
        sessionId,
        resume: { kind: 'claude-session', value: conversationId },
      })
    }
    await registry.live.sessions.flushBroadcasts()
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
    await reportFoundConversations(registry, machineId, {
      conversations: [conv('parent-1'), conv('sub-1', { parentConversationId: 'parent-1' })],
      diagnostics: [],
    })
    // Serving is coalesced onto the microtask boundary (POD-1203); this is the
    // deterministic seam. Without it the last conversation report in the inbox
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
    await reportFoundConversations(registry, machineId, {
      conversations: [conv('parent-1')],
      diagnostics: [],
    })
    const again = (await registry.services.memory.allConversations()).find(
      (conversation) => conversation.id === 'parent-1',
    )
    expect(again?.podiumId).toBe(parent?.podiumId)
  })

  it('the transcript context query carries the recorded segment path as pathHint', async () => {
    const registry = await makeRegistry()
    const daemon: unknown[] = []
    await attachHostDaemon(registry, (m) => {
      if (m.type !== 'machineQuery' || m.kind !== 'transcript.context') return
      daemon.push(m.request)
      void registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'machineQueryAnswer',
        id: m.id,
        ok: false,
        reason: 'unknown-kind',
      })
    })
    const { sessionId } = await registry.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/moved/to',
    })
    await runStarted(registry, sessionId)
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-x' },
    })
    // A discovery scan recorded where the file actually lives (original bucket).
    await reportFoundConversations(registry, registry.sessionStore.hostMachine!.id, {
      conversations: [
        conv('native-x', { path: '/home/u/.claude/projects/-original-spot/native-x.jsonl' }),
      ],
      diagnostics: [],
    })
    await transcriptContext(
      registry.services.machineQueries,
      sessionId,
      registry.sessionStore.hostMachine!.id,
    )
    const read = daemon[0] as { pathHint?: string; cwd: string }
    expect(read.cwd).toBe('/moved/to') // restamped cwd still sent (fallback input)
    expect(read.pathHint).toBe('/home/u/.claude/projects/-original-spot/native-x.jsonl')
  })

  it('sessionResumeRef stamps the session and a roll keeps the same identity', async () => {
    const registry = await makeRegistry()
    await attachHostDaemon(registry, () => {})
    const { sessionId } = await registry.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(registry, sessionId)

    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-first' },
    })
    const meta1 = (await registry.live.sessions.listSessions(undefined, 'rpc')).find(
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
    const meta2 = (await registry.live.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(meta2?.conversationPodiumId).toBe(podiumId)
    expect(meta2?.resume?.value).toBe('native-rolled')
  })

  // POD-9195: a chat whose session has no older history anywhere never says that some is missing;
  // one that may have some must keep asking its machine, or that history is lost for good.
  describe('the history state a session is born with', () => {
    async function world() {
      const registry = await makeRegistry()
      await attachHostDaemon(registry, () => {})
      const machineId = registry.sessionStore.hostMachine!.id
      const state = async (id: SessionId) =>
        (await registry.sessionStore.sessions.getSession(id))?.historyState
      const listed = async (id: SessionId) =>
        (await registry.live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === id,
        )?.historyState
      const start = async () => {
        const { sessionId } = await registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/w',
        })
        await runStarted(registry, sessionId)
        return sessionId
      }
      const bind = async (sessionId: SessionId, value: string) =>
        await registry.gateway.routeDaemonFrame(machineId, {
          type: 'sessionResumeRef',
          sessionId,
          resume: { kind: 'claude-session', value },
        })
      const found = async (id: string, createdAt: string) =>
        await reportFoundConversations(registry, machineId, {
          conversations: [conv(id, { createdAt } as never)],
          diagnostics: [],
        })
      return { registry, state, listed, start, bind, found }
    }

    it('fresh: none, and still none once it knows its own conversation', async () => {
      const w = await world()
      const id = await w.start()
      expect(await w.state(id)).toBe('none')
      await w.bind(id, 'native-own')
      expect(await w.state(id)).toBe('none')
      expect(await w.listed(id)).toBe('none')
    })

    it('resumed or imported (a conversation Podium did not start): open', async () => {
      const w = await world()
      const { sessionId } = await w.registry.live.issueSessionLifecycle.resumeSession({
        agentKind: 'claude-code',
        cwd: '/w',
        resume: { kind: 'claude-session', value: 'native-imported' },
        conversationId: 'native-imported',
      })
      expect(await w.state(sessionId)).toBeUndefined()
    })

    it('started fresh, then an older conversation opened in its terminal: open again', async () => {
      const w = await world()
      await w.found('native-older', '2020-01-01T00:00:00.000Z')
      const id = await w.start()
      await w.bind(id, 'native-older')
      expect(await w.state(id)).toBeUndefined()
      expect(await w.listed(id)).toBeUndefined()
    })

    it('forked into another conversation before its first message: open again', async () => {
      const w = await world()
      const id = await w.start()
      await w.bind(id, 'native-own')
      await w.bind(id, 'native-fork')
      expect(await w.state(id)).toBeUndefined()
      expect(await w.listed(id)).toBeUndefined()
    })
  })
})
