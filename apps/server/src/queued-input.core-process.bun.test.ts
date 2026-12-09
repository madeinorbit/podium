/**
 * QUEUED INPUT IS TRIED AGAIN BY A JOB AND A MACHINE NUDGE (POD-7916; design POD-7834 D10), on
 * real Core processes over one database. No server process runs a timer for it: the job
 * `sessions.queued-input` reads the machines with a running session holding a row and nudges
 * each; the process holding that machine runs the forward pass.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import { QUEUED_INPUT_RETRY_MS } from './modules/sessions/queued-input-retry'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreQueuedInputOp } from './test-support/core-test-queued-input'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'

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
  const daemon = await cluster.enrollDaemon(index)
  const issue = await cluster.client(index).issues.create.mutate({
    repoPath: '/core-test',
    title: 'Queued input recipient',
    startNow: false,
    machineId: daemon.machineId,
  } as never)
  await cluster.client(index).issues.update.mutate({
    id: issue.id,
    patch: { worktreePath: '/proj' },
  } as never)
  return { daemon, issueId: issue.id }
}

/**
 * Connect the machine's daemon to process `index` and bind a live session: a new one, or
 * `sessionId` again. The daemon answers every forward with `answers()`'s next receipt.
 */
async function attach(
  cluster: Cluster,
  index: number,
  recipient: Awaited<ReturnType<typeof target>>,
  answers: () => Receipt,
  sessionId?: string,
) {
  const socket = await cluster.connectDaemon(index, recipient.daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  const send = (frame: DaemonMessage) => socket.send(JSON.stringify(frame))
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    if (frame.type !== 'runtimeDurableSendRequest') return
    const at = new Date().toISOString()
    send({
      type: 'runtimeSendResult',
      requestId: frame.requestId,
      sessionId: frame.sessionId,
      receipt:
        answers() === 'accept'
          ? {
              outcome: 'accepted',
              turnEpoch: 1,
              deliveredAs: 'when-ready',
              provenBy: 'protocol-ack',
              at,
            }
          : { outcome: 'refused', refusal: { reason: 'not_running' } },
    } as DaemonMessage)
  })
  await reportInventoryOverSocket(
    socket,
    `database-${recipient.daemon.machineId}`,
    fixtureInventory(),
  )
  await until(
    async () =>
      (await cluster.client(index).machines.list.query()).some(
        (machine) =>
          machine.id === recipient.daemon.machineId &&
          machine.inventory?.agents.some(
            (agent) => agent.kind === 'claude-code' && agent.installed,
          ),
      ),
    'the daemon inventory to finish probing',
  )
  const id =
    sessionId ??
    (
      (await cluster.session(index, {
        op: 'create',
        machineId: recipient.daemon.machineId,
        agentKind: 'claude-code',
        issueId: recipient.issueId,
      })) as { sessionId: string }
    ).sessionId
  send({
    type: 'bind',
    sessionId: id,
    cmd: 'claude',
    cwd: '/proj',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  } as DaemonMessage)
  await until(
    async () =>
      ((await cluster.session(index, { op: 'messages', sessionId: id })) as { resident: string })
        .resident === 'live',
    'the session to bind',
  )
  return { socket, frames, sessionId: id }
}

/** What each process logged about the queue, the job and the feed: printed when a test fails. */
const WORTH_SHOWING = /queued|refus|lost track|forward|job|bind|recovery/i
function dump(cluster: Awaited<ReturnType<typeof startCoreTestCluster>>) {
  for (const index of [0, 1]) {
    const lines = cluster
      .output(index)
      .split('\n')
      .filter((line) => WORTH_SHOWING.test(line))
      .slice(-40)
    console.log(`--- process ${index}\n${lines.join('\n')}`)
  }
}

