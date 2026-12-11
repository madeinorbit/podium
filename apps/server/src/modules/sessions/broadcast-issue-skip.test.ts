import type { SessionId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachTestClient } from '../../test-support/client-transport'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { relayFeed } from '../../test-support/relay-feed'
import { sessionColumns } from '../../test-support/session-columns'

// POD-797: session broadcasts retain their own POD-722 coalescing behavior but never
// republish the now-session-free issue residue.
describe('POD-797 session broadcasts never republish issue residue', () => {
  const G = { cols: 80, rows: 24 }
  const bind = (sessionId: SessionId) =>
    ({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/repo/w',
      agentKind: 'claude-code',
      geometry: G,
    }) as const

  async function setup() {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
    await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'an issue',
      startNow: false,
    })
    const s1 = (
      await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/w',
      })
    ).sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    await reg.modules.sessions.flushBroadcasts()
    const inbox: ServerMessage[] = []
    const clientId = attachTestClient(reg.clientGateway, (m) => inbox.push(m))
    await reg.clientGateway.routeClientFrame(clientId, {
      type: 'hello',
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
    })
    await reg.modules.sessions.flushBroadcasts()
    // Saved data comes on the app's `/feed` socket (POD-7769).
    relayFeed(reg).attach((m) => inbox.push(m))
    await vi.waitFor(() => expect(inbox.some((m) => m.type === 'feedResume')).toBe(true))
    // Clear the bootstrap traffic; from here on we watch only what our churn emits.
    inbox.length = 0
    return { reg, s1, clientId, inbox }
  }

  it('attach/detach emits neither a duplicate session list nor issue residue', async () => {
    const { reg, s1, clientId, inbox } = await setup()

    // A full session switch: attach the new session, detach the old — only
    // clientCount/controllerId move, so no issue payload can change.
    await reg.clientGateway.routeClientFrame(clientId, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(clientId, { type: 'detach', sessionId: s1 })
    await reg.modules.sessions.flushBroadcasts()

    // WHAT POD-1203 CHANGED, and it is the stronger half of POD-722's claim.
    // Attach-then-detach is an A→B→A on clientCount/controllerId: the volatile
    // capture dedups it to NO durable change, because the final state equals the
    // one the client already has. The old pipeline fanned out a full session
    // snapshot anyway ("it still invalidates the legacy snapshot pipeline once"),
    // which is work done to tell a client something it already knew — the exact
    // cost POD-701 measured on this path. Serving from the feed means a churn
    // that changed nothing sends nothing.
    expect(inbox.map((m) => m.type)).not.toContain('sessionsChanged')
    expect(inbox.some((m) => String(m.type) === 'issuesChanged')).toBe(false)
    // The paired half: this client is not simply deaf. A REAL change reaches it
    // through the same sink — without this, the assertions above are equally
    // satisfied by a connection that was never served at all.
    await sessionColumns(reg).setWorkState(reg.modules.sessions.serverWriter, {
      sessionId: s1,
      workState: 'testing',
    })
    await reg.modules.sessions.flushBroadcasts()
    await vi.waitFor(() =>
      expect(
        inbox.some(
          (m) => m.type === 'feedDelta' && m.changes.some((change) => change.entity === 'session'),
        ),
      ).toBe(true),
    )
    await reg.dispose()
  })

  it('a workState change publishes the SESSION row; the issue row is deduped, as it always was for a delta client', async () => {
    // WHAT POD-1203 CHANGED, AND WHO IT CHANGES IT FOR — worth stating exactly,
    // because it looks like a regression and is not one for any shipped client.
    //
    // `issueProjection` (packages/sync/src/change-log.ts, POD-210) excludes an
    // issue's DERIVED session fields — `sessions`, `sessionSummary`, `unread` —
    // from change detection, because the wire embeds every member SessionMeta and
    // re-recording it on each heartbeat was ~81MB/day of ledger churn. So a
    // workState flip appends a SESSION row and no ISSUE row.
    //
    // Before the cutover a non-cap client was compensated by the snapshot
    // fan-out. A CAP client never was: `fanOutSnapshot` skipped delta clients
    // unless `snapshotToCapClients` was set, and the issue publish path never set
    // it. Every shipped build announces `metadataDelta`, so every real client has
    // always seen exactly what this test now asserts — the embedded copy
    // refreshes when a stable issue field moves or on the next bootstrap, and the
    // live state a user sees comes from the `session` entity, which DID update.
    const { reg, s1, inbox } = await setup()

    await sessionColumns(reg).setWorkState(reg.modules.sessions.serverWriter, {
      sessionId: s1,
      workState: 'testing',
    })
    await reg.modules.sessions.flushBroadcasts()

    await vi.waitFor(() =>
      expect(
        inbox.some(
          (m) => m.type === 'feedDelta' && m.changes.some((change) => change.entity === 'session'),
        ),
      ).toBe(true),
    )
    expect(inbox.some((m) => String(m.type) === 'issuesChanged')).toBe(false)

    // THE PAIRED HALF, without which the line above is satisfied by an issue
    // pipeline that publishes nothing at all: a STABLE issue field still fans out
    // through the same sink, on the same connection.
    inbox.length = 0
    const issue = (await reg.issues.reports.list('/repo'))[0]
    expect(issue).toBeDefined()
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue!.id, {
      title: 'renamed',
    })
    await reg.modules.sessions.flushBroadcasts()
    await vi.waitFor(() =>
      expect(
        inbox.some(
          (m) =>
            m.type === 'feedDelta' &&
            m.changes.some((change) => change.entity === 'issueProjection'),
        ),
      ).toBe(true),
    )
    await reg.dispose()
  })
})
