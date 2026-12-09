/**
 * A park and its command are one write, and nothing about the command is kept in server memory
 * (POD-7756): when the process that hibernated a session dies right after the commit, the daemon
 * that connects to another process still receives the `session.park` command. The daemon is
 * played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryReportItems } from './test-support/machine-reports'

const DATABASE_ID = 'core-test-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]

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
const isSpawn =
  (sessionId: string) =>
  (frame: ControlMessage): frame is Extract<ControlMessage, { type: 'spawn' }> =>
    frame.type === 'spawn' && frame.sessionId === sessionId
const isPark =
  (id: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' && frame.kind === 'session.park' && frame.id === id

test.each([
  'sqlite',
  'pg',
] as const)('%s: a park whose process dies right after the commit reaches the daemon through another process', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 250 })
  try {
    const writer = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    let socket = await cluster.connectDaemon(writer, daemon, CAPS)
    let link = daemonOn(socket)
    const hello = async () => {
      link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
      link.send({
        type: 'machineSessionsHeld',
        requestId: (await link.waitFor(isHeldRequest)).requestId,
        sessions: [],
        otherDurableLabels: [],
      })
    }
    await hello()
    // What it can run, reported once: the server keeps it across links (POD-8005).
    const reports = daemonReportHistory(DATABASE_ID)
    await reports.attach(link)
    await reports.send(inventoryReportItems(fixtureInventory()))

    // A live, resumable session, created on the process that will park it.
    let created: { sessionId: string } | undefined
    const createBy = Date.now() + 15_000
    while (!created) {
      try {
        created = (await cluster.session(writer, {
          op: 'create',
          machineId: daemon.machineId,
          agentKind: 'claude-code',
        })) as { sessionId: string }
      } catch (error) {
        if (Date.now() > createBy) throw error
        await delay(100)
      }
    }
    const { sessionId } = created
    await link.waitFor(isSpawn(sessionId))
    link.send({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    link.send({
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-1' },
    } as DaemonMessage)
    const status = async (index: number) =>
      ((await cluster.session(index, { op: 'read', sessionId })) as { status?: string }).status
    const liveBy = Date.now() + 10_000
    while ((await status(writer)) !== 'live' && Date.now() < liveBy) await delay(50)
    const resumableBy = Date.now() + 10_000
    let parked: { answer: { ok: boolean; reason?: string }; parks: string[] } | undefined
    // The resume reference is a report the server applies on its own turn: retry the click
    // until the server has it, as a person would.
    while (!parked?.answer.ok && Date.now() < resumableBy) {
      parked = (await cluster.session(writer, { op: 'hibernate', sessionId })) as typeof parked
      if (!parked?.answer.ok) await delay(100)
    }
    expect(parked?.answer).toEqual({ ok: true })
    expect(parked?.parks).toHaveLength(1)
    const id = parked!.parks[0]!

    // The process that wrote the row and the command dies right after the commit.
    await cluster.kill(writer)
    socket.terminate()

    const other = 0
    expect(await status(other)).toBe('hibernated')
    socket = await cluster.connectDaemon(other, daemon, CAPS)
    link = daemonOn(socket)
    await hello()
    const command = await link.waitFor(isPark(id))
    expect(command.body).toMatchObject({ sessionId })
    // The ordering frames of the old park are not used.
    expect(
      link.frames.filter(
        (frame) =>
          (frame.type === 'kill' || frame.type === 'runtimeLifecycleRequest') &&
          frame.sessionId === sessionId,
      ),
    ).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
