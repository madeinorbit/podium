/**
 * THE STOP OF A POOL PROCESS (POD-8483), on Postgres, with SIGTERM as a rolling deploy sends it.
 *
 * - api: a slow write in flight completes and its answer reaches the caller; a new request
 *   during the stop is refused, `/ready` and `/version` with 503 (what the front reads as
 *   "stopping").
 * - Sync: 200 feed sockets are closed with 1012 over the stop window, no more than a tenth of
 *   them in any one second, and each client resumes on another Sync process by its position,
 *   without a full bootstrap.
 * - worker: a held run that outlives the grace is handed back and another worker claims it
 *   within one poll, not after its hold; a run that ends within the grace finishes. A mail
 *   delivery run (`messages.deliver`, POD-8471) stopped in the middle of its walk is handed back
 *   the same way, and the other worker finishes the target with each row handed on once.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type FeedTestClient,
  openFeedClient,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import type { ParkedMailState } from './test-support/core-test-delivery'
import { TEST_HELD_JOB, TEST_HELD_JOB_HOLD_MS, TEST_JOB } from './test-support/core-test-job-kinds'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { CORE_TEST_SLOW_WRITE_ENV, SLOW_WRITE_PATH } from './test-support/core-test-slow-write'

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

test('api: a slow write in flight during SIGTERM completes and answers; a new request gets 503 from /version', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'api' },
    // The pool default, named: the cluster shortens it for its other tests.
    env: { 0: { PODIUM_API_STOP_GRACE_MS: '20000', [CORE_TEST_SLOW_WRITE_ENV]: '1' } },
  })
  try {
    const route = cluster.route(0)
    expect((await fetch(`${route.httpUrl}/version`)).status).toBe(200)
    const writeMs = 3_000
    const sent = Date.now()
    const answer = fetch(`${route.httpUrl}${SLOW_WRITE_PATH}?key=in-flight&ms=${writeMs}`, {
      method: 'POST',
      headers: route.clientHeaders,
    })
    // The request has reached the process; then the deploy stops it.
    await delay(300)
    const stopAt = Date.now()
    const stopped = cluster.stop(0)
    const refused = await until('a new request is refused while the write finishes', async () => {
      const response = await fetch(`${route.httpUrl}/version`).catch(() => undefined)
      return response?.status === 503 ? response : undefined
    })
    expect(refused.status).toBe(503)
    const refusedAt = Date.now()
    // Refused at once, long before the write in flight ends.
    expect(refusedAt - sent).toBeLessThan(writeMs)

    const response = await answer
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ written: 'in-flight' })
    await stopped
    const stopMs = Date.now() - stopAt
    console.log(`[POD-8483] api stop with a ${writeMs} ms write in flight took ${stopMs} ms`)
    // It waited for the write, and not for the whole grace.
    expect(stopMs).toBeGreaterThanOrEqual(writeMs - 300 - 100)
    expect(stopMs).toBeLessThan(15_000)
    // The write is in the database: the answer the caller got is true.
    const runs = await cluster.jobRuns(1)
    expect(runs.filter((run) => run.key === 'in-flight')).toHaveLength(1)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('Sync: SIGTERM closes 200 feed sockets with 1012 over the window, at most a tenth in any second; each resumes elsewhere without a bootstrap', async () => {
  const sockets = 200
  const windowMs = 10_000
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'sync' },
    // The pool default, named: the cluster shortens it for its other tests.
    env: { 1: { PODIUM_SYNC_STOP_WINDOW_MS: String(windowMs) } },
  })
  const clients: FeedTestClient[] = []
  const again: FeedTestClient[] = []
  try {
    const stopping = cluster.route(1)
    for (let at = 0; at < sockets; at += 20) {
      clients.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(20, sockets - at) }, () =>
            openFeedClient(stopping.feedSocketUrl, stopping.clientHeaders),
          ),
        )),
      )
    }
    const resumes = await Promise.all(
      clients.map(
        async (client) =>
          (await client.frame('feedResume')) as {
            feedId: string
            epoch: string
          },
      ),
    )
    for (const client of clients) await client.frame('welcome')
    expect((await fetch(`${stopping.httpUrl}/health`)).status).toBe(200)

    const stopAt = Date.now()
    const stopped = cluster.stop(1)
    // `/health` answers 503 at once: the front sends it no new socket.
    await until('the stopping Sync process answers /health 503', async () => {
      const response = await fetch(`${stopping.httpUrl}/health`).catch(() => undefined)
      return response?.status === 503
    })
    const closes = await Promise.all(clients.map((client) => client.closed(windowMs + 10_000)))
    await stopped
    const stopMs = Date.now() - stopAt

    expect(new Set(closes.map((close) => close.code))).toEqual(new Set([1012]))
    const times = closes.map((close) => close.at).sort((a, b) => a - b)
    const spread = (times.at(-1) as number) - (times[0] as number)
    // No more than a tenth in any one second: the close a tenth later comes a second later.
    let densest = 0
    for (let i = 0; i < times.length; i++) {
      let j = i
      while (j < times.length && (times[j] as number) - (times[i] as number) < 1_000) j++
      densest = Math.max(densest, j - i)
    }
    console.log(
      `[POD-8483] Sync stop: ${sockets} sockets closed over ${spread} ms (window ${windowMs}), ` +
        `densest second ${densest}, the stop took ${stopMs} ms`,
    )
    expect(densest).toBeLessThanOrEqual(sockets / 10)
    expect(spread).toBeGreaterThan(windowMs * 0.8)
    expect(stopMs).toBeLessThan(windowMs + 5_000)

    // Each client app resumes on the other Sync process by its position: no full bootstrap.
    const other = cluster.route(2)
    for (const [i, client] of clients.entries()) {
      const resume = resumes[i] as { feedId: string; epoch: string }
      again.push(
        await openFeedClient(other.feedSocketUrl, other.clientHeaders, {
          cursor: { feedId: resume.feedId, epoch: resume.epoch, seq: client.seq() },
        }),
      )
    }
    for (const client of again) {
      await client.frame('welcome')
      await client.frame('feedResume')
      expect(
        client.frames.some(
          (frame) =>
            frame.type === 'feedResyncRequired' ||
            frame.type === 'feedRescope' ||
            frame.type === 'feedBootstrap',
        ),
      ).toBe(false)
    }
  } finally {
    await Promise.all([...clients, ...again].map((client) => client.close().catch(() => {})))
    await cluster.close()
  }
}, 240_000)

test('worker: SIGTERM hands back a held run that outlives the grace and another worker claims it within one poll; a run that ends within the grace finishes', async () => {
  const graceMs = 4_000
  const pollMs = 200
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'worker' },
    jobPollMs: pollMs,
    env: { 1: { PODIUM_WORKER_STOP_GRACE_MS: String(graceMs) } },
  })
  try {
    // Only process 1 takes the jobs.
    await cluster.kill(2)
    await cluster.scheduleTestJob(0, {
      kind: TEST_HELD_JOB,
      key: 'held-long',
      payload: { sleepMs: 120_000 },
    })
    await cluster.scheduleTestJob(0, { key: 'ends-in-grace', payload: { sleepMs: 1_500 } })
    const held = await until('process 1 runs both', async () => {
      const long = await cluster.jobRow(0, TEST_HELD_JOB, 'held-long')
      const short = await cluster.jobRow(0, TEST_JOB, 'ends-in-grace')
      return long?.holder && short?.holder ? long : undefined
    })
    expect(held.attempt).toBe(1)
    await cluster.start(2)
    await until('process 2 runs its job runner', async () =>
      (await cluster.jobDiagnostics(2)).runners.some((runner) => runner.lane === 'worker'),
    )
    const worker1 = cluster.route(1).pid

    const stopAt = Date.now()
    await cluster.stop(1)
    const stoppedAt = Date.now()
    const stopMs = stoppedAt - stopAt
    // The grace, then the hand-back: not cut short, not the hold.
    expect(stopMs).toBeGreaterThanOrEqual(graceMs - 100)
    expect(stopMs).toBeLessThan(graceMs + 5_000)

    // The run that ended within the grace finished on process 1.
    const finished = (await cluster.jobRuns(0)).filter((run) => run.key === 'ends-in-grace')
    expect(finished).toEqual([{ key: 'ends-in-grace', pid: worker1, attempt: 1 }])
    expect(await cluster.jobRow(0, TEST_JOB, 'ends-in-grace')).toBeNull()

    // The held run was handed back due at once: process 2 claims it within a poll.
    const taken = await until(
      'process 2 claims the handed-back row',
      async () => {
        const row = await cluster.jobRow(0, TEST_HELD_JOB, 'held-long')
        return row?.holder && row.holder !== held.holder ? row : undefined
      },
      TEST_HELD_JOB_HOLD_MS,
    )
    const claimMs = Date.now() - stoppedAt
    console.log(
      `[POD-8483] worker stop took ${stopMs} ms (grace ${graceMs}); the handed-back held run ` +
        `was claimed ${claimMs} ms later (poll ${pollMs}, hold ${TEST_HELD_JOB_HOLD_MS})`,
    )
    expect(taken.attempt).toBe(2)
    // One poll and its jitter, with room for the reads of this test: far below the hold.
    expect(claimMs).toBeLessThan(pollMs * 1.2 + 1_500)
  } finally {
    await cluster.close()
  }
}, 240_000)

test('worker: SIGTERM in the middle of a mail delivery walk hands the target back; the other worker finishes it within a poll, each row handed on once', async () => {
  const pollMs = 50
  // As POD-8471's kill test: worker 1 stalls for good after two hand-ons of its walk.
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'api', 1: 'worker', 2: 'worker', 3: 'machine' },
    jobPollMs: pollMs,
    env: { 1: { PODIUM_CORE_TEST_DELIVERY_STALL_AFTER: '2' } },
  })
  const ids = [0, 1, 2, 3].map((i) => `parked-stop-${i}-${crypto.randomUUID()}`)
  const parked = async () =>
    (await cluster.session(0, {
      op: 'delivery',
      input: { action: 'parkedState', ids },
    })) as ParkedMailState
  try {
    await cluster.stop(2)
    // The session's machine, with no process holding it: the pass writes its commands.
    const daemon = await enrollCoreTestMachine(cluster, 3)
    await cluster.stop(3)
    await cluster.session(0, {
      op: 'delivery',
      input: { action: 'parked', machineId: daemon.machineId, ids },
    })
    await until('worker 1 hands on two rows', async () => {
      const state = await parked()
      return state.messages.filter((row) => row.deliveryStatus !== 'stored').length >= 2
    })
    const midWalk = await parked()
    expect(midWalk.messages.filter((row) => row.deliveryStatus === 'stored')).toHaveLength(2)
    const holder = midWalk.job?.holder
    expect(holder).toBeTruthy()
    await cluster.start(2)
    await until('process 2 runs its job runner', async () =>
      (await cluster.jobDiagnostics(2)).runners.some((runner) => runner.lane === 'worker'),
    )

    const stopAt = Date.now()
    await cluster.stop(1)
    const stoppedAt = Date.now()
    // The cluster's grace (1 s), the settle, the hand-back: not the hold.
    expect(stoppedAt - stopAt).toBeLessThan(8_000)
    await until('the row leaves worker 1', async () => {
      const job = (await parked()).job
      return job === null || (job.holder !== null && job.holder !== holder)
    })
    const takenMs = Date.now() - stoppedAt
    await until('worker 2 finishes the target', async () => (await parked()).job === null, 30_000)
    console.log(
      `[POD-8483] delivery stop took ${stoppedAt - stopAt} ms; worker 2 had the target ` +
        `${takenMs} ms later (poll ${pollMs})`,
    )
    expect(takenMs).toBeLessThan(pollMs * 1.2 + 1_500)
    const state = await parked()
    expect(state.messages.filter((row) => row.deliveryStatus === 'stored')).toEqual([])
    expect([...state.queued].sort()).toEqual([...ids].sort())
    expect(Object.keys(state.delivers).sort()).toEqual([...ids].sort())
    expect(Object.values(state.delivers).filter((tries) => tries > 1)).toEqual([])
    expect(state.runs).toEqual([{ id: expect.any(String), machineId: daemon.machineId }])
  } finally {
    await cluster.close()
  }
}, 180_000)
