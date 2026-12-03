/**
 * DAEMON-DECIDED HIBERNATION ACROSS SERVER PROCESSES (POD-7681; acceptance 2 and 22).
 *
 * The policy is the machine setting `hibernation`; the daemon's parks come back as `sessionEnded`
 * machine reports. Neither keeps anything in one process's memory, so:
 * - a change of the policy made on the process that does NOT hold the daemon's socket reaches the
 *   daemon, with the revision the change raised (the settings nudge, POD-7688/7689);
 * - a `parked` report applied by the process that held the socket, and sent again to the other
 *   process after the first one died (the daemon never heard "saved"), is applied once.
 * The daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
  HIBERNATION_SETTING_KEY,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory } from './test-support/machine-reports'

/** The test's daemon: what the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

type SettingSet = Extract<ControlMessage, { type: 'machineSettingSet' }>

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

test.each([
  'sqlite',
  'pg',
] as const)('%s: a policy change on the process without the daemon reaches the daemon (acceptance 2)', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const other = 0
    expect(other).not.toBe(holder)
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(holder, daemon, [MACHINE_SETTINGS_CAPABILITY])
    const link = daemonOn(socket)
    // It holds no setting yet: the holder sends it what is current.
    link.send({ type: 'machineSettingsHeld', complete: true, settings: [] } as DaemonMessage)
    const { revision } = (await cluster.session(other, {
      op: 'setHibernation',
      patch: { enabled: true, maxIdleSessions: 7 },
    })) as { revision: number }
    const set = await link.waitFor(
      (frame): frame is SettingSet =>
        frame.type === 'machineSettingSet' &&
        frame.key === HIBERNATION_SETTING_KEY &&
        frame.revision === revision,
    )
    expect(set).toMatchObject({
      scope: 'machine',
      scopeId: daemon.machineId,
      value: expect.objectContaining({ enabled: true, maxIdleSessions: 7 }),
    })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

const CAPS = [CAP_SESSION_AGENT_STATE_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]

interface StoredSession {
  status?: string
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a parked report sent again to the other process after the first died is applied once (acceptance 22)', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, CAPS)
    let link = daemonOn(socket)
    await reports.attach(link)
    link.send({
      type: 'inventoryReport',
      machineId: daemon.machineId,
      inventory: fixtureInventory(),
    } as DaemonMessage)
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    // A Codex session on the daemon's machine, made live by the daemon's bind.
    let created: { sessionId: string } | undefined
    const createBy = Date.now() + 15_000
    while (!created) {
      try {
        created = (await cluster.session(holder, {
          op: 'create',
          machineId: daemon.machineId,
          agentKind: 'codex',
        })) as { sessionId: string }
      } catch (error) {
        if (Date.now() > createBy) throw error
        await delay(100)
      }
    }
    const { sessionId } = created
    await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'spawn' }> =>
        frame.type === 'spawn' && frame.sessionId === sessionId,
    )
    link.send({
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    const read = async (index: number) =>
      (await cluster.session(index, { op: 'read', sessionId })) as StoredSession
    const liveBy = Date.now() + 10_000
    while ((await read(holder)).status !== 'live' && Date.now() < liveBy) await delay(50)
    expect((await read(holder)).status).toBe('live')

    // The daemon parked it by count pressure; the holder applies the report.
    const parked = {
      kind: 'sessionEnded',
      body: { sessionId, end: { kind: 'parked', because: 'count', detail: 'idle cap' } },
    }
    const first = await reports.send([parked])
    expect(first.refused).toEqual([])
    expect((await read(holder)).status).toBe('hibernated')

    // The holder dies. The daemon, as if it never heard "saved", sends the same report again to
    // the other process: it is a repeat there, and the row is not touched again.
    await cluster.kill(holder)
    socket.terminate()
    const next = 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    expect(await reports.attach(link)).toMatchObject({ through: first.through })
    const again = await reports.sendNumbered([{ seq: first.through, ...parked }])
    expect(again.through).toBe(first.through)
    expect(again.refused).toEqual([])
    const counters = (await cluster.session(next, { op: 'reportCounters' })) as {
      kinds: Record<string, { applied: number; repeated: number }>
    }
    expect(counters.kinds.sessionEnded).toMatchObject({ applied: 0, repeated: 1 })
    expect((await read(next)).status).toBe('hibernated')
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
