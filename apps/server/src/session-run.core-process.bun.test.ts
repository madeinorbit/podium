/**
 * A RUN OUTLIVES THE PROCESS THAT ASKED FOR IT (POD-7680 part A). The server keeps nothing about
 * a `session.run` command in memory: the wish, the command and the result are rows. So the
 * process that created a run may die before its result, and the result settles the session at
 * another process (on SQLite: the one process, started again); two processes asking for the same
 * revision at once make one command; and a message queued for a parked session still wakes it
 * after a restart between the queueing and the start. A credential's restart of a live session
 * (POD-7759) is the same command: its result settles the session wherever it is heard. The daemon
 * is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, asSessionId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'

type CoreTestCluster = Awaited<ReturnType<typeof startCoreTestCluster>>

import { fixtureInventory } from './test-support/daemon-inventory'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'
import {
  QUEUED_WAKE_ROW,
  QUEUED_WAKE_SCENARIO,
  QUEUED_WAKE_SESSION,
  QUEUED_WAKE_TEXT,
} from './test-support/queued-wake'

const DATABASE_ID = 'core-test-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]
const RESUME = { kind: 'claude-session', value: 'native-core' }
const CWD = '/core-test'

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
type Link = ReturnType<typeof daemonOn>

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'
const isRun =
  (sessionId: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' &&
    frame.kind === 'session.run' &&
    (frame.body as { sessionId?: string }).sessionId === sessionId
const isMaterial =
  (requestId: string) =>
  (frame: ControlMessage): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
    frame.type === 'sessionStartMaterial' && frame.requestId === requestId

type Row = {
  status?: string
  lifecycle?: { revision: number; observedRevision: number; failure: string | null } | null
} | null

/** Connects the daemon to a process and says what a real daemon says after its hello. */
async function connect(
  cluster: CoreTestCluster,
  index: number,
  daemon: CoreTestDaemon,
  reports: ReturnType<typeof daemonReportHistory>,
  mark: number,
  held: { sessionId: string; state: 'running' | 'starting' }[] = [],
): Promise<{ socket: WebSocket; link: Link }> {
  const socket = await cluster.connectDaemon(index, daemon, CAPS)
  const link = daemonOn(socket)
  await reports.attach(link)
  await reports.send(inventoryValueItems(fixtureInventory()))
  link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
  // The daemon holds nothing yet, unless the test says what runs: the run has not reached its
  // start.
  link.send({
    type: 'machineSessionsHeld',
    requestId: (await link.waitFor(isHeldRequest)).requestId,
    sessions: held.map((entry) => ({
      sessionId: asSessionId(entry.sessionId),
      durableLabel: `podium-${entry.sessionId}`,
      state: entry.state,
      ...(entry.state === 'running'
        ? { bind: { cmd: 'claude', cwd: CWD, agentKind: 'claude-code' as const } }
        : {}),
    })),
    otherDurableLabels: [],
  })
  return { socket, link }
}

async function seedParked(cluster: CoreTestCluster, daemon: CoreTestDaemon): Promise<string> {
  const sessionId = randomUUID()
  await cluster.sessionRow(0, {
    op: 'seed',
    row: { sessionId, machineId: daemon.machineId, status: 'hibernated', resume: RESUME },
  })
  return sessionId
}

async function wishRunning(cluster: CoreTestCluster, index: number, sessionId: string) {
  const row = (await cluster.sessionRow(index, { op: 'read', sessionId })) as Row
  const reply = await cluster.client(index).sync.submit.mutate({
    mutationId: asMutationId(`mut_run_${randomUUID()}`),
    command: 'records.session.edit',
    version: 1,
    input: {
      id: sessionId,
      patch: { desired: 'running' },
      expectedRevision: row?.lifecycle?.revision ?? 1,
    },
  })
  expect(reply.outcome).toBe('applied')
}

async function until(what: string, check: () => Promise<boolean>, timeoutMs = 15_000) {
  const by = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > by) throw new Error(`timed out waiting for ${what}`)
    await delay(50)
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a run created on a process that dies settles the session at the process that hears its result', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(DATABASE_ID)
    let { socket, link } = await connect(cluster, holder, daemon, reports, 0)
    const sessionId = await seedParked(cluster, daemon)

    // The wish, written through the process that is about to die; its pass creates the run.
    await wishRunning(cluster, holder, sessionId)
    const command = await link.waitFor(isRun(sessionId))
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })

    // The creating process dies before the daemon asked for anything; the daemon reconnects.
    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    ;({ socket, link } = await connect(cluster, next, daemon, reports, command.seq))

    // The run goes on at the other process: the start material, the bind, the one result.
    const requestId = `material-${randomUUID()}`
    link.send({
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: command.id,
      sessionId,
      cwd: CWD,
    } as DaemonMessage)
    expect(await link.waitFor(isMaterial(requestId))).toMatchObject({ ok: true })
    link.send({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: CWD,
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    const saved = await reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch: 0, id: command.id, state: 'succeeded', result: { cwd: CWD } },
      },
    ])
    expect(saved.refused).toEqual([])

    const row = async () => (await cluster.sessionRow(next, { op: 'read', sessionId })) as Row
    await until('the session to be live and its wish observed', async () => {
      const now = await row()
      return now?.status === 'live' && now.lifecycle?.observedRevision === now.lifecycle?.revision
    })
    expect((await row())?.lifecycle?.failure ?? null).toBeNull()
    // Handed over once: it was received before the kill.
    expect(link.frames.filter(isRun(sessionId))).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

