/**
 * The daemon's agent state and checkpoint reports across Core processes (POD-7682): the server
 * keeps nothing about them in memory, so after the process holding the daemon's socket dies and
 * the daemon reconnects to another one (on SQLite: the one process, started again), the state
 * value and the checkpoint copy are applied once there, from the database. Since POD-7725 they
 * are machine reports: the server's "saved through" is a row, so the process the daemon reaches
 * resumes the daemon's numbers, and a repeated number is only saved again. The daemon is played
 * by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { type AgentRuntimeState, asSessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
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

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

/**
 * What the test's daemon offers: it reports agent state as machine reports, and lists the
 * sessions it holds.
 */
const CAPS = [CAP_SESSION_AGENT_STATE_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]

const isSpawn =
  (sessionId: string) =>
  (frame: ControlMessage): frame is Extract<ControlMessage, { type: 'spawn' }> =>
    frame.type === 'spawn' && frame.sessionId === sessionId

interface StoredSession {
  status?: string
  agentState: AgentRuntimeState | null
  workingMsTotal: number | null
  lease: { observationGeneration: number; checkpoint: SessionObservationCheckpointV1 | null } | null
}

const working: AgentRuntimeState = {
  phase: 'working',
  since: '2026-12-01T10:00:05.000Z',
  workingMsTotal: 61_000,
  nativeSubagentCount: 1,
  turnStartedAt: '2026-12-01T10:00:00.000Z',
}

function checkpointFor(sessionId: string, generation: number): SessionObservationCheckpointV1 {
  const cursor = { segmentId: 'rollout-1', components: { file: 12 } }
  return {
    schemaVersion: 1,
    podiumSessionId: sessionId,
    provider: 'codex',
    providerSessionId: 'thread-1',
    bindingVersion: 1,
    lifecycleObservationGeneration: generation,
    providerCursor: cursor,
    bootstrapCursor: cursor,
    lastAcceptedLiveCursor: null,
    turnEpoch: 1,
    providerTurnId: null,
    providerPromptId: null,
    turnState: working,
    terminalFence: null,
    providerAt: null,
    acceptedAt: '2026-12-01T10:00:05.000Z',
    lastLiveReceiptAt: null,
    lastTransitionId: 'snapshot-1',
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: the state value and the checkpoint copy are applied once by whichever process holds the daemon', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, CAPS)
    let link = daemonOn(socket)
    await reports.attach(link)
    // As a real daemon does right after its hello: what it can run.
    const reportInventory = () =>
      link.send({
        type: 'inventoryReport',
        machineId: daemon.machineId,
        inventory: fixtureInventory(),
      } as DaemonMessage)
    reportInventory()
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
    const bind = (sessionId: string) =>
      link.send({ type: 'bind', sessionId, ...bindFacts } as DaemonMessage)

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
    const spawn = await link.waitFor(isSpawn(sessionId))
    bind(sessionId)
    const read = async (index: number) =>
      (await cluster.session(index, { op: 'read', sessionId })) as StoredSession
    const until = Date.now() + 10_000
    while ((await read(0)).status !== 'live' && Date.now() < until) await delay(50)
    expect((await read(0)).status).toBe('live')
    const generation = spawn.observationGeneration ?? (await read(0)).lease?.observationGeneration
    expect(generation).toEqual(expect.any(Number))

    // The process holding the socket dies; the daemon reconnects to another one.
    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    // The process it reached resumes the daemon's report history from the database: the same
    // epoch, saved through the same number.
    const epoch = reports.epoch
    expect(await reports.attach(link)).toMatchObject({ epoch, through: 0 })
    reportInventory()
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
    expect(await read(next)).toMatchObject({ agentState: working, workingMsTotal: 61_000 })
    const again = await reports.sendNumbered([{ seq: first.through, ...stateReport }])
    expect(again.through).toBe(first.through)
    expect((await reports.send([stateReport])).refused).toEqual([])
    expect((await read(next)).agentState).toEqual(working)

    // The checkpoint copy: stored on the lease for the current generation; an older one is saved
    // and changes nothing.
    const checkpoint = checkpointFor(sessionId, current)
    await reports.send([
      {
        kind: 'sessionObservationCheckpoint',
        body: {
          sessionId,
          provider: 'codex',
          providerSessionId: 'thread-1',
          bindingVersion: 1,
          observerGeneration: current,
          checkpoint,
          outcome: 'snapshot_applied',
        },
      },
    ])
    expect((await read(next)).lease?.checkpoint).toEqual(checkpoint)
    if (current > 1) {
      await reports.send([
        {
          kind: 'sessionObservationCheckpoint',
          body: {
            sessionId,
            provider: 'codex',
            providerSessionId: 'thread-1',
            bindingVersion: 1,
            observerGeneration: current - 1,
            checkpoint: { ...checkpointFor(sessionId, current - 1), lastTransitionId: 'older' },
            outcome: 'live_transition_accepted',
          },
        },
      ])
      expect((await read(next)).lease?.checkpoint).toEqual(checkpoint)
    }
    // Every process reads the same rows: nothing about either report lives in one process.
    if (engine === 'pg') {
      await cluster.start(holder)
      expect(await read(holder)).toMatchObject({ agentState: working, lease: { checkpoint } })
    }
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
  // value and the checkpoint copy are applied from the session's row there, not saved unapplied.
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
    const spawn = await link.waitFor(isSpawn(sessionId))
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
    // Only the holder reads before the move: the process the daemon moves to has never seen it.
    const until = Date.now() + 10_000
    while ((await read(holder)).status !== 'live' && Date.now() < until) await delay(50)
    const before = await read(holder)
    expect(before.status).toBe('live')
    const generation = spawn.observationGeneration ?? before.lease?.observationGeneration
    if (generation === undefined) throw new Error('no observer generation')

    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    // The held list is asked for and left unanswered: the reports go first.
    await link.waitFor(isHeldRequest)
    await reports.attach(link)
    const checkpoint = checkpointFor(sessionId, generation)
    const saved = await reports.send([
      { kind: 'sessionAgentState', body: { sessionId, state: working } },
      {
        kind: 'sessionObservationCheckpoint',
        body: {
          sessionId,
          provider: 'codex',
          providerSessionId: 'thread-1',
          bindingVersion: 1,
          observerGeneration: generation,
          checkpoint,
          outcome: 'snapshot_applied',
        },
      },
    ])
    expect(saved.refused).toEqual([])
    expect(await read(next)).toMatchObject({
      agentState: working,
      workingMsTotal: 61_000,
      lease: { checkpoint },
    })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
