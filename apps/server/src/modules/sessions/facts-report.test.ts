/**
 * A SESSION'S MODEL, MODE AND COLOUR ON THE SERVER (POD-8002): the `sessionModel`, `sessionMode`
 * and `sessionColor` value reports, applied through the session's setters in the batch's
 * transaction. Numbers in the test names are the issue's acceptance criteria.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, type MachineId, type SessionId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import type { SessionStore } from '../../store'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'

const MACHINE = asMachineId('facts-machine')
const open: Array<{ reg: SessionRegistry; store: SessionStore }> = []

afterEach(async () => {
  for (const { reg, store } of open.splice(0)) {
    await reg.dispose()
    await store.close()
  }
})

async function server(path = ':memory:') {
  const store = await openTestStore(path, MACHINE)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  open.push({ reg, store })
  await attachHostDaemon(reg, () => {})
  return { store, reg, machineId: reg.sessionStore.hostMachine!.id }
}

/** A bound shell session on the host machine. */
async function session(s: Awaited<ReturnType<typeof server>>): Promise<SessionId> {
  const { sessionId } = await s.reg.modules.sessions.createSession({
    agentKind: 'shell',
    cwd: '/a',
  })
  await s.reg.gateway.routeDaemonFrame(s.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/a',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  return sessionId as SessionId
}

const row = async (store: SessionStore, sessionId: SessionId) =>
  (await store.sessions.getSession(sessionId))!

describe('the three reports on the server', () => {
  it('write the row and are what the session record says', async () => {
    const s = await server()
    const id = await session(s)
    await reportToServer(s.reg, s.machineId, 'sessionModel', {
      sessionId: id,
      model: 'claude-opus-5',
      effort: 'high',
    })
    await reportToServer(s.reg, s.machineId, 'sessionMode', { sessionId: id, mode: 'plan' })
    await reportToServer(s.reg, s.machineId, 'sessionColor', { sessionId: id, color: 'blue' })
    expect(await row(s.store, id)).toMatchObject({
      observedModel: 'claude-opus-5',
      observedEffort: 'high',
      observedMode: 'plan',
      agentColor: 'blue',
    })
    const meta = (await s.reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (m) => m.sessionId === id,
    )
    expect(meta).toMatchObject({
      observedModel: 'claude-opus-5',
      observedEffort: 'high',
      agentColor: 'blue',
    })
  })

  it('N real changes write the row N times; an unchanged value writes nothing (8)', async () => {
    const s = await server()
    const id = await session(s)
    const writes = vi.spyOn(s.store.sessions, 'upsertSession')
    for (let i = 0; i < 4; i++) {
      await reportToServer(s.reg, s.machineId, 'sessionModel', { sessionId: id, model: `m-${i}` })
      await reportToServer(s.reg, s.machineId, 'sessionModel', { sessionId: id, model: `m-${i}` })
    }
    expect(writes).toHaveBeenCalledTimes(4)
    expect((await row(s.store, id)).observedModel).toBe('m-3')
  })

  it('a report for a session that is not running is applied and leaves it unloaded (6)', async () => {
    const s = await server()
    const id = await session(s)
    await s.reg.gateway.routeDaemonFrame(s.machineId, { type: 'agentExit', sessionId: id, code: 0 })
    s.reg.modules.sessions.residency.sweep()
    expect(s.reg.modules.sessions.sessions.has(id)).toBe(false)
    await reportToServer(s.reg, s.machineId, 'sessionModel', { sessionId: id, model: 'late-model' })
    await reportToServer(s.reg, s.machineId, 'sessionMode', { sessionId: id, mode: 'plan' })
    await reportToServer(s.reg, s.machineId, 'sessionColor', { sessionId: id, color: 'green' })
    expect(await row(s.store, id)).toMatchObject({
      status: 'exited',
      observedModel: 'late-model',
      observedMode: 'plan',
      agentColor: 'green',
    })
    expect(s.reg.modules.sessions.sessions.has(id)).toBe(false)
  })

  it('a report for a session of another machine is refused not-yours (6)', async () => {
    const s = await server()
    const id = await session(s)
    const other = asMachineId('facts-other-machine')
    await s.store.machines.upsertMachine({
      id: other,
      name: 'other',
      hostname: 'other',
      tokenHash: 'other-token-hash',
      ownerUserId: asUserId((await s.store.users.earliestAdmin())!.id),
      assignment: { server: false, agentExecution: true },
    })
    const writes = vi.spyOn(s.store.sessions, 'upsertSession')
    expect(
      await reportToServer(s.reg, other, 'sessionModel', { sessionId: id, model: 'stolen' }),
    ).toBe('not-yours')
    expect(
      await reportToServer(s.reg, other, 'sessionMode', { sessionId: id, mode: 'stolen' }),
    ).toBe('not-yours')
    expect(
      await reportToServer(s.reg, other, 'sessionColor', { sessionId: id, color: 'stolen' }),
    ).toBe('not-yours')
    expect(writes).not.toHaveBeenCalled()
  })
})

describe('a server restart (4)', () => {
  it('a batch applied twice, its confirmation lost, writes the session row once', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-facts-report-')), 'podium.db')
    const first = await server(file)
    const id = await session(first)
    const machineId: MachineId = first.machineId
    // The daemon's history: one handshake, then one batch.
    await first.reg.gateway.routeDaemonFrame(machineId, {
      type: 'machineReportsState',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      issued: 0,
      confirmed: 0,
      waiting: 0,
    })
    await first.reg.machineReports.settled()
    const { epoch, savedThrough } = await first.store.machineReports.heads(machineId, Date.now())
    const batch = {
      type: 'machineReports' as const,
      epoch,
      items: [
        {
          seq: savedThrough + 1,
          kind: 'sessionModel',
          body: { sessionId: id, model: 'claude-opus-5', effort: 'high' },
        },
      ],
    }
    const writes = vi.spyOn(first.store.sessions, 'upsertSession')
    await first.reg.gateway.routeDaemonFrame(machineId, batch)
    await first.reg.machineReports.settled()
    expect(writes).toHaveBeenCalledTimes(1)
    // The server stops before the daemon read its confirmation.
    const { reg, store } = open.pop()!
    await reg.dispose()
    await store.close()

    const second = await server(file)
    const writesAfter = vi.spyOn(second.store.sessions, 'upsertSession')
    // The daemon states the same history and sends the batch again.
    await second.reg.gateway.routeDaemonFrame(machineId, {
      type: 'machineReportsState',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch,
      issued: savedThrough + 1,
      confirmed: savedThrough,
      waiting: 1,
    })
    await second.reg.machineReports.settled()
    await second.reg.gateway.routeDaemonFrame(machineId, batch)
    await second.reg.machineReports.settled()
    expect(writesAfter).not.toHaveBeenCalled()
    expect(second.reg.machineReports.counters().kinds.sessionModel?.repeated).toBe(1)
    expect(await row(second.store, id)).toMatchObject({
      observedModel: 'claude-opus-5',
      observedEffort: 'high',
    })
  })
})
