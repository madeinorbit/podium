/**
 * The daemon's `sessionActivity` report, as the server stores it (POD-7679): the facts go on the
 * session row, busy moves the last-active time forward, a report of a session that does not run
 * changes nothing, and a person's input after an offer retires it once the session is working.
 * And its `sessionLastActive` report (POD-7678): the time moves forward only, on a session of any
 * status, and a time that is not newer writes no row.
 */
import type { SessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { conditionOf } from './live-topics'

const at = (second: number) => `2999-01-01T00:00:${String(second).padStart(2, '0')}.000Z`

const registries: SessionRegistry[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function shell() {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, () => {})
  const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/a' })
  const machineId = reg.sessionStore.hostMachine!.id
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/a',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  const report = (body: Omit<MachineReportBody<'sessionActivity'>, 'sessionId'>) =>
    reportToServer(reg, machineId, 'sessionActivity', { sessionId, ...body })
  const session = () => reg.modules.sessions.sessions.get(sessionId as SessionId)!
  const row = async () => (await store.sessions.loadSessions()).find((r) => r.id === sessionId)!
  return { reg, store, sessionId, machineId, report, session, row }
}

const quiet = { active: false, busy: false, lastInputAt: null, lastHumanInputAt: null }

describe('the sessionActivity report on the server', () => {
  it('stores the facts on the session row and shows busy on the condition', async () => {
    const s = await shell()
    await s.report({
      active: true,
      busy: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
    })
    expect(s.session().activity).toEqual({
      active: true,
      busy: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
    })
    expect(conditionOf(s.session())).toMatchObject({ busy: true, lastInputAt: at(1) })
    expect(await s.row()).toMatchObject({
      active: true,
      busy: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
    })
  })

  it('moves the last-active time forward when busy changes, never back, and not on active alone', async () => {
    const s = await shell()
    await s.report({ ...quiet, active: true, lastOutputAt: at(5) })
    const before = s.session().lastActiveAt
    expect(before < at(5)).toBe(true)
    await s.report({ ...quiet, active: true, busy: true, lastOutputAt: at(10) })
    expect(s.session().lastActiveAt).toBe(at(10))
    await s.report({ ...quiet, active: true, busy: false, lastOutputAt: at(3) })
    expect(s.session().lastActiveAt).toBe(at(10))
  })

  it('keeps a time the daemon no longer names: a woken session reports none from before', async () => {
    const s = await shell()
    await s.report({
      active: true,
      busy: false,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
    })
    await s.report({ ...quiet, active: true, lastOutputAt: null })
    expect(s.session().activity).toMatchObject({
      active: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
    })
  })

  it('writes nothing for a report that changes nothing', async () => {
    const s = await shell()
    const body = { ...quiet, active: true, lastOutputAt: at(4) }
    await s.report(body)
    const writes = vi.spyOn(s.store.sessions, 'updateColumns')
    await s.report(body)
    expect(writes).not.toHaveBeenCalled()
  })

  it('changes nothing for a session that does not run', async () => {
    const s = await shell()
    await s.reg.gateway.routeDaemonFrame(s.machineId, {
      type: 'agentExit',
      sessionId: s.sessionId,
      code: 0,
    })
    await s.report({
      active: true,
      busy: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: null,
    })
    const row = await s.row()
    expect([row.busy, row.active, row.lastHumanInputAt]).toEqual([undefined, undefined, undefined])
  })

  it('retires an offer when a person typed after it and the session is working since after it', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {})
    const machineId = reg.sessionStore.hostMachine!.id
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await reg.modules.sessions.setOffer(reg.modules.sessions.serverWriter, {
      sessionId,
      message: 'Ready to merge',
      actions: [],
    })
    const offerAt = Date.parse(reg.modules.sessions.sessions.get(sessionId)!.offer!.createdAt)
    const later = (ms: number) => new Date(offerAt + ms).toISOString()
    // The agent state got ahead of the input that opened the turn.
    await reportToServer(reg, machineId, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: later(2_000), nativeSubagentCount: 0 },
    })
    expect(reg.modules.sessions.sessions.get(sessionId)!.offer).toBeDefined()
    // Mail is no person: the offer stays.
    await reportToServer(reg, machineId, 'sessionActivity', {
      sessionId,
      active: true,
      busy: false,
      lastInputAt: later(1_000),
      lastHumanInputAt: null,
      lastOutputAt: null,
    })
    expect(reg.modules.sessions.sessions.get(sessionId)!.offer).toBeDefined()
    await reportToServer(reg, machineId, 'sessionActivity', {
      sessionId,
      active: false,
      busy: false,
      lastInputAt: later(1_000),
      lastHumanInputAt: later(1_000),
      lastOutputAt: null,
    })
    await vi.waitFor(() =>
      expect(reg.modules.sessions.sessions.get(sessionId)!.offer).toBeUndefined(),
    )
  })
})

