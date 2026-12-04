import type { SessionId, SessionMeta } from '@podium/model'
import { asMachineId, firstAdminMemberId } from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import { attachTestClient } from './test-support/client-transport'
import { relayFeed } from './test-support/relay-feed'
import { openTestStore } from './test-support/open-test-store'

// Boot-storm regression (the redeploy watchdog-kill incident): a daemon reattach
// replays one `bind` per surviving session. Pre-fix, EVERY bind ran the full
// broadcast pipeline, whose issue rebuild called listSessions() per issue and
// machineName() -> store.machines.listMachines() (a fresh SQLite prepare+all) per session —
// ~15.8k SQL round trips per bind, x66 binds ≈ 21-27s of CPU inside the 30s
// systemd watchdog window. These tests pin all three fixes:
//   1. a bind never lists the fleet (the machine name cache is gone since
//      POD-6155; a name is one primary-key read where one is needed),
//   2. multi-issue serialization computes the session list once per pass,
//   3. the broadcast pipeline coalesces a bind burst into ~2 runs, not one per bind.
describe('bind-storm regression', () => {
  const G = { cols: 80, rows: 24 }
  const bind = (sessionId: SessionId, cwd: string) =>
    ({ type: 'bind', sessionId, cmd: 'sh', cwd, agentKind: 'shell', geometry: G }) as const

  async function makeStorm(opts: { sessions: number; issues: number }) {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'one',
      hostname: 'one',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    await store.machines.upsertMachine({
      id: 'm2',
      name: 'two',
      hostname: 'two',
      tokenHash: 'y',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    // Both machines run agents, and m1 reports the repo the issues sit under:
    // placement needs an assigned daemon and a reporting machine (2b803efb5).
    await store.repos.addRepo('/repo', asMachineId('m1'))
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await registry.gateway.attachDaemon('m1', () => {})
    await registry.gateway.attachDaemon('m2', () => {})
    for (let i = 0; i < opts.issues; i++) {
      await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
        repoPath: '/repo',
        title: `issue ${i}`,
        startNow: false,
        parentBranch: 'main',
      })
    }
    const bound: { sessionId: SessionId; cwd: string; machineId: string }[] = []
    for (let i = 0; i < opts.sessions; i++) {
      const machineId = i % 2 ? 'm2' : 'm1'
      const cwd = `/repo/w${i}`
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'shell',
        cwd,
        machineId: asMachineId(machineId),
      })
      bound.push({ sessionId, cwd, machineId })
    }
    // Settle setup: run any coalesced broadcast so the storm below starts clean.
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
    return { registry, store, bound, inbox }
  }

  const sessionChanges = (inbox: ServerMessage[]) =>
    inbox.flatMap((message) =>
      message.type === 'feedDelta'
        ? message.changes.filter((change) => change.entity === 'session' && change.op === 'upsert')
        : [],
    )

  it('a 50-bind storm stays off SQLite for machine names and coalesces the pipeline', async () => {
    const { registry, store, bound, inbox } = await makeStorm({ sessions: 50, issues: 30 })
    const listMachines = vi.spyOn(store.machines, 'listMachines')
    const listSessions = vi.spyOn(registry.modules.sessions, 'listSessions')

    await Promise.all(
      bound.map((s) => registry.gateway.routeDaemonFrame(s.machineId, bind(s.sessionId, s.cwd))),
    )
    await registry.modules.sessions.flushBroadcasts()

    await expect
      .poll(
        () =>
          new Set(
            sessionChanges(inbox)
              .filter((change) => (change.value as SessionMeta).status === 'live')
              .map((change) => change.entityId),
          ).size,
      )
      .toBe(50)

    // (c) Pipeline runs ≪ bind count: leading run + one coalesced trailing flush.
    const pipelineRuns = inbox.filter((m) => m.type === 'feedDelta').length
    expect(pipelineRuns).toBeGreaterThanOrEqual(1)
    expect(pipelineRuns).toBeLessThanOrEqual(3)
    expect(
      sessionChanges(inbox).filter((change) => change.entity === 'issueProjection').length,
    ).toBe(0)

    // (a) The storm never lists the fleet. Pre-fix this was issues x sessions x
    // binds calls.
    expect(listMachines).toHaveBeenCalledTimes(0)

    // (b) The session list is computed once per pipeline stage, not per issue:
    // each run costs 1 (sessions broadcast) + 1 (allWire hoist) listSessions calls.
    expect(listSessions.mock.calls.length).toBeLessThanOrEqual(2 * pipelineRuns)

    // Coalescing must not lose the final state: the last broadcast shows every
    // session live, exactly as 50 synchronous pipeline runs would have.
    const latest = new Map(
      sessionChanges(inbox).map((change) => [change.entityId, change.value as never]),
    )
    expect(latest.size).toBe(50)
    expect([...latest.values()].every((value) => (value as SessionMeta).status === 'live')).toBe(
      true,
    )
    expect(new Set([...latest.values()].map((value) => (value as SessionMeta).machineId))).toEqual(
      new Set(['m1', 'm2']),
    )
    await registry.dispose()
  })

  it('the coalesced trailing broadcast fires on its own next tick (no flush needed)', async () => {
    const { registry, bound, inbox } = await makeStorm({ sessions: 3, issues: 1 })
    await Promise.all(
      bound.map((s) => registry.gateway.routeDaemonFrame(s.machineId, bind(s.sessionId, s.cwd))),
    )
    // Leading run only so far — the follow-ups are pending on the cooldown timer.
    await new Promise((r) => setTimeout(r, 10))
    const changes = sessionChanges(inbox)
    expect(
      changes.filter((change) => (change.value as SessionMeta).status === 'live'),
    ).toHaveLength(3)
    await registry.dispose()
  })

  it('a machine rename publishes its own row and leaves session captures alone', async () => {
    const { registry, bound } = await makeStorm({ sessions: 2, issues: 0 })
    await Promise.all(
      bound.map((s) => registry.gateway.routeDaemonFrame(s.machineId, bind(s.sessionId, s.cwd))),
    )
    await registry.modules.sessions.flushBroadcasts()
    const cursor = await registry.changeLedger.cursor()
    await registry.modules.machines.renameMachine(asMachineId('m1'), 'renamed-one')
    await registry.modules.sessions.flushBroadcasts()
    const changes = await registry.changeLedger.changesSince(cursor)
    expect(changes?.filter((row) => row.entity === 'session')).toEqual([])
    expect(changes?.filter((row) => row.entity === 'machine')).toEqual([
      expect.objectContaining({
        id: 'm1',
        value: expect.objectContaining({ name: 'renamed-one' }),
      }),
    ])
    expect((await registry.modules.machines.listMachines()).find((m) => m.id === 'm1')?.name).toBe(
      'renamed-one',
    )
    await registry.dispose()
  })
})
