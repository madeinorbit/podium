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
import { startCoreSession } from './test-support/core-session-start'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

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
    let mark = 0
    const hello = async () => {
      link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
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
    await reports.send(inventoryValueItems(fixtureInventory()))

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
    const { command: start } = await startCoreSession(link, reports, DATABASE_ID, sessionId, {
      cmd: 'claude',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    mark = start.seq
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
    await reports.attach(link)
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })
    await reports.send([
      {
        kind: 'machineCommandResult',
        body: {
          epoch: 0,
          id,
          state: 'failed',
          reason: 'the session’s process did not confirm its end',
        },
      },
    ])
    const through = (index: number) =>
      cluster.client(index) as unknown as {
        effects: { list: { query(input: unknown): Promise<ParkRecordReply[]> } }
      }
    const failed = await through(other).effects.list.query({ sessionId })
    expect(failed).toHaveLength(1)
    expect(failed[0]!.record.effect).toMatchObject({ status: 'failed', error: { code: 'failed' } })
    await cluster.start(writer)
    expect(await through(writer).effects.list.query({ sessionId })).toEqual(failed)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

interface ParkRecordReply {
  record: {
    id: string
    machineId: string
    target: { kind: string; id: string }
    effect: { status: string; error?: { code: string; message: string } }
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: an api process reads and dismisses a park failure after every process restarts', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    roles: { 0: 'api', 1: 'machine' },
    wakeUpPollMs: 250,
    env: { PODIUM_DEVELOPMENT: '1' },
  })
  try {
    const api = 0
    const machine = 1
    const { code } = (await cluster.session(machine, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(machine, code)
    const sessionId = 'session-park-failure'
    // A real resumable row; no session object is ever seeded in the api process.
    await cluster.sessionRow(machine, {
      op: 'seed',
      row: {
        sessionId,
        machineId: daemon.machineId,
        status: 'live',
        resume: { kind: 'claude-session', value: 'native-park-failure' },
      },
    })
    // Load the machine process's resident sessions as it would at boot.
    await cluster.stop(machine)
    await cluster.start(machine)
    let socket = await cluster.connectDaemon(machine, daemon, CAPS)
    let link = daemonOn(socket)
    const reports = daemonReportHistory(DATABASE_ID)
    await reports.attach(link)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [
        {
          sessionId,
          durableLabel: `podium-${sessionId}`,
          state: 'running',
          bind: {
            cmd: 'claude',
            cwd: '/core-test',
            agentKind: 'claude-code',
            geometry: { cols: 80, rows: 24 },
          },
        },
      ],
      otherDurableLabels: [],
    })
    const client = () =>
      cluster.client(api) as unknown as {
        sessions: { hibernate: { mutate(input: unknown): Promise<{ ok: boolean }> } }
        effects: {
          list: { query(input: unknown): Promise<ParkRecordReply[]> }
          wait: { query(input: unknown): Promise<ParkRecordReply> }
        }
        sync: { submit: { mutate(input: unknown): Promise<{ outcome: string }> } }
      }
    expect(await client().sessions.hibernate.mutate({ sessionId })).toMatchObject({ ok: true })
    const parked = await link.waitFor(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.park' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )
    expect(await client().effects.list.query({ sessionId })).toEqual([])

    // The process has not ended. Every server process stops with its park still open.
    socket.terminate()
    await cluster.stop(machine)
    await cluster.stop(api)
    await cluster.start(api)
    await cluster.start(machine)
    expect(await client().effects.list.query({ sessionId })).toEqual([])

    socket = await cluster.connectDaemon(machine, daemon, CAPS)
    link = daemonOn(socket)
    await reports.attach(link)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    const command = await link.waitFor(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' && frame.id === parked.id,
    )
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })
    await reports.send([
      { kind: 'machineCommandStarted', body: { epoch: 0, id: command.id } },
      {
        kind: 'machineCommandResult',
        body: {
          epoch: 0,
          id: command.id,
          state: 'failed',
          reason: 'the session’s process did not confirm its end',
          result: { wasRunning: true },
        },
      },
    ])
    const listed = await client().effects.list.query({ sessionId })
    expect(listed).toHaveLength(1)
    const record = listed[0]!.record
    expect(record).toMatchObject({
      machineId: daemon.machineId,
      target: { kind: 'session', id: sessionId },
      effect: { status: 'failed', error: { code: 'failed' } },
    })
    expect(record.effect.error?.message).toContain('Resume the session and end it again')
    expect((await client().effects.wait.query({ id: record.id, waitMs: 0 })).record).toEqual(record)
    expect(await cluster.apiAlone(api, { op: 'resident', sessionId })).toEqual({ resident: false })
    expect(
      await client().sync.submit.mutate({
        mutationId: `mut_${crypto.randomUUID()}`,
        command: 'effects.dismiss',
        version: 1,
        input: { id: record.id },
      }),
    ).toMatchObject({ outcome: 'applied' })
    expect(await client().effects.list.query({ sessionId })).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
