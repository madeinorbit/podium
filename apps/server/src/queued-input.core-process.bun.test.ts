/**
 * QUEUED INPUT IS A MACHINE COMMAND, TRIED AGAIN BY A JOB (POD-8062, POD-7916), on real Core
 * processes over one database. A row queued through any process gets its `session.deliver` in
 * the transaction that queued it; the process holding the machine's link hands it over, the
 * daemon reads the text as a command file and ends the command. No server process runs a timer
 * and nothing is nudged: a refused delivery is made again by the job `sessions.queued-input`,
 * which only reads and writes rows.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type MachineCommandMessage,
  SESSION_DELIVER_TEXT_FILE,
  type SessionDeliverCommandBody,
} from '@podium/protocol/daemon'
import { startCoreSession } from './test-support/core-session-start'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import type { CoreQueuedInputOp } from './test-support/core-test-queued-input'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  daemonReportHistory,
  inventoryValueItems,
  socketReportLink,
} from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Engine = 'sqlite' | 'pg'
type Receipt = 'accept' | 'refuse'
const KIND = 'sessions.queued-input'

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`)
    await delay(25)
  }
}

const queuedInput = (cluster: Cluster, index: number, input: CoreQueuedInputOp) =>
  cluster.session(index, { op: 'queuedInput', input })

async function target(cluster: Cluster, index: number) {
  const daemon = await enrollCoreTestMachine(cluster, index)
  const issue = await cluster.client(0).issues.create.mutate({
    repoPath: '/core-test',
    title: 'Queued input recipient',
    startNow: false,
    machineId: daemon.machineId,
  } as never)
  await cluster.client(0).issues.update.mutate({
    id: issue.id,
    patch: { worktreePath: '/proj' },
  } as never)
  return { daemon, issueId: issue.id }
}

/** What one daemon database remembers across its connections: its reports and its mark. */
const daemonState = new Map<
  string,
  { reports: ReturnType<typeof daemonReportHistory>; epoch: number; mark: number }
>()

const BIND = {
  cmd: 'claude',
  cwd: '/proj',
  agentKind: 'claude-code',
  geometry: { cols: 80, rows: 24 },
} as const

/**
 * Connect the machine's daemon to process `index` and start a session through its first-start
 * command, or bind `sessionId` again. The daemon runs every `session.deliver` it is handed as a
 * real one does: it states it received it, reads its text over the link, and ends it with
 * `answers()`'s next receipt (`accept`: its delivery queue took the row; `refuse`: no agent
 * process to take it, `not_running`).
 */
async function attach(
  cluster: Cluster,
  index: number,
  recipient: Awaited<ReturnType<typeof target>>,
  answers: () => Receipt,
  sessionId?: string,
) {
  const databaseId = `database-${recipient.daemon.machineId}`
  const state = daemonState.get(databaseId) ?? {
    reports: daemonReportHistory(databaseId),
    epoch: 0,
    mark: 0,
  }
  daemonState.set(databaseId, state)
  const socket = await cluster.connectDaemon(index, recipient.daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const link = socketReportLink(socket)
  const frames: ControlMessage[] = []
  let running = Promise.resolve()
  const run = async (command: MachineCommandMessage) => {
    state.epoch = command.epoch
    state.mark = Math.max(state.mark, command.seq)
    link.send({ type: 'machineCommandsReceived', databaseId, epoch: state.epoch, mark: state.mark })
    const requestId = `read-${command.id}`
    link.send({
      type: 'machineCommandFileRead',
      requestId,
      commandId: command.id,
      name: SESSION_DELIVER_TEXT_FILE,
      offset: 0,
      length: 65_536,
    })
    const read = await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'machineCommandFileData' }> =>
        frame.type === 'machineCommandFileData' && frame.requestId === requestId,
    )
    if (!read.ok) throw new Error(`the text of ${command.id} was refused: ${read.reason}`)
    const at = new Date().toISOString()
    const saved = await state.reports.send([
      {
        kind: 'machineCommandResult',
        body:
          answers() === 'accept'
            ? {
                epoch: command.epoch,
                id: command.id,
                state: 'succeeded',
                result: {
                  receipt: {
                    outcome: 'accepted',
                    turnEpoch: 1,
                    deliveredAs: 'when-ready',
                    provenBy: 'protocol-ack',
                    at,
                  },
                },
              }
            : { epoch: command.epoch, id: command.id, state: 'failed', reason: 'not_running' },
      },
    ])
    if (saved.refused.length) throw new Error(`the end of ${command.id} was refused`)
  }
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    if (frame.type !== 'machineCommand' || frame.kind !== 'session.deliver') return
    running = running.then(() => run(frame)).catch((error) => console.error(error))
  })
  await state.reports.attach(link)
  await state.reports.send(inventoryValueItems(fixtureInventory()))
  await until(
    async () =>
      (await cluster.client(0).machines.list.query()).some(
        (machine) =>
          machine.id === recipient.daemon.machineId &&
          machine.inventory?.agents.some(
            (agent) => agent.kind === 'claude-code' && agent.installed,
          ),
      ),
    'the daemon inventory to finish probing',
  )
  let id = sessionId
  if (id === undefined) {
    id = (
      (await cluster.session(index, {
        op: 'create',
        machineId: recipient.daemon.machineId,
        agentKind: 'claude-code',
        issueId: recipient.issueId,
      })) as { sessionId: string }
    ).sessionId
    const started = await startCoreSession(link, state.reports, databaseId, id, BIND)
    state.epoch = started.command.epoch
    state.mark = Math.max(state.mark, started.command.seq)
  } else {
    // A daemon that connects again states what it holds, so nothing it had is handed twice.
    link.send({ type: 'machineCommandsReceived', databaseId, epoch: state.epoch, mark: state.mark })
    link.send({ type: 'bind', sessionId: id, ...BIND } as never)
  }
  const bound = id
  await until(
    async () =>
      ((await cluster.session(index, { op: 'messages', sessionId: bound })) as { resident: string })
        .resident === 'live',
    'the session to bind',
  )
  // The daemon's work so far: every command it was handed has ended and its end was saved.
  const settled = () => running
  return { socket, frames, sessionId: bound, settled }
}

