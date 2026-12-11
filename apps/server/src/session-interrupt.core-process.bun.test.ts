/**
 * A STOP MADE THROUGH AN API PROCESS ENDS WITH ITS MACHINE COMMAND IN ANOTHER (POD-7675,
 * POD-8016), on both engines. Process A has only the `api` role and holds no session object and
 * no daemon link; process M has the `machine` role and the daemon's socket. The daemon is played
 * by the test on a raw socket.
 *
 * A person's `effects.create` of a `session.interrupt` reaches A. Its unit of work, on rows, asks
 * back the send the machine holds (a `session.retract`) and stores the record and its command;
 * M hands both to the daemon. A is then killed before the daemon's result, and the result,
 * reported to M, ends the record there with the daemon's outcome: nothing about a stop lives in
 * the process that created it.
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
import { startCoreSession } from './test-support/core-session-start'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

const DATABASE_ID = 'core-test-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]
/** The api process (it signs the fixture's browser in) and the machine process. */
const A = 0
const M = 1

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
const isCommand =
  (kind: string, sessionId: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' &&
    frame.kind === kind &&
    (frame.body as { sessionId?: string }).sessionId === sessionId

test.each([
  'sqlite',
  'pg',
] as const)('%s: a stop made through the api process asks the held send back, and ends with the result the daemon reports to the machine process after the api process died', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { roles: { [A]: 'api', [M]: 'machine' } })
  try {
    // Paired on the machine process: an api process answers `machines.pairingCode` with 503.
    const { code } = (await cluster.session(M, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(M, code)
    const reports = daemonReportHistory(DATABASE_ID)
    const socket = await cluster.connectDaemon(M, daemon, CAPS)
    const link = daemonOn(socket)
    await reports.attach(link)
    await reports.send(inventoryValueItems(fixtureInventory()))
    let mark = 0
    const received = (command: MachineCommandMessage) => {
      mark = Math.max(mark, command.seq)
      link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
    }
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })

    // A live Codex session on the daemon's machine.
    let created: { sessionId: string } | undefined
    const createBy = Date.now() + 15_000
    while (!created) {
      try {
        created = (await cluster.session(M, {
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
    const bindFacts = {
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    } as const
    const started = await startCoreSession(link, reports, DATABASE_ID, sessionId, bindFacts)
    mark = Math.max(mark, started.command.seq)
    const until = Date.now() + 10_000
    const status = async () =>
      ((await cluster.session(M, { op: 'read', sessionId })) as { status?: string }).status
    while ((await status()) !== 'live' && Date.now() < until) await delay(50)
    expect(await status()).toBe('live')

    // A send queued for it, handed to the machine: the machine holds it.
    const rowId = `q-${randomUUID()}`
    await cluster.session(M, {
      op: 'queuedInput',
      input: { action: 'queue', sessionId, text: 'pull me back', id: rowId },
    })
    received(await link.waitFor(isCommand('session.deliver', sessionId)))

    // The stop, made through the api process: it names no turn, so it pulls the send back.
    const effectId = mintDeviceId('eff_')
    const reply = await cluster.client(A).sync.submit.mutate({
      mutationId: asMutationId(`mut_stop_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id: effectId,
        kind: 'session.interrupt',
        target: { kind: 'session', id: sessionId },
        input: {},
      },
    })
    expect(reply.outcome).toBe('applied')
    // The machine process hands over the retract of the held send and the stop.
    const retract = await link.waitFor(isCommand('session.retract', sessionId))
    expect(retract.body).toMatchObject({ sessionId, rowId })
    const command = await link.waitFor(isCommand('session.interrupt', sessionId))
    expect(command).toMatchObject({ id: `effect:${effectId}`, body: { sessionId } })
    received(retract)
    received(command)
    const effect = async (index: number) =>
      (await cluster.session(index, { op: 'effect', effectId })) as {
        status: string
        result: unknown
      } | null
    expect((await effect(M))?.status).toMatch(/^(pending|running)$/)

    // The api process dies before the result; the daemon reports it to the machine process.
    await cluster.kill(A)
    const saved = await reports.send([
      { kind: 'machineCommandStarted', body: { epoch: 0, id: command.id } },
      {
        kind: 'machineCommandResult',
        body: { epoch: 0, id: command.id, state: 'succeeded', result: { ended: 'stopped' } },
      },
    ])
    expect(saved.refused).toEqual([])

    // The record ends with the daemon's outcome, on the process that heard it.
    const settledBy = Date.now() + 10_000
    while (/^(pending|running)$/.test((await effect(M))?.status ?? '') && Date.now() < settledBy)
      await delay(50)
    expect(await effect(M)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    // Handed over once.
    expect(link.frames.filter(isCommand('session.interrupt', sessionId))).toHaveLength(1)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