describe('the sessionLastActive report on the server (POD-7678)', () => {
  const lastActive = (s: Awaited<ReturnType<typeof shell>>, time: string) =>
    reportToServer(s.reg, s.machineId, 'sessionLastActive', { sessionId: s.sessionId, at: time })

  it('moves the stored last-active time forward, never back, and writes nothing for an older one', async () => {
    const s = await shell()
    await lastActive(s, at(10))
    expect(s.session().lastActiveAt).toBe(at(10))
    expect((await s.row()).lastActiveAt).toBe(at(10))
    const from = (await s.store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
    const writes = vi.spyOn(s.store.sessions, 'updateColumns')
    await lastActive(s, at(5))
    await lastActive(s, at(10))
    expect(writes).not.toHaveBeenCalled()
    expect(
      (await s.store.sync.changesSince(from, 10_000)).filter(
        (change) => change.entity === 'session',
      ),
    ).toEqual([])
    expect((await s.row()).lastActiveAt).toBe(at(10))
  })

  it('twenty minutes of five-minute reports and the final stop value append six session changes (POD-8051)', async () => {
    const s = await shell()
    const from = (await s.store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
    const start = Date.parse(at(0))
    // The daemon fake-clock test supplies this sequence for runtime events every 5 s:
    // the sender pumps just before the event on a boundary, then stop releases the final one.
    const times = [0, 295, 595, 895, 1195, 1200].map((second) =>
      new Date(start + second * 1000).toISOString(),
    )
    for (const time of times) await lastActive(s, time)
    const changes = (await s.store.sync.changesSince(from, 10_000)).filter(
      (change) => change.entity === 'session' && change.entityId === s.sessionId,
    )
    expect(changes).toHaveLength(6)
    expect(
      changes.map(
        (change) => (JSON.parse(change.payload!) as { lastActiveAt: string }).lastActiveAt,
      ),
    ).toEqual(times)
  })

  it('moves the time of a session that no longer runs', async () => {
    const s = await shell()
    await s.reg.gateway.routeDaemonFrame(s.machineId, {
      type: 'agentExit',
      sessionId: s.sessionId,
      code: 0,
    })
    s.reg.modules.sessions.residency.sweep()
    await lastActive(s, at(20))
    expect((await s.row()).lastActiveAt).toBe(at(20))
  })
})

describe('a terminal size the daemon reported (POD-7678, 25)', () => {
  it('is in the row after an immediate restart, with no 12-second write', async () => {
    const s = await shell()
    await s.reg.gateway.routeDaemonFrame(s.machineId, {
      type: 'geometryApplied',
      sessionId: s.sessionId,
      geometry: { cols: 132, rows: 40 },
    } as never)
    // The server stops at once: no timer is left to write the size.
    await s.reg.dispose()
    registries.splice(registries.indexOf(s.reg), 1)
    expect(await s.store.sessions.getSession(s.sessionId as SessionId)).toMatchObject({
      geometry: { cols: 132, rows: 40 },
    })
  })
})

describe('the work list on a second client app (POD-7678, 15)', () => {
  it('follows activity within one gap, with the server clock frozen and no timer', async () => {
    // The server's clock stands still: whatever moves the order is the report, not a timer.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2999-01-01T00:00:00.000Z') })
    try {
      const store = await openTestStore(':memory:')
      const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      registries.push(reg)
      await attachHostDaemon(reg, () => {})
      const machineId = reg.sessionStore.hostMachine!.id
      const ids: string[] = []
      for (const cwd of ['/older', '/newer']) {
        const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd })
        await reg.gateway.routeDaemonFrame(machineId, {
          type: 'bind',
          sessionId,
          cmd: 'bash',
          cwd,
          agentKind: 'shell',
          geometry: { cols: 80, rows: 24 },
        })
        ids.push(sessionId)
      }
      const [older, newer] = ids as [string, string]
      const from = (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
      const lastActive = (sessionId: string, time: string) =>
        reportToServer(reg, machineId, 'sessionLastActive', {
          sessionId: sessionId as SessionId,
          at: time,
        })
      /** The work list as a client app that applied the synced session changes orders it. */
      const workList = async () => {
        const latest = new Map<string, string>()
        for (const change of await store.sync.changesSince(from, 10_000)) {
          if (change.entity !== 'session' || change.payload === null) continue
          const value = JSON.parse(change.payload) as { lastActiveAt?: string }
          if (value.lastActiveAt) latest.set(change.entityId, value.lastActiveAt)
        }
        return [...latest].sort((a, b) => (a[1] < b[1] ? 1 : -1)).map(([id]) => id)
      }
      await lastActive(newer, at(10))
      expect(await workList()).toEqual([newer])
      // The older session becomes active, 30 s later: under one gap.
      await lastActive(older, at(40))
      expect(await workList()).toEqual([older, newer])
    } finally {
      vi.useRealTimers()
    }
  })
})
