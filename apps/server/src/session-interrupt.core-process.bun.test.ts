/**
 * A stop's record ends with its machine command across Core processes (POD-7675): the server
 * keeps nothing about a stop in memory, so when the process that created the stop dies before
 * the daemon's result, the result arrives at another process (on SQLite: the one process, started
 * again) and the record ends there with the daemon's outcome. The daemon is played by the test
 * on a raw socket.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, mintDeviceId } from '@podium/model'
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
import { daemonReportHistory } from './test-support/machine-reports'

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
const isStop =
  (sessionId: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' &&
    frame.kind === 'session.interrupt' &&
    (frame.body as { sessionId?: string }).sessionId === sessionId
const TURN = '2026-12-02T10:00:00.000Z'

test.each([
  'sqlite',
  'pg',
] as const)('%s: a stop created on a process that dies ends with the result the daemon reports to another', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(DATABASE_ID)
    let socket = await cluster.connectDaemon(holder, daemon, CAPS)
    let link = daemonOn(socket)
    await reports.attach(link)
    // As a real daemon does after its hello: what it can run, and the last command it received.
    const hello = (mark: number) => {
      link.send({
        type: 'inventoryReport',
        machineId: daemon.machineId,
        inventory: fixtureInventory(),
      } as DaemonMessage)
      link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
    }
    hello(0)
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })

    // A live Codex session on the daemon's machine, created on the process holding its socket.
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
    const bindFacts = {
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    } as const
    link.send({ type: 'bind', sessionId, ...bindFacts } as DaemonMessage)
    const until = Date.now() + 10_000
    const status = async () =>
      ((await cluster.session(holder, { op: 'read', sessionId })) as { status?: string }).status
    while ((await status()) !== 'live' && Date.now() < until) await delay(50)
    expect(await status()).toBe('live')

    // The stop, made through the process that is about to die.
    const effectId = mintDeviceId('eff_')
    const reply = await cluster.client(holder).sync.submit.mutate({
      mutationId: asMutationId(`mut_stop_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id: effectId,
        kind: 'session.interrupt',
        target: { kind: 'session', id: sessionId },
        input: { turn: TURN },
      },
    })
    expect(reply.outcome).toBe('applied')
    const command = await link.waitFor(isStop(sessionId))
    expect(command).toMatchObject({ id: `effect:${effectId}`, body: { sessionId, turn: TURN } })
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })
    const effect = async (index: number) =>
      (await cluster.session(index, { op: 'effect', effectId })) as {
        status: string
        result: unknown
      } | null
    expect((await effect(holder))?.status).toBe('running')

    // The creating process dies before the result; the daemon reconnects to another one.
    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    socket = await cluster.connectDaemon(next, daemon, CAPS)
    link = daemonOn(socket)
    await reports.attach(link)
    hello(command.seq)
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [
        {
          sessionId,
          durableLabel: spawn.durableLabel ?? `podium-${sessionId}`,
          state: 'running',
          bind: bindFacts,
        },
      ],
      otherDurableLabels: [],
    } as DaemonMessage)
    const saved = await reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch: 0, id: command.id, state: 'succeeded', result: { ended: 'stopped' } },
      },
    ])
    expect(saved.refused).toEqual([])

    // The record ends with the daemon's outcome, on the process that heard it.
    const settledBy = Date.now() + 10_000
    while ((await effect(next))?.status === 'running' && Date.now() < settledBy) await delay(50)
    expect(await effect(next)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    // Not handed over again: it was received before the kill.
    expect(link.frames.filter(isStop(sessionId))).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