/** What each process logged about the queue, the job and the feed: printed when a test fails. */
const WORTH_SHOWING = /queued|refus|deliver|job|bind|recovery|command/i
function dump(cluster: Awaited<ReturnType<typeof startCoreTestCluster>>) {
  for (const index of [0, 1, 2]) {
    const lines = cluster
      .output(index)
      .split('\n')
      .filter((line) => WORTH_SHOWING.test(line))
      .slice(-40)
    console.log(`--- process ${index}\n${lines.join('\n')}`)
  }
}

/** The deliveries of row `rowId` the daemon was handed. */
const forwardsOf = (frames: readonly ControlMessage[], rowId: string) =>
  frames.filter(
    (frame): frame is MachineCommandMessage =>
      frame.type === 'machineCommand' &&
      frame.kind === 'session.deliver' &&
      (frame.body as SessionDeliverCommandBody).rowId === rowId,
  )

/** Answers `first` once, then `rest`. */
function answersOnce(first: Receipt, rest: Receipt): () => Receipt {
  let next: Receipt = first
  return () => {
    const answer = next
    next = rest
    return answer
  }
}

for (const engine of ['sqlite', 'pg'] as const satisfies readonly Engine[]) {
  test(`${engine}: a row queued through the process without the machine reaches it in that transaction, and once`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'machine', 2: 'machine' },
      wakeUpPollMs: 500,
    })
    try {
      const recipient = await target(cluster, 2)
      const connected = await attach(cluster, 2, recipient, () => 'accept')
      try {
        // Start from no job row: what follows is the queueing transaction's own command.
        await queuedInput(cluster, 1, { action: 'clearJob' })
        const rowId = `q-${randomUUID()}`
        expect(
          await queuedInput(cluster, 1, {
            action: 'queue',
            sessionId: connected.sessionId,
            text: 'only the command',
            id: rowId,
          }),
        ).toMatchObject({ ok: true, queued: true })
        // The process holding the machine hands the delivery over; no job ran and no nudge.
        await until(
          async () => forwardsOf(connected.frames, rowId).length > 0,
          'the machine process to hand the delivery over',
        )
        expect(forwardsOf(connected.frames, rowId)[0]?.id).toBe(`deliver:${rowId}:1`)
        // Each run of the job, on either process, makes nothing more: the daemon holds the row.
        await queuedInput(cluster, 2, { action: 'runJob' })
        await queuedInput(cluster, 1, { action: 'runJob' })
        await delay(1_500)
        expect(forwardsOf(connected.frames, rowId)).toHaveLength(1)
      } finally {
        await connected.settled()
        connected.socket.terminate()
      }
    } catch (error) {
      dump(cluster)
      throw error
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: a refused delivery is made again by the job, with no timer in the serving process`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'machine', 2: 'machine' },
      wakeUpPollMs: 500,
    })
    try {
      const recipient = await target(cluster, 1)
      const connected = await attach(cluster, 1, recipient, answersOnce('refuse', 'accept'))
      try {
        const rowId = `q-${randomUUID()}`
        await queuedInput(cluster, 2, {
          action: 'queue',
          sessionId: connected.sessionId,
          text: 'refused once',
          id: rowId,
        })
        await until(
          async () => forwardsOf(connected.frames, rowId).length === 1,
          'the first, refused delivery',
        )
        await delay(1_500)
        // Nothing else makes it again: the session's record did not change.
        expect(forwardsOf(connected.frames, rowId)).toHaveLength(1)
        expect(await queuedInput(cluster, 1, { action: 'job' })).not.toBeNull()
        expect(await queuedInput(cluster, 2, { action: 'runJob' })).toMatchObject({
          outcome: 'again',
        })
        await until(
          async () => forwardsOf(connected.frames, rowId).length === 2,
          'the job to make the delivery again',
        )
        // A new try of the same row, numbered after the refused one; nothing was typed, so it
        // goes fresh.
        expect(forwardsOf(connected.frames, rowId)[1]).toMatchObject({
          id: `deliver:${rowId}:2`,
          body: { rowId, recovery: false },
        })
      } finally {
        await connected.settled()
        connected.socket.terminate()
      }
    } catch (error) {
      dump(cluster)
      throw error
    } finally {
      await cluster.close()
    }
  }, 120_000)
}

test('Postgres: the job runs in the worker process, and a lost track makes it due now', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'machine', 2: 'worker' },
    wakeUpPollMs: 500,
    jobPollMs: 50,
  })
  try {
    const recipient = await target(cluster, 1)
    const connected = await attach(cluster, 1, recipient, answersOnce('refuse', 'accept'))
    try {
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 1, {
        action: 'queue',
        sessionId: connected.sessionId,
        text: 'lost track',
        id: rowId,
      })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 1,
        'the first, refused delivery',
      )
      // The serving process's local refresh loses track: the job is due now, no sweep runs.
      await queuedInput(cluster, 1, { action: 'loseTrack' })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 2,
        'the worker-run job to make the delivery again',
      )
      // The delivery commits in the transaction that finishes the run, and the runner counts the
      // run after it: the hand-over can arrive before the count.
      await until(
        async () =>
          (await cluster.jobDiagnostics(2)).runners.some(
            (runner) => (runner.kinds[KIND]?.runs ?? 0) > 0,
          ),
        'the worker to count its run of the job',
      )
      const serving = await cluster.jobDiagnostics(1)
      expect(
        serving.runners.every((runner) => (runner.kinds[KIND]?.runs ?? 0) === 0),
        JSON.stringify(serving.runners.map((runner) => [runner.lane, runner.kinds[KIND]])),
      ).toBe(true)
    } finally {
      await connected.settled()
      connected.socket.terminate()
    }
  } catch (error) {
    dump(cluster)
    throw error
  } finally {
    await cluster.close()
  }
}, 120_000)

test("SQLite: the machine process's worker child runs the job", async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    roles: { 0: 'api', 1: 'machine,worker' },
    backgroundWorker: { 1: 'child' },
    wakeUpPollMs: 500,
    jobPollMs: 50,
  })
  try {
    const recipient = await target(cluster, 1)
    const connected = await attach(cluster, 1, recipient, answersOnce('refuse', 'accept'))
    try {
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 1, {
        action: 'queue',
        sessionId: connected.sessionId,
        text: 'worker child',
        id: rowId,
      })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 1,
        'the first, refused delivery',
      )
      await queuedInput(cluster, 1, { action: 'loseTrack' })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 2,
        'the child-run job to make the delivery again',
      )
      const serving = await cluster.jobDiagnostics(1)
      expect(serving.runners.every((runner) => (runner.kinds[KIND]?.runs ?? 0) === 0)).toBe(true)
      expect(serving.backgroundWorker?.state).toBe('running')
    } finally {
      await connected.settled()
      connected.socket.terminate()
    }
  } catch (error) {
    dump(cluster)
    throw error
  } finally {
    await cluster.close()
  }
}, 120_000)

test.skipIf(process.platform === 'win32')(
  'SQLite: a row queued before a restart reaches the machine after it; its job row survives',
  async () => {
    const cluster = await startCoreTestCluster('sqlite', {
      sqliteProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
      wakeUpPollMs: 500,
    })
    try {
      const recipient = await target(cluster, 1)
      const before = await attach(cluster, 1, recipient, () => 'refuse')
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 1, {
        action: 'queue',
        sessionId: before.sessionId,
        text: 'across a restart',
        id: rowId,
      })
      await until(
        async () => forwardsOf(before.frames, rowId).length === 1,
        'the refused delivery before the restart',
      )
      // Its end is saved before the process dies: an end lost with it would leave the delivery
      // open on a daemon that, here, never runs it again.
      await before.settled()
      await cluster.kill(1)
      before.socket.terminate()
      await cluster.start(1)
      // The row and its job are saved; nothing in memory survived.
      expect(await queuedInput(cluster, 1, { action: 'job' })).not.toBeNull()
      const after = await attach(cluster, 1, recipient, () => 'accept', before.sessionId)
      try {
        // The refused try waits for the job: the test stands in for the worker's minute, each
        // try one run of the job.
        await until(
          async () => {
            if (forwardsOf(after.frames, rowId).length > 0) return true
            await queuedInput(cluster, 1, { action: 'runJob' })
            await delay(500)
            return forwardsOf(after.frames, rowId).length > 0
          },
          'the job to hand the row over after the restart',
          20_000,
        )
      } finally {
        await after.settled()
        after.socket.terminate()
      }
    } catch (error) {
      dump(cluster)
      throw error
    } finally {
      await cluster.close()
    }
  },
  120_000,
)
