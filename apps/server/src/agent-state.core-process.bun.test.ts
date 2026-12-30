/**
 * The daemon's agent state and observer identity reports across Core processes (POD-7682,
 * POD-7757): the server keeps nothing about them in memory, so after the process holding the
 * daemon's socket dies and the daemon reconnects to another one (on SQLite too: a second writer
 * of the file, POD-7704), the state value and the identity are applied once there, from the
 * database. Since
 * POD-7725 they are machine reports: the server's "saved through" is a row, so the process the
 * daemon reaches resumes the daemon's numbers, and a repeated number is only saved again. The
 * daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { type AgentRuntimeState, type AgentState, asSessionId } from '@podium/model'
import { CAP_TOPICS_V1, topicKey } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreSession } from './test-support/core-session-start'
import { openFeedClient, startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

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

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

/**
 * What the test's daemon offers: it reports agent state as machine reports, and lists the
 * sessions it holds.
 */
const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_SESSION_AGENT_STATE_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
]

interface StoredSession {
  status?: string
  agentState: AgentState | null
  workingMsTotal: number | null
  lease: { observationGeneration: number; providerSessionId: string | null } | null
  conversationBound: boolean
  neverBound: boolean
}

const working: AgentRuntimeState = {
  phase: 'working',
  since: '2026-12-01T10:00:05.000Z',
  workingMsTotal: 61_000,
  nativeSubagentCount: 1,
  turnStartedAt: '2026-12-01T10:00:00.000Z',
}

/** The same, as the server saves it. */
const stored: Partial<AgentState> = {
  state: 'working',
  since: working.since,
  workingMsTotal: 61_000,
  turnStartedAt: working.turnStartedAt!,
}

/** The daemon's observer identity report (POD-7757). */
const identityFor = (sessionId: string, generation: number, providerSessionId = 'thread-1') => ({
  kind: 'sessionObserverIdentity',
  body: {
    sessionId,
    provider: 'codex',
    providerSessionId,
    bindingVersion: 1,
    observerGeneration: generation,
  },
})

