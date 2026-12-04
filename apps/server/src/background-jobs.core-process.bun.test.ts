/**
 * Background jobs across Core processes (POD-7291; POD-6954 design 4.7). Every process is a
 * real server over one database (Postgres, or one SQLite file whose other writers are second
 * writers, POD-7704). A worker-only Core runs lane `worker` itself; a Core with no role list
 * that asks for a `child` starts and supervises one background worker child, as a self-hosted
 * server does. The test kinds (`test-support/core-test-job-kinds.ts`) record every run as a
 * marker row `<key>|<pid>|<attempt>` in the transaction that finishes the run.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, asUserId, mintDeviceId, noticeRowId } from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessage,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import {
  TELEGRAM_POLL,
  TELEGRAM_REPLIES,
  telegramChatJobKey,
} from './modules/messaging/telegram-job-refs'
import {
  TELEGRAM_POLL_HOLD_MS,
  TELEGRAM_UPDATE_MAX_AGE_MS,
} from './modules/messaging/telegram-jobs'
import { noticePushReaction } from './modules/notices/reactions'
import { ATTENTION_PUSH } from './modules/notify/attention-push'
import { telegramBotId } from './store/telegram-poll'
import type { CoreAttentionPush } from './test-support/core-test-attention-push'
import { type CoreTestRoute, startCoreTestCluster } from './test-support/core-test-cluster'
import {
  TEST_FLAGGED_JOB,
  TEST_JOB,
  TEST_JOB_HOLD_MS,
  TEST_REACTION,
  TEST_REACTION_SESSION_PREFIX,
} from './test-support/core-test-job-kinds'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory } from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until<T>(
  what: string,
  done: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await done()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

const runsOf = async (cluster: Cluster, key: string, via = 0) =>
  (await cluster.jobRuns(via)).filter((run) => run.key === key)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Fake Telegram enforces the real API's single-consumer rule, including long polls. */
function fakeTelegram() {
  const updates: {
    update_id: number
    message: { date: number; text: string; chat: { id: string; type: string } }
  }[] = []
  const replies: { text?: string; chat_id?: string }[] = []
  const polls: { pid: number; offset: number }[] = []
  let active = 0
  let conflicts = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname.split('/').at(-1)
      const body = (await request.json().catch(() => ({}))) as {
        offset?: number
        text?: string
        chat_id?: string
      }
      if (method === 'getUpdates') {
        if (active) {
          conflicts++
          return Response.json({ ok: false, description: 'another consumer' }, { status: 409 })
        }
        active++
        polls.push({ pid: Number(request.headers.get('x-test-process')), offset: body.offset ?? 0 })
        try {
          // A short real long poll lets SIGKILL close its socket well before the hold expires.
          if (!updates.some((update) => update.update_id >= (body.offset ?? 0)))
            await delay(150, undefined, { signal: request.signal }).catch(() => {})
          return Response.json({
            ok: true,
            result: updates.filter((update) => update.update_id >= (body.offset ?? 0)),
          })
        } finally {
          active--
        }
      }
      if (method === 'sendMessage') replies.push(body)
      return Response.json({
        ok: true,
        result: method === 'getMe' ? { username: 'test_bot' } : true,
      })
    },
  })
  return {
    origin: server.url.origin,
    replies,
    polls,
    get conflicts() {
      return conflicts
    },
    get active() {
      return active
    },
    add(id: number, text: string, ageMs = 0, chatId = '42') {
      updates.push({
        update_id: id,
        message: {
          date: Math.floor((Date.now() - ageMs) / 1000),
          text,
          chat: { id: chatId, type: 'private' },
        },
      })
    },
    close() {
      server.stop(true)
    },
  }
}