/** The forwards of row `rowId` the daemon was handed. */
const forwardsOf = (frames: readonly ControlMessage[], rowId: string) =>
  frames.filter(
    (frame) => frame.type === 'runtimeDurableSendRequest' && frame.rowId === rowId,
  ) as Extract<ControlMessage, { type: 'runtimeDurableSendRequest' }>[]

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
  test(`${engine}: a row queued through the process without the machine reaches it through the job and the nudge alone`, async () => {
    const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 500 })
    try {
      const recipient = await target(cluster, 1)
      const connected = await attach(cluster, 1, recipient, () => 'accept')
      try {
        // The holder hears of the queued row only through the job's nudge.
        await queuedInput(cluster, 1, { action: 'stopLocalRefresh' })
        // A local refresh that lost track while the cluster started has made the job due now
        // already (seen a few seconds after boot); start from no job row.
        await queuedInput(cluster, 0, { action: 'clearJob' })
        expect(await queuedInput(cluster, 0, { action: 'job' })).toBeNull()
        const rowId = `q-${randomUUID()}`
        expect(
          await queuedInput(cluster, 0, {
            action: 'queue',
            sessionId: connected.sessionId,
            text: 'only the job',
            id: rowId,
          }),
        ).toMatchObject({ ok: true, queued: true })
        const job = (await queuedInput(cluster, 0, { action: 'job' })) as {
          dueAt: number
          now: number
        }
        // Scheduled a minute ahead by the transaction that queued the row.
        expect(job.dueAt - job.now).toBeGreaterThan(QUEUED_INPUT_RETRY_MS - 10_000)
        await delay(1_500)
        expect(forwardsOf(connected.frames, rowId)).toEqual([])

        expect(await queuedInput(cluster, 0, { action: 'runJob' })).toMatchObject({
          outcome: 'again',
        })
        await until(
          async () => forwardsOf(connected.frames, rowId).length > 0,
          'the nudged holder to forward the row',
        )
        // Each due time is one run, on either process; the daemon is handed the row once.
        expect(await queuedInput(cluster, 1, { action: 'runJob' })).toMatchObject({
          outcome: 'again',
        })
        expect(await queuedInput(cluster, 0, { action: 'runJob' })).toMatchObject({
          outcome: 'again',
        })
        await delay(1_500)
        expect(forwardsOf(connected.frames, rowId)).toHaveLength(1)
      } finally {
        connected.socket.terminate()
      }
    } catch (error) {
      dump(cluster)
      throw error
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: a refused forward is forwarded again by the job, with no timer in the serving process`, async () => {
    const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 500 })
    try {
      const recipient = await target(cluster, 0)
      const connected = await attach(cluster, 0, recipient, answersOnce('refuse', 'accept'))
      try {
        const rowId = `q-${randomUUID()}`
        await queuedInput(cluster, 1, {
          action: 'queue',
          sessionId: connected.sessionId,
          text: 'refused once',
          id: rowId,
        })
        await until(
          async () => forwardsOf(connected.frames, rowId).length === 1,
          'the first, refused forward',
        )
        await delay(1_500)
        // Nothing else starts the pass again: the session's record did not change.
        expect(forwardsOf(connected.frames, rowId)).toHaveLength(1)
        expect(await queuedInput(cluster, 0, { action: 'job' })).not.toBeNull()
        expect(await queuedInput(cluster, 1, { action: 'runJob' })).toMatchObject({
          outcome: 'again',
        })
        await until(
          async () => forwardsOf(connected.frames, rowId).length === 2,
          'the job to forward the row again',
        )
        // Whether it goes as a recovery depends on which process's pass reserved the row first
        // (the queueing process passes too); the daemon is asked for the same turn either way.
        expect(forwardsOf(connected.frames, rowId)[1]).toMatchObject({ turnId: rowId })
      } finally {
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
    roles: { 0: 'api,machine', 1: 'worker' },
    wakeUpPollMs: 500,
    jobPollMs: 50,
  })
  try {
    const recipient = await target(cluster, 0)
    const connected = await attach(cluster, 0, recipient, answersOnce('refuse', 'accept'))
    try {
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 0, {
        action: 'queue',
        sessionId: connected.sessionId,
        text: 'lost track',
        id: rowId,
      })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 1,
        'the first, refused forward',
      )
      // The serving process's local refresh loses track: the job is due now, no sweep runs.
      await queuedInput(cluster, 0, { action: 'loseTrack' })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 2,
        'the worker-run job to forward the row again',
      )
      // The nudge commits in the transaction that finishes the run, and the runner counts the
      // run after it: the forward can arrive before the count.
      await until(
        async () =>
          (await cluster.jobDiagnostics(1)).runners.some(
            (runner) => (runner.kinds[KIND]?.runs ?? 0) > 0,
          ),
        'the worker to count its run of the job',
      )
      const serving = await cluster.jobDiagnostics(0)
      expect(
        serving.runners.every((runner) => (runner.kinds[KIND]?.runs ?? 0) === 0),
        JSON.stringify(serving.runners.map((runner) => [runner.lane, runner.kinds[KIND]])),
      ).toBe(true)
    } finally {
      connected.socket.terminate()
    }
  } catch (error) {
    dump(cluster)
    throw error
  } finally {
    await cluster.close()
  }
}, 120_000)

test('SQLite: the self-hosted worker child runs the job', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    wakeUpPollMs: 500,
    jobPollMs: 50,
  })
  try {
    const recipient = await target(cluster, 0)
    const connected = await attach(cluster, 0, recipient, answersOnce('refuse', 'accept'))
    try {
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 0, {
        action: 'queue',
        sessionId: connected.sessionId,
        text: 'worker child',
        id: rowId,
      })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 1,
        'the first, refused forward',
      )
      await queuedInput(cluster, 0, { action: 'loseTrack' })
      await until(
        async () => forwardsOf(connected.frames, rowId).length === 2,
        'the child-run job to forward the row again',
      )
      const serving = await cluster.jobDiagnostics(0)
      expect(serving.runners.every((runner) => (runner.kinds[KIND]?.runs ?? 0) === 0)).toBe(true)
      expect(serving.backgroundWorker?.state).toBe('running')
    } finally {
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
    const cluster = await startCoreTestCluster('sqlite', { sqliteProcesses: 1, wakeUpPollMs: 500 })
    try {
      const recipient = await target(cluster, 0)
      const before = await attach(cluster, 0, recipient, () => 'refuse')
      const rowId = `q-${randomUUID()}`
      await queuedInput(cluster, 0, {
        action: 'queue',
        sessionId: before.sessionId,
        text: 'across a restart',
        id: rowId,
      })
      await until(
        async () => forwardsOf(before.frames, rowId).length === 1,
        'the refused forward before the restart',
      )
      await cluster.kill(0)
      before.socket.terminate()
      await cluster.start(0)
      // The row and its job are saved; nothing in memory survived.
      expect(await queuedInput(cluster, 0, { action: 'job' })).not.toBeNull()
      const after = await attach(cluster, 0, recipient, () => 'accept', before.sessionId)
      try {
        // The bind pass after the restart can run before the session's runtime is attached
        // again, and end on the gateway's own refusal: the early end the job is there for.
        // The test stands in for the worker's minute: each try is one run of the job.
        await until(
          async () => {
            if (forwardsOf(after.frames, rowId).length > 0) return true
            await queuedInput(cluster, 0, { action: 'runJob' })
            await delay(500)
            return forwardsOf(after.frames, rowId).length > 0
          },
          'the job to hand the row over after the restart',
          20_000,
        )
      } finally {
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