test.each([
  'sqlite',
  'pg',
] as const)('%s: the state value and the observer identity are applied once by whichever process holds the daemon', async (engine) => {
  // Hosted routing sends the daemon and the viewer to one machine process even when
  // a different process authenticated the viewer. The first holder serves only that role.
  const cluster = await startCoreTestCluster(engine, { roles: { 1: 'machine' } })
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, [...CAPS, CAP_TOPICS_V1])
    let link = daemonOn(socket)
    await reports.attach(link)
    // As a real daemon does right after its hello: what it can run.
    const reportInventory = async () => await reports.send(inventoryValueItems(fixtureInventory()))
    await reportInventory()
    // It holds nothing yet.
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    const bindFacts = {
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    } as const

    // A Codex session on the daemon's machine, made live by the daemon's bind. It is created on
    // the process holding the daemon's socket: a machine is online only on the process its
    // daemon is connected to. Creation waits until the link and its inventory have arrived.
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
    const { spawn, savedThrough } = await startCoreSession(
      link,
      reports,
      `database-${daemon.machineId}`,
      sessionId,
      bindFacts,
    )
    const read = async (index: number) =>
      (await cluster.session(index, { op: 'read', sessionId })) as StoredSession
    const until = Date.now() + 10_000
    while ((await read(0)).status !== 'live' && Date.now() < until) await delay(50)
    expect((await read(0)).status).toBe('live')
    const generation = spawn.observationGeneration ?? (await read(0)).lease?.observationGeneration
    expect(generation).toEqual(expect.any(Number))

    const route = cluster.route(holder)
    const viewer = await openFeedClient(route.clientSocketUrl, route.clientHeaders, {
      caps: [CAP_TOPICS_V1],
    })
    try {
      await viewer.frame('welcome')
      const key = topicKey('session.agentDetail', sessionId)
      const watch = (on: boolean) =>
        link.waitFor(
          (frame): frame is Extract<ControlMessage, { type: 'topicWatch' }> =>
            frame.type === 'topicWatch' && frame.key === key && frame.on === on,
        )
      viewer.socket.send(JSON.stringify({ type: 'topicSubscribe', key }))
      await watch(true)
      const payload = { line: 'Running checks', tasks: [] }
      link.send({ type: 'topicPublish', key, payload })
      expect(await viewer.frame('topicUpdate')).toMatchObject({ key, payload })
      viewer.socket.send(JSON.stringify({ type: 'topicUnsubscribe', key }))
      await watch(false)
    } finally {
      await viewer.close()
    }

    // The process holding the socket dies; the daemon reconnects to another one.
    await cluster.kill(holder)
    socket.terminate()
    const next = 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    // The process it reached resumes the daemon's report history from the database: the same
    // epoch, saved through the same number.
    const epoch = reports.epoch
    expect(await reports.attach(link)).toMatchObject({ epoch, through: savedThrough })
    await reportInventory()
    // The server asks the reconnected daemon for the sessions it holds (POD-7684). Its running
    // session, with the facts of its bind, is bound again on this process; no reattach is ordered.
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [
        {
          sessionId: asSessionId(sessionId),
          durableLabel: spawn.durableLabel ?? `podium-${sessionId}`,
          state: 'running',
          bind: bindFacts,
          ...(generation !== undefined ? { observerGeneration: generation } : {}),
        },
      ],
      otherDurableLabels: [],
    })
    await delay(300)
    // The held entry names the observer generation the lease now holds.
    const lease = (await read(next)).lease
    expect(lease).not.toBeNull()
    const current = lease!.observationGeneration

    // The state value: stored as told. The same report again (a repeated number) is saved
    // again and applied no second time; the same value under a new number changes nothing.
    const stateReport = { kind: 'sessionAgentState', body: { sessionId, state: working } }
    const first = await reports.send([stateReport])
    expect(first.refused).toEqual([])
    expect(await read(next)).toMatchObject({ agentState: stored, workingMsTotal: 61_000 })
    const again = await reports.sendNumbered([{ seq: first.through, ...stateReport }])
    expect(again.through).toBe(first.through)
    expect((await reports.send([stateReport])).refused).toEqual([])
    expect((await read(next)).agentState).toMatchObject(stored)

    // The observer identity: before it the conversation is not bound; it binds the lease of the
    // current generation. An older generation's is saved and changes nothing.
    expect(await read(next)).toMatchObject({
      lease: { providerSessionId: null },
      conversationBound: false,
    })
    if (current > 1) {
      expect((await reports.send([identityFor(sessionId, current - 1, 'older')])).refused).toEqual(
        [],
      )
      expect(await read(next)).toMatchObject({
        lease: { providerSessionId: null },
        conversationBound: false,
      })
    }
    expect((await reports.send([identityFor(sessionId, current)])).refused).toEqual([])
    expect(await read(next)).toMatchObject({
      lease: { observationGeneration: current, providerSessionId: 'thread-1' },
      conversationBound: true,
      neverBound: false,
    })
    // Every process reads the same rows: nothing about either report lives in one process.
    await cluster.start(holder)
    expect(await read(holder)).toMatchObject({
      agentState: stored,
      lease: { providerSessionId: 'thread-1' },
      conversationBound: true,
      neverBound: false,
    })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: reports that reach a process before its held list is applied are stored from the row', async (engine) => {
  // A real daemon sends its waiting reports right after the report handshake, before the server
  // has applied the held list. The process it reached has never loaded the session: the state
  // value and the identity are applied from the session's row there, not saved unapplied.
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, CAPS)
    let link = daemonOn(socket)
    await reports.attach(link)
    await reports.send(inventoryValueItems(fixtureInventory()))
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })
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
    const { spawn } = await startCoreSession(
      link,
      reports,
      `database-${daemon.machineId}`,
      sessionId,
      { cmd: 'codex', cwd: '/proj', agentKind: 'codex', geometry: { cols: 80, rows: 24 } },
    )
    const read = async (index: number) =>
      (await cluster.session(index, { op: 'read', sessionId })) as StoredSession
    // Only the holder reads before the move: the process the daemon moves to has never seen it.
    const until = Date.now() + 10_000
    while ((await read(holder)).status !== 'live' && Date.now() < until) await delay(50)
    const before = await read(holder)
    expect(before.status).toBe('live')
    const generation = spawn.observationGeneration ?? before.lease?.observationGeneration
    if (generation === undefined) throw new Error('no observer generation')

    await cluster.kill(holder)
    socket.terminate()
    const next = 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    // The held list is asked for and left unanswered: the reports go first.
    await link.waitFor(isHeldRequest)
    await reports.attach(link)
    const saved = await reports.send([
      { kind: 'sessionAgentState', body: { sessionId, state: working } },
      identityFor(sessionId, generation),
    ])
    expect(saved.refused).toEqual([])
    expect(await read(next)).toMatchObject({
      agentState: stored,
      workingMsTotal: 61_000,
      lease: { providerSessionId: 'thread-1' },
      conversationBound: true,
    })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