test.each([
  'pg',
  'sqlite',
] as const)('telegram: one holder, durable failover, age cap, pairing and token lifecycle (%s)', async (engine) => {
  const api = fakeTelegram()
  const env = { PODIUM_CORE_TEST_TELEGRAM_API: api.origin }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api,machine', 1: 'worker', 2: 'worker' },
    env: { 0: env, 1: env, 2: env },
    jobPollMs: 100,
  })
  try {
    await delay(250)
    expect(await cluster.jobRow(0, TELEGRAM_POLL.kind, '')).toBeNull()
    expect(api.polls).toHaveLength(0)
    const { memberId: userId } = await cluster.addMember(0, {
      name: 'Telegram member',
      role: 'member',
    })
    await cluster.memoryRefresh(0, { op: 'telegramRoute', memberId: userId, chatId: '42' })
    await cluster.memoryRefresh(0, { op: 'secret', token: 'test:token' })
    await until('Telegram holder polls', () => api.polls.length > 0)
    api.add(1, '/help')
    api.add(2, '/help', TELEGRAM_UPDATE_MAX_AGE_MS + 5_000)
    await until('fresh update answered', () => api.replies.length === 1)
    await until(
      'both updates committed',
      async () =>
        ((await cluster.memoryRefresh(0, { op: 'telegramState' })) as { nextOffset: number })
          ?.nextOffset === 3,
    )
    // The fake records an HTTP reply before the reply job commits and releases its own
    // hold. Finish that job before killing the poll holder: this case times poll failover.
    await until(
      'the initial reply job finished',
      async () =>
        (await cluster.jobRow(
          0,
          TELEGRAM_REPLIES.kind,
          telegramChatJobKey(telegramBotId('test:token'), '42'),
        )) === null,
    )

    const held = await cluster.jobRow(0, TELEGRAM_POLL.kind, '')
    const holder = [1, 2].find((index) => held?.holder?.includes(`:${cluster.route(index).pid}:`))
    expect(holder).toBeDefined()
    const killedAt = Date.now()
    await cluster.kill(holder!)
    api.add(3, '/help')
    await until(
      'another holder answers the gap update',
      () => api.replies.length === 2,
      TELEGRAM_POLL_HOLD_MS + 2_000,
    )
    expect(Date.now() - killedAt).toBeLessThan(TELEGRAM_POLL_HOLD_MS + 1_000)
    const next = await cluster.jobRow(0, TELEGRAM_POLL.kind, '')
    expect(next?.holder).not.toBe(held?.holder)

    // Settings reads the job's inbox while the bot's sole long poll keeps running.
    const setup = (await cluster.memoryRefresh(0, { op: 'telegramSetupStart', userId })) as {
      setupId: string
      code: string
    }
    api.add(4, `/start ${setup.code}`, 0, '43')
    await until(
      'pairing code is in the inbox',
      async () =>
        ((await cluster.memoryRefresh(0, { op: 'telegramState' })) as { nextOffset: number })
          ?.nextOffset === 5,
    )
    expect(
      await cluster.memoryRefresh(0, { op: 'telegramSetupPoll', setupId: setup.setupId, userId }),
    ).toMatchObject({ status: 'connected', chatId: '43' })
    expect(api.conflicts).toBe(0)
    await delay(250)
    expect(api.replies.filter((reply) => reply.chat_id === '42')).toHaveLength(2)

    await cluster.memoryRefresh(0, { op: 'secret', token: '' })
    expect(await cluster.jobRow(0, TELEGRAM_POLL.kind, '')).toBeNull()
    expect(await cluster.memoryRefresh(0, { op: 'telegramState' })).toBeNull()
    await until(
      'clearing the token stops its long poll',
      () => api.active === 0,
      TELEGRAM_POLL_HOLD_MS,
    )
    const count = api.polls.length
    await delay(300)
    expect(api.polls).toHaveLength(count)
  } catch (error) {
    console.error('Telegram process test failed', {
      engine,
      polls: api.polls.slice(-10),
      replies: api.replies,
      poll: await cluster.jobRow(0, TELEGRAM_POLL.kind, ''),
      reply: await cluster.jobRow(
        0,
        TELEGRAM_REPLIES.kind,
        telegramChatJobKey(telegramBotId('test:token'), '42'),
      ),
      processes: Array.from({ length: cluster.size }, (_, index) => cluster.output(index)),
    })
    throw error
  } finally {
    await cluster.close()
    api.close()
  }
}, 180_000)

test.each([
  0, 1,
])('notice push: committed on process %s, survives ingress death and sends only on the Postgres worker', async (via) => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api,machine', 1: 'api,machine', 2: 'worker' },
    jobPollMs: 200,
    env: {
      0: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      1: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      2: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
    },
  })
  try {
    const owner = asUserId((await cluster.attentionPush(0, { action: 'configure' })) as string)
    await cluster.stop(2)
    const key = `notice-${randomUUID()}`
    const notice = (await cluster.attentionPush(via, { action: 'notice', key })) as { id: string }
    expect(await cluster.attentionPush(via, { action: 'notice', key })).toEqual(notice)
    const jobKey = noticeRowId(owner, notice.id)
    const jobKind = noticePushReaction.jobKind.kind
    expect(await cluster.jobRow(1 - via, jobKind, jobKey)).toMatchObject({
      lane: 'worker',
      revision: 1,
    })
    expect(await cluster.attentionPush(1 - via, { action: 'pushes' })).toEqual([])

    // The emitter is gone before a worker can take the row; a second edge observes delivery.
    await cluster.stop(via)
    await cluster.start(2)
    await until('the durable notice reached the worker', async () => {
      const sent = (await cluster.attentionPush(1 - via, {
        action: 'pushes',
      })) as CoreAttentionPush[]
      return sent.length === 1 && sent
    })
    await until(
      'the notice push job finished',
      async () => (await cluster.jobRow(1 - via, jobKind, jobKey)) == null,
    )
    const sent = (await cluster.attentionPush(1 - via, { action: 'pushes' })) as CoreAttentionPush[]
    expect(sent).toEqual([
      expect.objectContaining({
        pid: cluster.route(2).pid,
        topic: 'attention-test-topic',
        title: `notice ${key}`,
      }),
    ])
    expect(
      await cluster.attentionPush(1 - via, {
        action: 'notice',
        key: 'rolled-back',
        rollback: true,
      }),
    ).toBeNull()
    await cluster.start(via)
    expect(await cluster.attentionPush(via, { action: 'notice', key })).toEqual(notice)
    await delay(250)
    expect(await cluster.attentionPush(1 - via, { action: 'pushes' })).toHaveLength(1)
    expect(await cluster.jobRow(via, jobKind, jobKey)).toBeNull()
    for (const index of [0, 1]) {
      expect(
        (await cluster.jobDiagnostics(index)).runners.every(
          (runner) => runner.lane === 'machine-link',
        ),
      ).toBe(true)
    }
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  'pg',
  'sqlite',
] as const)('telegram: death after offset commit leaves the update for dispatch (%s)', async (engine) => {
  const api = fakeTelegram()
  const env = { PODIUM_CORE_TEST_TELEGRAM_API: api.origin }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { 0: 'api,machine', 1: 'worker' },
    env: { 0: env, 1: env },
    jobPollMs: 100,
  })
  try {
    const { memberId } = await cluster.addMember(0, { name: 'Telegram member', role: 'member' })
    await cluster.memoryRefresh(0, {
      op: 'telegramRoute',
      memberId,
      chatId: '42',
    })
    await cluster.memoryRefresh(0, { op: 'secret', token: 'test:token' })
    await until('the worker is polling', () => api.polls.length > 0)
    await cluster.kill(0)
    api.add(1, '/help')
    await until(
      'the inbox and cursor committed without a dispatcher',
      async () =>
        ((await cluster.memoryRefresh(1, { op: 'telegramState' })) as { nextOffset: number })
          ?.nextOffset === 2,
    )
    expect(api.replies).toHaveLength(0)
    await cluster.kill(1)
    await cluster.start(0)
    await cluster.start(1)
    await until('the durable update was dispatched', () => api.replies.length === 1)
    await until(
      'the restarted holder resumes at the committed offset',
      () => api.polls.some((poll) => poll.pid === cluster.route(1).pid && poll.offset === 2),
      TELEGRAM_POLL_HOLD_MS + 2_000,
    )
    await delay(500)
    expect(api.replies).toHaveLength(1)
    expect(api.polls.some((poll) => poll.offset === 2)).toBe(true)
    expect(api.conflicts).toBe(0)
  } finally {
    await cluster.close()
    api.close()
  }
}, 180_000)