test('pg: two processes asking for the same revision at once make one run command', async () => {
  const cluster = await startCoreTestCluster('pg')
  try {
    expect(cluster.size).toBeGreaterThan(1)
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(DATABASE_ID)
    const { socket, link } = await connect(cluster, 0, daemon, reports, 0)
    const sessionId = await seedParked(cluster, daemon)

    // The wish's own pass, and a pass on every process at the same moment.
    const passes: Promise<unknown>[] = [wishRunning(cluster, 0, sessionId)]
    for (let index = 0; index < cluster.size; index++) {
      passes.push(cluster.session(index, { op: 'reconcile', sessionId }))
      passes.push(cluster.session(index, { op: 'reconcile', sessionId }))
    }
    await Promise.allSettled(passes)
    for (let index = 0; index < cluster.size; index++) {
      await cluster.session(index, { op: 'reconcile', sessionId })
    }
    const command = await link.waitFor(isRun(sessionId))
    await delay(500)
    expect(link.frames.filter(isRun(sessionId)).map((frame) => frame.id)).toEqual([command.id])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

type QueuedWakeState = {
  queued: { id: string; text: string }[]
  runs: { id: string; state: string }[]
}

for (const crash of [false, true]) {
  test.each([
    'sqlite',
    'pg',
  ] as const)(`%s: queued wake ${crash ? 'survives SIGKILL immediately after its commit' : 'waits for an offline machine'} and types the saved text`, async (engine) => {
    const cluster = await startCoreTestCluster(engine)
    try {
      const holder = cluster.size - 1
      const daemon = await cluster.enrollDaemon(0)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: QUEUED_WAKE_SCENARIO,
        machineId: daemon.machineId,
      })
      if (crash) {
        // No wait for the command: the child stops synchronously at the
        // queueing COMMIT, before the wake-up signal or any delivery.
        expect(
          await cluster.session(holder, {
            op: 'queuedWake',
            action: 'queue',
            holdAfterCommit: true,
          }),
        ).toBe('committed')
        await cluster.kill(holder)
        await cluster.start(holder)
      } else {
        await cluster.effectOnce(holder, { op: 'trigger', scenario: QUEUED_WAKE_SCENARIO })
      }
      const saved = (await cluster.session(holder, {
        op: 'queuedWake',
        action: 'state',
      })) as QueuedWakeState
      expect(saved.queued).toMatchObject([{ id: QUEUED_WAKE_ROW, text: QUEUED_WAKE_TEXT }])
      expect(saved.runs).toMatchObject([{ state: 'waiting' }])

      // Only now does the machine connect. It starts the saved command and
      // proves custody of the exact text through the ordinary send receipt.
      const reports = daemonReportHistory(DATABASE_ID)
      const { socket, link } = await connect(cluster, holder, daemon, reports, 0)
      try {
        const command = await link.waitFor(isRun(QUEUED_WAKE_SESSION), 30_000)
        expect(command.id).toBe(saved.runs[0]!.id)
        expect(command.body).toMatchObject({
          sessionId: QUEUED_WAKE_SESSION,
          wish: { origin: 'queued-message' },
        })
        link.send({
          type: 'machineCommandsReceived',
          databaseId: DATABASE_ID,
          epoch: 0,
          mark: command.seq,
        })
        const requestId = `material-${randomUUID()}`
        link.send({
          type: 'sessionStartMaterialRequest',
          requestId,
          commandId: command.id,
          sessionId: QUEUED_WAKE_SESSION,
          cwd: CWD,
        } as DaemonMessage)
        expect(await link.waitFor(isMaterial(requestId))).toMatchObject({ ok: true })
        link.send({
          type: 'bind',
          sessionId: QUEUED_WAKE_SESSION,
          cmd: 'claude',
          cwd: CWD,
          agentKind: 'claude-code',
          geometry: { cols: 80, rows: 24 },
        } as DaemonMessage)
        const result = await reports.send([
          {
            kind: 'machineCommandResult',
            body: { epoch: 0, id: command.id, state: 'succeeded', result: { cwd: CWD } },
          },
        ])
        expect(result.refused).toEqual([])
        // The delivery (POD-8062), numbered after the run in its partition.
        const input = await link.waitFor(
          (frame): frame is MachineCommandMessage =>
            frame.type === 'machineCommand' &&
            frame.kind === 'session.deliver' &&
            (frame.body as { rowId?: string }).rowId === QUEUED_WAKE_ROW,
        )
        expect(input.seq).toBeGreaterThan(command.seq)
        link.send({
          type: 'machineCommandsReceived',
          databaseId: DATABASE_ID,
          epoch: 0,
          mark: input.seq,
        })
        const readId = `read-${input.id}`
        link.send({
          type: 'machineCommandFileRead',
          requestId: readId,
          commandId: input.id,
          name: 'text',
          offset: 0,
          length: 65_536,
        } as DaemonMessage)
        const read = await link.waitFor(
          (frame): frame is Extract<ControlMessage, { type: 'machineCommandFileData' }> =>
            frame.type === 'machineCommandFileData' && frame.requestId === readId,
        )
        // The fake machine types precisely what it read, once.
        const typed = [Buffer.from(read.dataBase64 ?? '', 'base64').toString('utf8')]
        const ended = await reports.send([
          {
            kind: 'machineCommandResult',
            body: {
              epoch: 0,
              id: input.id,
              state: 'succeeded',
              result: {
                receipt: {
                  outcome: 'accepted',
                  turnEpoch: 1,
                  deliveredAs: 'when-ready',
                  provenBy: 'protocol-ack',
                  at: new Date().toISOString(),
                },
              },
            },
          },
        ])
        expect(ended.refused).toEqual([])
        expect(typed).toEqual([QUEUED_WAKE_TEXT])
        expect(link.frames.filter(isRun(QUEUED_WAKE_SESSION))).toHaveLength(1)
        await until(
          'the restarted session to run',
          async () =>
            (
              (await cluster.sessionRow(holder, {
                op: 'read',
                sessionId: QUEUED_WAKE_SESSION,
              })) as Row
            )?.status === 'live',
        )
      } finally {
        socket.terminate()
      }
    } finally {
      await cluster.close()
    }
  }, 120_000)
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: the same queued message sent by two processes saves one row and one open run', async (engine) => {
  await expectEffectOnceAcrossProcesses(engine, QUEUED_WAKE_SCENARIO, async (cluster) => {
    const saved = (await cluster.session(0, {
      op: 'queuedWake',
      action: 'state',
    })) as QueuedWakeState
    expect(saved.queued).toMatchObject([{ id: QUEUED_WAKE_ROW }])
    expect(saved.runs).toHaveLength(1)
  })
}, 120_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: a restart created on a process that dies ends live at the process that hears its result (POD-7759)', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(DATABASE_ID)
    const sessionId = randomUUID()
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live', resume: RESUME },
    })
    // The session existed before the restart: the boot loads it, as a running server holds it.
    await cluster.kill(holder)
    await cluster.start(holder)
    let { socket, link } = await connect(cluster, holder, daemon, reports, 0, [
      { sessionId, state: 'running' },
    ])

    // The restart, asked for through the process that is about to die, is handed over.
    const asked = (await cluster.session(holder, {
      op: 'restart',
      sessionId,
    })) as { ok: boolean; requested?: true }
    expect(asked).toMatchObject({ ok: true, requested: true })
    const command = await link.waitFor(isRun(sessionId)).catch(async (error: unknown) => {
      console.log(
        'the restart that was not handed over:',
        JSON.stringify(await cluster.session(holder, { op: 'newestRun', sessionId })),
        JSON.stringify(await cluster.sessionRow(holder, { op: 'read', sessionId })),
      )
      throw error
    })
    expect(command.body).toMatchObject({
      wish: { origin: 'request', replace: true },
      setup: { priorStatus: 'live' },
    })
    // Login switches now come from the stored conversationMove (POD-8118). This renewal
    // changes no login, so it leaves the existing conversation in its home.
    expect(command.body).not.toHaveProperty('setup.conversation')
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })

    // The daemon stopped the old process; then the creating process dies and the daemon
    // reconnects, holding nothing until its new start.
    await cluster.kill(holder)
    socket.terminate()
    if (engine === 'sqlite') await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0
    ;({ socket, link } = await connect(cluster, next, daemon, reports, command.seq))

    const requestId = `material-${randomUUID()}`
    link.send({
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: command.id,
      sessionId,
      cwd: CWD,
    } as DaemonMessage)
    expect(await link.waitFor(isMaterial(requestId))).toMatchObject({ ok: true })
    link.send({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: CWD,
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    const saved = await reports.send([
      {
        kind: 'machineCommandResult',
        body: {
          epoch: 0,
          id: command.id,
          state: 'succeeded',
          result: { cwd: CWD, oldStopped: true },
        },
      },
    ])
    expect(saved.refused).toEqual([])

    const row = async () => (await cluster.sessionRow(next, { op: 'read', sessionId })) as Row
    await until('the session to be live after its restart', async () => {
      const run = (await cluster.session(next, { op: 'newestRun', sessionId })) as {
        state: string
      } | null
      return run?.state === 'succeeded' && (await row())?.status === 'live'
    })
    // Handed over once: it was received before the kill.
    expect(link.frames.filter(isRun(sessionId))).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
