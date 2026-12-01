/**
 * Machine commands across Core processes (POD-7688): nothing about a command is held in server
 * memory, so a command created through one process reaches a daemon connected to another, with
 * the wake-up signals dropped too (the hand-over's poll delivers), and its result is applied once
 * after the process holding the socket is killed and the daemon reconnects elsewhere. On SQLite
 * the one process is killed and started again. The same nudge carries a machine setting changed
 * on one process to a daemon connected to another. The daemon is played by the test on a raw
 * socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  type DaemonMessage,
  MACHINE_SETTINGS_CAPABILITY,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { TEST_MACHINE_SETTING } from './test-support/machine-setting-test-keys'

const DATABASE_ID = 'core-test-daemon-db'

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

const isCommand =
  (id: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' && frame.id === id

const isConfirm =
  (deliveryId: string) =>
  (frame: ControlMessage): frame is Extract<ControlMessage, { type: 'daemonReportConfirmed' }> =>
    frame.type === 'daemonReportConfirmed' && frame.deliveryId === deliveryId

const stateOf = async (
  cluster: Awaited<ReturnType<typeof startCoreTestCluster>>,
  index: number,
  commandId: string,
) =>
  (
    (await cluster.machineCommand(index, { op: 'get', commandId })) as
      | { state?: string }
      | undefined
  )?.state

test.each([
  'sqlite',
  'pg',
] as const)('%s: a command reaches the daemon through any process and its result is applied once', async (engine) => {
  // A short poll, so the hand-over's healing of a dropped wake-up fits the test.
  const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 250 })
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    // The process that will hold the socket hears no wake-up signal: only its poll tells it.
    await cluster.setWakeUpsDropped(holder, true)
    let socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_COMMANDS_V1])
    let link = daemonOn(socket)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
    await delay(300)

    // Created through process 0; on Postgres the socket is on process 1.
    await cluster.machineCommand(0, {
      op: 'create',
      command: { id: 'effect:one', machineId: daemon.machineId, partition: 's1', body: { n: 1 } },
    })
    const sent = await link.waitFor(isCommand('effect:one'))
    expect(sent).toMatchObject({ seq: 1, after: 0, epoch: 0, kind: 'test.probe', body: { n: 1 } })
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 1 })
    link.send({
      type: 'machineCommandStarted',
      deliveryId: 'start-one',
      epoch: 0,
      id: 'effect:one',
    })
    await link.waitFor(isConfirm('start-one'))
    expect(await stateOf(cluster, 0, 'effect:one')).toBe('running')

    // The process holding the socket dies while the command runs on the machine.
    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    socket = await cluster.connectDaemon(next, daemon, [CAP_MACHINE_COMMANDS_V1])
    link = daemonOn(socket)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 1 })
    link.send({
      type: 'machineCommandResult',
      deliveryId: 'result-one',
      epoch: 0,
      id: 'effect:one',
      state: 'succeeded',
      result: { echo: 1 },
    })
    await link.waitFor(isConfirm('result-one'))
    // The same report again changes nothing, and is confirmed again.
    link.send({
      type: 'machineCommandResult',
      deliveryId: 'result-one-again',
      epoch: 0,
      id: 'effect:one',
      state: 'failed',
      reason: 'a repeat must not win',
    })
    await link.waitFor(isConfirm('result-one-again'))
    expect(
      await cluster.machineCommand(next, { op: 'get', commandId: 'effect:one' }),
    ).toMatchObject({ state: 'succeeded', result: { echo: 1 } })
    // Nothing was sent twice: the command was received before the kill.
    expect(link.frames.filter((frame) => frame.type === 'machineCommand')).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: a setting changed on one process reaches a daemon connected to another', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 250, machineSettings: true })
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(holder, daemon, [MACHINE_SETTINGS_CAPABILITY])
    try {
      const link = daemonOn(socket)
      link.send({ type: 'machineSettingsHeld', complete: true, settings: [] })
      await delay(300)
      // On Postgres the change is made on process 0 and the socket is on process 1: the change
      // nudges process 1, which sends it. On SQLite the one process sends it at once.
      const result = await cluster.changeTestSetting(0, daemon.machineId, {
        revision: 1,
        value: { minutes: 30 },
      })
      expect(result).toBe(engine === 'pg' ? 'not-connected' : 'sent')
      const set = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSettingSet' }> =>
          frame.type === 'machineSettingSet' && frame.revision === 1,
      )
      expect(set).toMatchObject({
        scope: 'machine',
        scopeId: daemon.machineId,
        key: TEST_MACHINE_SETTING,
        value: { minutes: 30 },
      })
      expect(await cluster.readTestSettingState(0, daemon.machineId)).toMatchObject({
        sentRevision: 1,
      })
    } finally {
      socket.terminate()
    }
  } finally {
    await cluster.close()
  }
}, 120_000)