/** A device: one `/feed` socket on a Sync process and the rows it received. */
async function openDevice(route: CoreTestRoute) {
  const socket = new WebSocket(route.feedSocketUrl, { headers: route.clientHeaders })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until('feedResume', () => frames.some((frame) => frame.type === 'feedResume'))
  return {
    socket,
    rows: (entity: string) =>
      frames
        .filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
        .flatMap((frame) => frame.changes.filter((change) => change.entity === entity)),
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

test.each([
  ['pg', 3],
  ['sqlite', 3],
] as const)(
  'two workers polling the same due jobs run each exactly once (%s)',
  async (engine, size) => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: size,
      sqliteProcesses: size,
      // Process 0 serves HTTP only; 1 and 2 are worker-only and race for every job.
      roles: { 0: 'api', 1: 'worker', 2: 'worker' },
      jobPollMs: 200,
    })
    try {
      const keys = Array.from({ length: 30 }, (_, i) => `race-${i}`)
      await Promise.all(keys.map((key) => cluster.scheduleTestJob(0, { key })))
      const runs = await until('every job ran', async () => {
        const all = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('race-'))
        return all.length >= keys.length ? all : undefined
      })
      // Settle, then count again: a second run would show up as a second marker.
      await delay(1_000)
      const settled = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('race-'))
      expect(settled).toHaveLength(keys.length)
      for (const key of keys) expect(settled.filter((run) => run.key === key)).toHaveLength(1)
      // Both workers took part, and the serving process ran none.
      const pids = new Set(runs.map((run) => run.pid))
      expect(pids.has(cluster.route(0).pid)).toBe(false)
      expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test('a worker that dies holding a job: another runs it after the hold, with a higher attempt', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api,machine', 1: 'worker', 2: 'worker' },
    jobPollMs: 200,
  })
  try {
    // Only process 1 polls when the job is scheduled.
    await cluster.kill(2)
    await cluster.scheduleTestJob(0, { key: 'orphan', payload: { sleepMs: 60_000 } })
    const held = await until('process 1 holds the job', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'orphan')
      return row?.holder ? row : undefined
    })
    expect(held.attempt).toBe(1)
    await cluster.kill(1)
    // The other worker comes up; it may take the row only once the hold ran out.
    await cluster.start(2)
    const row = await until('process 2 holds it', async () => {
      const current = await cluster.jobRow(0, TEST_JOB, 'orphan')
      return current?.holder && current.holder !== held.holder ? current : undefined
    })
    expect(row.attempt).toBe(2)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a job scheduled on A starts on B, the only worker, within the wake-up; lost, within the poll', async () => {
  const pollMs = 2_000
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api,machine', 1: 'worker' },
    jobPollMs: pollMs,
  })
  try {
    // Past the first polls of a fresh runner.
    await delay(pollMs * 1.5)
    let at = Date.now()
    await cluster.scheduleTestJob(0, { key: 'woken' })
    await until('the woken job ran', async () => (await runsOf(cluster, 'woken')).length > 0)
    expect(Date.now() - at).toBeLessThan(1_000)

    await cluster.setWakeUpsDropped(1, true)
    at = Date.now()
    await cluster.scheduleTestJob(0, { key: 'polled' })
    await until('the polled job ran', async () => (await runsOf(cluster, 'polled')).length > 0)
    // A fifth of jitter either way, and a run.
    expect(Date.now() - at).toBeLessThan(pollMs * 1.2 + 1_000)
    expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg', 2],
  ['sqlite', 2],
] as const)(
  'a reaction to a write on the serving process runs in the worker-only process, within the wake-up; lost, within the poll (%s)',
  async (engine, size) => {
    const pollMs = 2_000
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: size,
      sqliteProcesses: size,
      roles: { 0: 'api,machine', 1: 'worker' },
      jobPollMs: pollMs,
      reactions: true,
    })
    try {
      const daemon = await cluster.enrollDaemon(0)
      const insert = async (sessionId: string) =>
        await cluster.sessionRow(0, {
          op: 'seed',
          row: { sessionId, machineId: daemon.machineId, status: 'exited' },
        })
      // Past the first polls of a fresh runner.
      await delay(pollMs * 1.5)
      const woken = `${TEST_REACTION_SESSION_PREFIX}woken-${engine}`
      let at = Date.now()
      await insert(woken)
      const [run] = await until('the woken reaction ran', async () => {
        const runs = await runsOf(cluster, `reaction:${woken}`)
        return runs.length > 0 ? runs : undefined
      })
      expect(Date.now() - at).toBeLessThan(1_000)
      // The serving process wrote; the worker-only process ran the reaction.
      expect(run?.pid).toBe(cluster.route(1).pid)

      await cluster.setWakeUpsDropped(1, true)
      const polled = `${TEST_REACTION_SESSION_PREFIX}polled-${engine}`
      at = Date.now()
      await insert(polled)
      await until(
        'the polled reaction ran',
        async () => (await runsOf(cluster, `reaction:${polled}`)).length > 0,
      )
      // A fifth of jitter either way, and a run.
      expect(Date.now() - at).toBeLessThan(pollMs * 1.2 + 1_000)
      expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
      // Each insert ran its reaction once.
      await delay(500)
      expect(await runsOf(cluster, `reaction:${woken}`)).toHaveLength(1)
      expect(await runsOf(cluster, `reaction:${polled}`)).toHaveLength(1)
      expect(
        (await cluster.jobDiagnostics(1)).runners[0]?.kinds[`reaction.${TEST_REACTION}`]?.runs,
      ).toBeGreaterThanOrEqual(2)
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test('a reaction whose writer is killed right after its commit still runs, in the worker started after', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api,machine', 1: 'worker' },
    jobPollMs: 200,
    reactions: true,
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    // No worker runs while the write commits.
    await cluster.kill(1)
    const sessionId = `${TEST_REACTION_SESSION_PREFIX}orphan`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    // The writer dies at once: nothing it held in memory survives, only the committed row.
    await cluster.kill(0)
    await cluster.start(1)
    const [run] = await until('the reaction ran in the restarted worker', async () => {
      const runs = await runsOf(cluster, `reaction:${sessionId}`, 1)
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(cluster.route(1).pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('self-hosted: a reaction to a write on the server runs in its background worker child', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
    reactions: true,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' && status.pid ? status : undefined
    })
    const daemon = await cluster.enrollDaemon(0)
    const sessionId = `${TEST_REACTION_SESSION_PREFIX}self-hosted`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    const [run] = await until('the reaction ran in the child', async () => {
      const runs = await runsOf(cluster, `reaction:${sessionId}`)
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a worker-only process runs a whole job; the serving process runs no job code; a flagged kind waits for a process with daemon links', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    // 0 serves HTTP only; 1 is worker-only; 2 holds daemon links and runs flagged jobs.
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 200,
  })
  try {
    await cluster.scheduleTestJob(0, { key: 'whole' })
    const [run] = await until('the job ran', async () => {
      const runs = await runsOf(cluster, 'whole')
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(cluster.route(1).pid)
    // The serving process has no runner at all.
    expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
    const worker = await cluster.jobDiagnostics(1)
    expect(worker.runners.map((runner) => runner.lane)).toEqual(['worker'])
    expect(worker.runners[0]?.kinds[TEST_JOB]?.runs).toBe(1)
    // The flagged kind: listed as not taken by the worker-only process ...
    expect(worker.runners[0]?.notTakenHere).toContainEqual({
      kind: TEST_FLAGGED_JOB,
      reason: expect.stringMatching(/needsMachineLink/),
    })
    // ... and run on the main loop of the process with daemon links, nowhere else.
    await cluster.scheduleTestJob(0, { kind: TEST_FLAGGED_JOB, key: 'flagged' })
    const [flagged] = await until('the flagged job ran', async () => {
      const runs = await runsOf(cluster, 'flagged')
      return runs.length > 0 ? runs : undefined
    })
    expect(flagged?.pid).toBe(cluster.route(2).pid)
    const linked = await cluster.jobDiagnostics(2)
    const lanes = linked.runners.map((runner) => runner.lane)
    expect(lanes).toContain('machine-link')
    const machineLink = linked.runners.find((runner) => runner.lane === 'machine-link')
    expect(machineLink?.kinds[TEST_FLAGGED_JOB]?.runs).toBe(1)
    expect(machineLink?.kinds[TEST_FLAGGED_JOB]?.maxLoopBlockMs).toBeLessThan(50)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg'],
  ['sqlite'],
] as const)('a write by a job in the worker reaches a device on the Sync process (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api,machine', 1: 'worker', 2: 'sync' },
    jobPollMs: 200,
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    const device = await openDevice(cluster.route(2))
    const sessionId = `sess-job-${mintDeviceId('jb_')}`
    const at = Date.now()
    await cluster.scheduleTestJob(0, {
      key: 'device',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until('the device has the job write', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    expect(Date.now() - at).toBeLessThan(2_000)
    expect((await runsOf(cluster, 'device'))[0]?.pid).toBe(cluster.route(1).pid)
    // The test reaction is opt-in: this cluster did not ask for it, so the session write ran
    // no job of it (with it, the worker counts a run even for a session it ignores).
    await delay(500)
    expect(
      (await cluster.jobDiagnostics(1)).runners[0]?.kinds[`reaction.${TEST_REACTION}`],
    ).toBeUndefined()
    await device.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test('the sweep runs as jobs: a command past start_by expires with no machine and no device', async () => {
  const pollMs = 500
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api,machine', 1: 'worker' },
    jobPollMs: pollMs,
  })
  try {
    // A machine of the workspace that never connects.
    const daemon = await cluster.enrollDaemon(0)
    const startBy = Date.now() + 1_000
    await cluster.machineCommand(0, {
      op: 'create',
      command: {
        id: 'expires-alone',
        machineId: daemon.machineId,
        partition: 'session:none',
        body: { n: 1 },
        startBy,
      },
    })
    const command = await until('the command expired', async () => {
      const view = (await cluster.machineCommand(0, { op: 'get', commandId: 'expires-alone' })) as {
        state: string
        reason: string | null
      }
      return view.state === 'expired' ? view : undefined
    })
    expect(command.reason).toBe('start-by-passed')
    // Due at start_by; the worker woke for it then, or found it at its next poll.
    expect(Date.now() - startBy).toBeLessThan(pollMs * 1.2 + 1_500)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('self-hosted: one worker child runs the jobs, and the server answers while it computes', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' ? status : undefined
    })
    expect(child.name).toBe('background worker')
    // No runner of lane `worker` in the serving process.
    expect(
      (await cluster.jobDiagnostics(0)).runners.filter((runner) => runner.lane === 'worker'),
    ).toEqual([])
    const version = (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
      components: { backgroundWorker?: { name: string; state: string } }
    }
    expect(version.components.backgroundWorker).toMatchObject({
      name: 'background worker',
      state: 'running',
    })

    // The sweep runs in the child.
    const daemon = await cluster.enrollDaemon(0)
    await cluster.machineCommand(0, {
      op: 'create',
      command: {
        id: 'expires-in-child',
        machineId: daemon.machineId,
        partition: 'session:none',
        body: { n: 1 },
        startBy: Date.now() + 300,
      },
    })
    await until('the command expired', async () => {
      const view = (await cluster.machineCommand(0, {
        op: 'get',
        commandId: 'expires-in-child',
      })) as { state: string }
      return view.state === 'expired'
    })

    // A job computes for 2 s and writes; the server answers every request meanwhile.
    await cluster.scheduleTestJob(0, { key: 'compute', payload: { computeMs: 2_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'compute'))?.holder),
    )
    const slowest = await (async () => {
      let max = 0
      const end = Date.now() + 1_500
      while (Date.now() < end) {
        const at = performance.now()
        const response = await fetch(`${cluster.route(0).httpUrl}/health`)
        expect(response.status).toBe(200)
        max = Math.max(max, performance.now() - at)
        await delay(50)
      }
      return max
    })()
    expect(slowest).toBeLessThan(100)
    const [run] = await until('the compute job ran', async () => {
      const runs = await runsOf(cluster, 'compute')
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a killed or stalled worker child restarts and the job is retried; a killed server takes its child with it, writing nothing after', async () => {
  const stallMs = 1_500
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
    workerStallMs: stallMs,
  })
  try {
    const running = async () =>
      await until('the background worker is running', async () => {
        const status = (await cluster.jobDiagnostics(0)).backgroundWorker
        return status?.state === 'running' && status.pid ? status : undefined
      })
    const first = await running()
    // KILLED mid-job: the job is retried by the next child, after its hold.
    await cluster.scheduleTestJob(0, { key: 'killed', payload: { sleepMs: 30_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'killed'))?.holder),
    )
    process.kill(first.pid as number, 'SIGKILL')
    const version = async () =>
      (
        (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
          components: { backgroundWorker?: { state: string; restarts: number } }
        }
      ).components.backgroundWorker
    // Requests are served while the child is down.
    expect((await fetch(`${cluster.route(0).httpUrl}/health`)).status).toBe(200)
    const second = await until('a new child runs', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' && status.pid && status.pid !== first.pid
        ? status
        : undefined
    })
    expect(second.restarts).toBeGreaterThanOrEqual(1)
    expect(await version()).toMatchObject({ state: 'running' })
    await until(
      'the job is retried with attempt 2',
      async () => (await cluster.jobRow(0, TEST_JOB, 'killed'))?.attempt === 2,
      TEST_JOB_HOLD_MS + 10_000,
    )

    // STALLED: no heartbeat for stallMs, so the child is killed and started again.
    process.kill(second.pid as number, 'SIGSTOP')
    const third = await until(
      'the stalled child was replaced',
      async () => {
        const status = (await cluster.jobDiagnostics(0)).backgroundWorker
        return status?.state === 'running' && status.pid && status.pid !== second.pid
          ? status
          : undefined
      },
      stallMs + 15_000,
    )
    expect(alive(second.pid as number)).toBe(false)

    // THE SERVER KILLED: the child exits by itself, at once, writing nothing after.
    await cluster.scheduleTestJob(0, { key: 'orphaned', payload: { sleepMs: 2_000 } })
    const held = await until('the child holds it', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'orphaned')
      return row?.holder ? row : undefined
    })
    await cluster.kill(0)
    const killedAt = Date.now()
    await until('the child exited', () => !alive(third.pid as number), 5_000)
    expect(Date.now() - killedAt).toBeLessThan(2_000)
    // Past the job's sleep: had the child lived on, it would have finished the job by now.
    await delay(3_000)
    await cluster.start(0)
    expect((await runsOf(cluster, 'orphaned')).filter((run) => run.pid === third.pid)).toEqual([])
    // Nor did it hand the job back: the row still names the dead child's hold.
    const row = await cluster.jobRow(0, TEST_JOB, 'orphaned')
    expect(row?.attempt).toBeGreaterThanOrEqual(held.attempt)
  } finally {
    await cluster.close()
  }
}, 240_000)

test('shutdown ends within its bound with a job running, and the job runs again after the restart; an explicit role list starts no child', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    // Process 0 names its roles, all of them: it starts no child. Process 1 names none and
    // starts one, as a self-hosted server does.
    roles: { 0: 'api,machine,worker' },
    backgroundWorker: { 1: 'child' },
    jobPollMs: 200,
  })
  try {
    const named = await cluster.jobDiagnostics(0)
    expect(named.backgroundWorker).toBeUndefined()
    expect(named.runners.map((runner) => runner.lane)).not.toContain('worker')
    await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(1)).backgroundWorker
      return status?.state === 'running'
    })
    await cluster.scheduleTestJob(1, { key: 'interrupted', payload: { sleepMs: 60_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'interrupted'))?.holder),
    )
    // SIGTERM: the server stops its child, which hands the running job back, then itself.
    const at = Date.now()
    await cluster.stop(1)
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(await cluster.jobRow(0, TEST_JOB, 'interrupted')).toMatchObject({
      holder: null,
      attempt: 1,
    })
    await cluster.start(1)
    await until('the job runs again in the new child', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'interrupted')
      return row?.holder !== null && row?.attempt === 2
    })
  } finally {
    await cluster.close()
  }
}, 240_000)

