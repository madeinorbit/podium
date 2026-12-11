/**
 * Machine commands across Core processes (POD-7688): nothing about a command is held in server
 * memory, so a command created through one process reaches a daemon connected to another, with
 * the wake-up signals dropped too (the hand-over's poll delivers), and its result is applied once
 * after the process holding the socket is killed and the daemon reconnects elsewhere. Its start
 * and result reach the server as machine reports (POD-7725). On SQLite the other process is a
 * second writer of the file (POD-7704). The same nudge carries a machine setting changed
 * on one process to a daemon connected to another. The daemon is played by the test on a raw
 * socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
  MACHINE_SETTINGS_CAPABILITY,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'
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

/** The test's daemon runs machine commands and reports their start and result. */
const COMMAND_CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1]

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
    const reports = daemonReportHistory(DATABASE_ID)
    let socket = await cluster.connectDaemon(holder, daemon, COMMAND_CAPS)
    let link = daemonOn(socket)
    await reports.attach(link)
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
    const startedReport = {
      kind: 'machineCommandStarted',
      body: { epoch: 0, id: 'effect:one' },
    }
    const started = await reports.send([startedReport])
    expect(await stateOf(cluster, 0, 'effect:one')).toBe('running')

    // The process holding the socket dies while the command runs on the machine.
    await cluster.kill(holder)
    socket.terminate()
    const next = 0
    socket = await cluster.connectDaemon(next, daemon, COMMAND_CAPS)
    link = daemonOn(socket)
    await reports.attach(link)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 1 })
    // The batch the dead process saved arrives again, at another process: it is a
    // repeat by its number there, and nothing of it is applied a second time (POD-7725 AC 2).
    const resent = await reports.sendNumbered([{ seq: started.through, ...startedReport }])
    expect(resent.through).toBeGreaterThanOrEqual(started.through)
    const counters = (await cluster.session(next, { op: 'reportCounters' })) as {
      kinds: Record<string, { applied: number; repeated: number }>
    }
    expect(counters.kinds.machineCommandStarted).toMatchObject({ applied: 0, repeated: 1 })
    const result = {
      kind: 'machineCommandResult',
      body: { epoch: 0, id: 'effect:one', state: 'succeeded', result: { echo: 1 } },
    }
    const saved = await reports.send([result])
    // The same report again (its number repeated) is saved and applied no second time; a later
    // report of another end does not win either.
    await reports.sendNumbered([{ seq: saved.through, ...result }])
    await reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch: 0, id: 'effect:one', state: 'failed', reason: 'a repeat must not win' },
      },
    ])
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
      // The change is made on process 0 and the socket is on process 1: the change nudges
      // process 1, which sends it (on SQLite, a second writer of the file: POD-7704).
      const result = await cluster.changeTestSetting(0, daemon.machineId, {
        revision: 1,
        value: { minutes: 30 },
      })
      expect(result).toBe('not-connected')
      // Its own key: the server's hibernation setting goes out at revision 1 on connect too.
      const set = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSettingSet' }> =>
          frame.type === 'machineSettingSet' &&
          frame.key === TEST_MACHINE_SETTING &&
          frame.revision === 1,
      )
      expect(set).toMatchObject({
        scope: 'machine',
        scopeId: daemon.machineId,
        key: TEST_MACHINE_SETTING,
        value: { minutes: 30 },
      })
      // The sending process records the revision after the frame is out, in its own commit:
      // wait for it rather than race it (a second writer of a SQLite file may wait its turn).
      const until = Date.now() + 5_000
      while (
        ((await cluster.readTestSettingState(0, daemon.machineId)) as { sentRevision?: number })
          ?.sentRevision !== 1 &&
        Date.now() < until
      ) {
        await delay(25)
      }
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