/**
 * A live Codex session on a machine of process `via`; the machine goes offline; then Stop is
 * pressed. Returns the record once it ended, and when Stop was pressed.
 */
async function stopOnOfflineMachine(cluster: Cluster, via: number, workerOf: number) {
  const daemon = await cluster.enrollDaemon(via)
  const socket = await cluster.connectDaemon(via, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_SESSIONS_HELD_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) frames.push(JSON.parse(raw.toString()) as ControlMessage)
  })
  const send = (message: DaemonMessage) => socket.send(JSON.stringify(message))
  const databaseId = 'core-test-daemon-db'
  const reports = daemonReportHistory(databaseId)
  await reports.attach({
    send,
    waitFor: (matches, timeoutMs) =>
      until('a daemon control frame', () => frames.find(matches), timeoutMs),
  })
  send({
    type: 'inventoryReport',
    machineId: daemon.machineId,
    inventory: fixtureInventory(),
  } as DaemonMessage)
  send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 })
  const held = await until('the sessions-held request', () =>
    frames.find(
      (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
        frame.type === 'machineSessionsHeldRequest',
    ),
  )
  send({
    type: 'machineSessionsHeld',
    requestId: held.requestId,
    sessions: [],
    otherDurableLabels: [],
  })
  // A live agent session on the machine.
  const { sessionId } = await until('the session is created', async () => {
    try {
      return (await cluster.session(via, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'codex',
      })) as { sessionId: string }
    } catch {
      return undefined
    }
  })
  // First start is a session.run command: receive it, ask for material, bind, then report it.
  const command = await until('the session.run command', () =>
    frames.find(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.run' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    ),
  )
  send({
    type: 'machineCommandsReceived',
    databaseId,
    epoch: command.epoch,
    mark: command.seq,
  })
  const requestId = `material-${randomUUID()}`
  send({
    type: 'sessionStartMaterialRequest',
    requestId,
    commandId: command.id,
    sessionId,
    cwd: '/proj',
  })
  const material = await until('the session start material', () =>
    frames.find(
      (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    ),
  )
  expect(material).toMatchObject({ ok: true })
  send({
    type: 'bind',
    sessionId,
    cmd: 'codex',
    cwd: '/proj',
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
  } as DaemonMessage)
  const saved = await reports.send([
    {
      kind: 'machineCommandResult',
      body: {
        epoch: command.epoch,
        id: command.id,
        state: 'succeeded',
        result: { cwd: '/proj' },
      },
    },
  ])
  expect(saved.refused).toEqual([])
  await until(
    'the session is live',
    async () =>
      ((await cluster.session(via, { op: 'read', sessionId })) as { status?: string }).status ===
      'live',
  )

  // The machine goes offline; then Stop is pressed.
  socket.terminate()
  const effectId = mintDeviceId('eff_')
  const pressedAt = Date.now()
  const reply = await cluster.client(via).sync.submit.mutate({
    mutationId: asMutationId(`mut_stop_${randomUUID()}`),
    command: 'effects.create',
    version: 1,
    input: {
      id: effectId,
      kind: 'session.interrupt',
      target: { kind: 'session', id: sessionId },
      input: { turn: '2026-12-02T10:00:00.000Z' },
    },
  })
  expect(reply.outcome).toBe('applied')
  const readRecord = async () =>
    (await cluster.session(via, { op: 'effect', effectId })) as {
      status: string
      error: { code: string } | null
    } | null
  const record = await until(
    'the stop record ends',
    async () => {
      const row = await readRecord()
      return row && row.status !== 'pending' && row.status !== 'running' ? row : undefined
    },
    30_000,
  ).catch(async (error: unknown) => {
    // Say where it stopped: the record, its command, the sweep's job and the worker's runner.
    const state = {
      record: await readRecord(),
      command: await cluster.machineCommand(via, { op: 'get', commandId: `effect:${effectId}` }),
      expireJob: await cluster.jobRow(via, 'machine-commands.expire', ''),
      worker: await cluster.jobDiagnostics(workerOf),
    }
    throw new Error(`${String(error)}\n${JSON.stringify(state, null, 1)}`)
  })
  return { record, pressedAt, effectId }
}

test("an offline machine's Stop fails 'unreachable' when the worker's sweep expires it, not at the last bound", async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    // 0 serves, holds the daemon and runs the Stop's record (its effect runner wakes on its own
    // commits); being no worker-only process, it runs no background job. 1 is worker-only: the
    // jobs, so the sweep, and with them the command's ended handler.
    roles: { 0: 'api,machine,worker', 1: 'worker' },
    // The legacy Stop executor uses a resident session: only process 0 runs it. Process 1
    // still runs the expiry job and its command-ended handler, which is this case's boundary.
    env: { 1: { PODIUM_CORE_TEST_EFFECTS: 'observe' } },
    jobPollMs: 500,
  })
  try {
    const { record, pressedAt, effectId } = await stopOnOfflineMachine(cluster, 0, 1)
    expect(record).toMatchObject({ status: 'failed', error: { code: 'unreachable' } })
    // Start-by (5 s), the poll and a run: far inside the last bound (30 s deadline + 5 s).
    expect(Date.now() - pressedAt).toBeLessThan(15_000)
    // The worker's sweep expired it; the serving process runs no job of lane `worker`.
    const worker = (await cluster.jobDiagnostics(1)).runners.find((r) => r.lane === 'worker')
    expect(worker?.kinds['machine-commands.expire']?.runs ?? 0).toBeGreaterThanOrEqual(1)
    expect((await cluster.jobDiagnostics(0)).runners.map((r) => r.lane)).not.toContain('worker')
    expect(
      await cluster.machineCommand(0, { op: 'get', commandId: `effect:${effectId}` }),
    ).toMatchObject({ state: 'expired' })
  } finally {
    await cluster.close()
  }
}, 180_000)

/** The child's resident memory, from Linux's `/proc` (undefined elsewhere). */
async function residentMb(pid: number): Promise<number | undefined> {
  try {
    const status = await Bun.file(`/proc/${pid}/status`).text()
    const kb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1])
    return Number.isFinite(kb) ? Math.round(kb / 102.4) / 10 : undefined
  } catch {
    return undefined
  }
}

// POD-7755: the self-hosted background worker child composes its store's ledger
// (`ledger-composition.ts`), so the Stop settler runs there when its sweep expires the command.
test.each([
  ['pg'],
  ['sqlite'],
] as const)("self-hosted: in the background worker child, an offline machine's Stop fails 'unreachable' when the child's sweep expires it (%s)", async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 1,
    sqliteProcesses: 1,
    // No role list: the server serves, holds the daemon and runs the record; its one child runs
    // the jobs, so the sweep and the command's ended handler.
    backgroundWorker: { 0: 'child' },
    jobPollMs: 500,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' ? status : undefined
    })
    const { record, pressedAt, effectId } = await stopOnOfflineMachine(cluster, 0, 0)
    expect(record).toMatchObject({ status: 'failed', error: { code: 'unreachable' } })
    // Start-by (5 s), the poll and a run: far inside the last bound (30 s deadline + 5 s).
    expect(Date.now() - pressedAt).toBeLessThan(15_000)
    // The child expired it: the serving process has no runner of lane `worker`.
    expect(
      (await cluster.jobDiagnostics(0)).runners.filter((runner) => runner.lane === 'worker'),
    ).toEqual([])
    expect(
      await cluster.machineCommand(0, { op: 'get', commandId: `effect:${effectId}` }),
    ).toMatchObject({ state: 'expired' })
    // Still the same child: it did not restart on the way.
    expect((await cluster.jobDiagnostics(0)).backgroundWorker?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg'],
  ['sqlite'],
] as const)('self-hosted: a write by a job in the background worker child reaches a device on the server (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 1,
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    // The device's `/feed` is relayed to the Sync child, as a self-hosted server does.
    syncChild: { 0: true },
    jobPollMs: 200,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' ? status : undefined
    })
    const daemon = await cluster.enrollDaemon(0)
    const device = await openDevice(cluster.route(0))
    const sessionId = `sess-child-${mintDeviceId('jb_')}`
    const at = Date.now()
    await cluster.scheduleTestJob(0, {
      key: 'child-device',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until('the device has the job write', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    // The job's wake-up, its run, the commit's wake-up and the log tail.
    expect(Date.now() - at).toBeLessThan(2_000)
    expect((await runsOf(cluster, 'child-device'))[0]?.pid).toBe(child.pid)
    await device.close()
    // The child at idle: a store, the job runner and a ledger composition; no socket, no
    // subscriber, no feed. Reported for POD-7755.
    await delay(3_000)
    console.log(
      `[POD-7755] ${engine}: background worker child idle RSS ${await residentMb(child.pid)} MB ` +
        `(server ${await residentMb(cluster.route(0).pid)} MB)`,
    )
  } finally {
    await cluster.close()
  }
}, 180_000)

/** A real daemon report enters whichever serving process owns the machine socket. */
async function openAttentionDevice(route: CoreTestRoute) {
  // Presence is on the request socket. Saved data has its separate Sync socket.
  const socket = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until('the attention client welcome', () =>
    frames.some((frame) => frame.type === 'welcome'),
  )
  return {
    socket,
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

async function attentionSession(cluster: Cluster, via: number) {
  const daemon = await cluster.enrollDaemon(via)
  const sessionId = `attention-${randomUUID()}`
  // This task observes a running agent. Starting a new process is a separate boundary.
  await cluster.sessionRow(via, {
    op: 'seed',
    row: { sessionId, machineId: daemon.machineId, status: 'live' },
  })
  const socket = await cluster.connectDaemon(via, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_SESSION_AGENT_STATE_V1,
    CAP_MACHINE_SESSIONS_HELD_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  const send = (msg: DaemonMessage) => socket.send(JSON.stringify(msg))
  const inventory = () =>
    send({
      type: 'inventoryReport',
      machineId: daemon.machineId,
      inventory: fixtureInventory(),
    } as DaemonMessage)
  const bind = {
    cmd: 'claude',
    cwd: '/core-test',
    agentKind: 'claude-code' as const,
    geometry: { cols: 80, rows: 24 },
  }
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    if (frame.type === 'inventoryRequest') inventory()
    if (frame.type === 'machineSessionsHeldRequest')
      send({
        type: 'machineSessionsHeld',
        requestId: frame.requestId,
        sessions: [{ sessionId, durableLabel: `podium-${sessionId}`, state: 'running', bind }],
        otherDurableLabels: [],
      } as DaemonMessage)
  })
  const reports = daemonReportHistory('core-test-daemon-db')
  await reports.attach({
    send,
    waitFor: async <T extends ControlMessage>(matches: (frame: ControlMessage) => frame is T) =>
      await until('the daemon control frame', () => frames.find(matches)),
  })
  inventory()
  send({ type: 'machineCommandsReceived', databaseId: 'core-test-daemon-db', epoch: 0, mark: 0 })
  send({ type: 'bind', sessionId, ...bind } as DaemonMessage)
  let tick = 0
  const state = async (phase: 'working' | 'needs_user' | 'errored') => {
    const value = {
      phase,
      since: new Date(Date.parse('2026-12-01T10:00:00.000Z') + tick++ * 1000).toISOString(),
      nativeSubagentCount: 0,
    }
    await until('the reported agent state is stored', async () => {
      const answer = await reports.send([
        { kind: 'sessionAgentState', body: { sessionId, state: value } },
      ])
      expect(answer.refused).toEqual([])
      const row = (await cluster.sessionRow(via, { op: 'read', sessionId })) as {
        agentState?: { phase?: string }
      }
      if (row.agentState?.phase === phase) return true
      await delay(25)
      return false
    })
  }
  await state('working')
  return { sessionId, state }
}

test.each([
  0, 1,
])('attention push: ingress on process %s, shared visibility and separate Postgres worker', async (via) => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api,machine', 1: 'api,machine', 2: 'worker' },
    jobPollMs: 200,
    env: {
      0: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      1: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      2: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
    },
  })
  try {
    await cluster.attentionPush(0, { action: 'configure' })
    const session = await attentionSession(cluster, via)
    const senderPid = cluster.route(2).pid
    const pushes = async () =>
      (await cluster.attentionPush(0, { action: 'pushes' })) as CoreAttentionPush[]
    const expectCount = async (count: number) => {
      await until(`${count} attention pushes`, async () => (await pushes()).length === count)
      await delay(250)
      const sent = await pushes()
      expect(sent).toHaveLength(count)
      expect(sent.every((push) => push.pid === senderPid)).toBe(true)
      expect(sent.every((push) => push.topic === 'attention-test-topic')).toBe(true)
    }
    const finished = async () =>
      await until(
        'the attention job finished',
        async () => (await cluster.jobRow(0, ATTENTION_PUSH.kind, session.sessionId)) == null,
      )

    await session.state('needs_user')
    await expectCount(1)
    await session.state('needs_user') // The unchanged attention phase does not count again.
    await expectCount(1)

    // The device is connected to the OTHER serving process, never the state ingress.
    const other = 1 - via
    const device = await openAttentionDevice(cluster.route(other))
    device.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    await until(
      'the other edge stored visible',
      async () => (await cluster.attentionPush(0, { action: 'visible' })) === true,
    )
    await session.state('errored')
    await finished()
    await expectCount(1)

    const alsoVisible = await openAttentionDevice(cluster.route(via))
    alsoVisible.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    // Wait for this socket's write, not just for the already visible member row.
    alsoVisible.socket.send(JSON.stringify({ type: 'ping' }))
    await delay(250)
    device.socket.send(JSON.stringify({ type: 'presence', visible: false }))
    expect(await cluster.attentionPush(0, { action: 'visible' })).toBe(true)
    await session.state('needs_user')
    await finished()
    await expectCount(1)
    await alsoVisible.close()
    await until(
      'all windows hidden',
      async () => (await cluster.attentionPush(0, { action: 'visible' })) === false,
    )
    await session.state('errored')
    await expectCount(2)

    device.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    await until(
      'the other edge renewed visible',
      async () => (await cluster.attentionPush(0, { action: 'visible' })) === true,
    )
    await session.state('needs_user')
    await finished()
    await expectCount(2)
    expect(await cluster.attentionPush(other, { action: 'expire' })).toBe(false)
    await session.state('errored')
    await expectCount(3)

    // The row is committed while the worker is down, then undone before its first claim.
    await cluster.stop(2)
    await session.state('working')
    await session.state('needs_user')
    expect(await cluster.jobRow(0, ATTENTION_PUSH.kind, session.sessionId)).not.toBeNull()
    await session.state('working')
    await cluster.start(2)
    await finished()
    await expectCount(3)
    // Machine edges may run temporary daemon-link jobs, but attention belongs to the worker.
    for (const index of [0, 1]) {
      const { runners } = await cluster.jobDiagnostics(index)
      expect(runners.every((runner) => runner.lane === 'machine-link')).toBe(true)
      expect(runners.flatMap((runner) => Object.keys(runner.kinds))).not.toContain(
        ATTENTION_PUSH.kind,
      )
    }
    await device.close()
  } finally {
    await cluster.close()
  }
}, 180_000)
