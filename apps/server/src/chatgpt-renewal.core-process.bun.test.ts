/**
 * ONE CHATGPT RENEWAL CALL PER SIGN-IN, ACROSS SERVER PROCESSES (POD-8106).
 *
 * The call to OpenAI's token endpoint is the background job `credentials.chatgpt-renew`; a
 * caller schedules it and waits on rows. OpenAI is the fake of `fake-openai.ts`, served over HTTP
 * to every Core (`servedOpenAi` below), which counts the renewal requests it receives. The caller
 * is the `credentials.chatgpt-renew` scenario's trigger (`chatgpt-renew-scenarios.ts`): the
 * composed keeper of a process with the `api` role asking for a session token.
 *
 * - Two `api` processes and one `machine,worker` process (its worker inline), both engines: two
 *   callers at the same moment, one renewal request, the same token for both.
 * - Two workers (Postgres): the holder killed before its call, killed after OpenAI answered and
 *   before the save (the fake then accepts or refuses the old refresh token), and stopped in
 *   order while the answer is held back.
 * - One worker (SQLite, the self-hosted default): the held pool beside four busy ordinary slots,
 *   no worker at all, a restart of every process while the job is due, and the one worker killed
 *   mid-call and restarted.
 */
import { expect, test } from 'bun:test'
import { fakeOpenAi } from './modules/credentials/chatgpt-plan/fake-openai'
import { NO_WORKER_MESSAGE } from './modules/credentials/chatgpt-plan/keeper'
import { OPENAI_AUTH_ISSUER } from './modules/credentials/chatgpt-plan/openai'
import {
  type RenewState,
  type RenewTriggerAnswer,
  SERVED_REFRESH_COUNT_PATH,
} from './test-support/chatgpt-renew-scenarios'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

/** The renewal requests among the forms the fake received. */
const refreshForms = (openai: ReturnType<typeof fakeOpenAi>) =>
  openai.state.tokenForms.filter((form) => form.get('grant_type') === 'refresh_token')

/**
 * The fake OpenAI, served over HTTP to every Core; it also answers how many renewal requests it
 * received ({@link SERVED_REFRESH_COUNT_PATH}), which a scenario's count reads inside a Core.
 */
function servedOpenAi() {
  const openai = fakeOpenAi()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === SERVED_REFRESH_COUNT_PATH) {
        return new Response(String(refreshForms(openai).length))
      }
      return await openai.fetch(`${OPENAI_AUTH_ISSUER}${url.pathname}`, {
        method: request.method,
        body: request.method === 'GET' ? undefined : await request.text(),
      })
    },
  })
  return {
    openai,
    origin: `http://127.0.0.1:${server.port}`,
    /** The environment every Core needs to reach it. */
    env: {
      PODIUM_DEVELOPMENT: '1',
      PODIUM_CORE_TEST_OPENAI_API: `http://127.0.0.1:${server.port}`,
    },
    close: () => server.stop(true),
  }
}

/**
 * An answer whose status and first bytes arrive, and whose rest waits for `release`: OpenAI has
 * answered (it replaced the refresh token), and the worker has not read the whole answer yet.
 */
function stalledAnswer(release: Promise<void>): Response {
  const body = JSON.stringify({
    access_token: 'FAKE-access-token-stalled',
    refresh_token: 'FAKE-refresh-token-stalled',
    token_type: 'Bearer',
    expires_in: 3600,
  })
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(body.slice(0, 10)))
        await release
        controller.enqueue(encoder.encode(body.slice(10)))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const RENEW = 'credentials.chatgpt-renew'
const never = new Promise<void>(() => {})
const reused = () => Response.json({ error: 'refresh_token_reused' }, { status: 400 })

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

const step = async (cluster: Cluster, scenario: string, at = 0) =>
  await cluster.effectOnce(at, { op: 'trigger', scenario: `${RENEW}.${scenario}` })
const state = async (cluster: Cluster) => (await step(cluster, 'state')) as RenewState
/** A caller asking process 0 for a session token; settles to its answer or its refusal. */
const caller = (cluster: Cluster) => {
  const started = Date.now()
  return cluster.effectOnce(0, { op: 'trigger', scenario: RENEW }).then(
    (answer) => ({ answer: answer as RenewTriggerAnswer, ms: Date.now() - started }),
    (error: unknown) => ({ refused: (error as Error).message, ms: Date.now() - started }),
  )
}
/**
 * Wait for the renewal row to go. A caller is woken by the save, which commits before the job's
 * finish, so a check of the row right after an answer would race it.
 */
const finished = async (cluster: Cluster) =>
  await until(async () => (await state(cluster)).row === null, 'the renewal to finish')
/** The index of the worker process that holds the renewal row now. */
async function holderIndex(cluster: Cluster, workers: readonly number[]): Promise<number> {
  let holder: string | null = null
  await until(async () => {
    holder = (await state(cluster)).row?.holder ?? null
    return holder !== null
  }, 'a worker to hold the renewal')
  const index = workers.find((i) => (holder ?? '').includes(String(cluster.route(i).pid)))
  if (index === undefined) throw new Error(`no worker process holds ${holder}`)
  return index
}
function dump(cluster: Cluster, error: unknown): Error {
  const outputs = Array.from({ length: cluster.size }, (_, i) => {
    try {
      return `--- ${i} ---\n${cluster.output(i)}`
    } catch {
      return `--- ${i} --- (not running)`
    }
  })
  return new Error(
    `${error instanceof Error ? error.message : String(error)}\n${outputs.join('\n')}`,
    { cause: error },
  )
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: two machine processes ask at once; one renewal request; both get its token`, async () => {
    const api = servedOpenAi()
    try {
      const seen = await expectEffectOnceAcrossProcesses(
        engine,
        RENEW,
        async (cluster) => {
          // The job ran in the machine,worker process; nothing is left to run. A caller is woken
          // by the save, which commits before the job's finish: wait for the finish too.
          await until(async () => (await state(cluster)).row === null, 'the renewal to finish')
        },
        {
          // The askers are machine processes (POD-8102): the keeper is a registry module, which
          // an api process reaches through tRPC only, answered 503 until POD-8105.
          roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
          triggerAt: [0, 1],
          machineAt: 2,
          backgroundWorker: { 2: 'inline' },
          env: { 0: api.env, 1: api.env, 2: api.env },
        },
      )
      expect(seen.triggers).toEqual(['ok', 'ok'])
      expect(seen.counts).toEqual([1, 1])
      const answers = seen.answers as RenewTriggerAnswer[]
      expect(answers[0]?.token).toBe('FAKE-access-token-1')
      expect(answers[1]?.token).toBe(answers[0]?.token)
      expect(refreshForms(api.openai)).toHaveLength(1)
      // Acceptance 9: a caller's wait, schedule to renewed token.
      console.log(`[POD-8106] ${engine} caller waits ms: ${answers.map((a) => a.waitedMs)}`)
    } finally {
      api.close()
    }
  }, 240_000)
}

test('pg: two workers; a holder killed before or after its call, or stopped in order', async () => {
  const api = servedOpenAi()
  const env = { 0: api.env, 1: api.env, 2: api.env, 3: api.env }
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    // The asker (0) is a machine process (POD-8102): the keeper is a registry module.
    roles: { 0: 'machine', 1: 'worker', 2: 'worker', 3: 'machine' },
    jobPollMs: 500,
    env,
  })
  const workers = [1, 2] as const
  try {
    await cluster.effectOnce(0, { op: 'seed', scenario: RENEW, machineId: 'none' })

    // Acceptance 3: killed before its call took effect (the fake never answers it).
    let hang = true
    api.openai.state.beforeTokenAnswer = async () => {
      if (!hang) return
      hang = false
      await never
    }
    const first = caller(cluster)
    await until(() => refreshForms(api.openai).length === 1, 'the first renewal request')
    const killed = await holderIndex(cluster, workers)
    const killedAt = Date.now()
    await cluster.kill(killed)
    const served = await first
    expect(served).toMatchObject({ answer: { token: 'FAKE-access-token-1' } })
    expect(served.ms).toBeLessThan(21_000)
    console.log(`[POD-8106] killed before the call: replaced after ${Date.now() - killedAt} ms`)
    expect(refreshForms(api.openai)).toHaveLength(2)
    await finished(cluster)
    expect(await state(cluster)).toMatchObject({ seq: 2, status: 'ok', row: null })
    await cluster.start(killed)

    // Killed after OpenAI answered and before the save; the fake accepts the old token again.
    expect(await step(cluster, 'respend')).toBe(3)
    api.openai.state.tokenQueue.push(() => stalledAnswer(never))
    const second = caller(cluster)
    await until(() => refreshForms(api.openai).length === 3, 'the stalled renewal request')
    const killed2 = await holderIndex(cluster, workers)
    await cluster.kill(killed2)
    expect(await second).toMatchObject({ answer: { token: 'FAKE-access-token-2' } })
    const again = refreshForms(api.openai).slice(2)
    expect(again.map((form) => form.get('refresh_token'))).toEqual([
      'FAKE-refresh-token-1',
      'FAKE-refresh-token-1',
    ])
    await finished(cluster)
    expect(await state(cluster)).toMatchObject({ seq: 4, status: 'ok', row: null })
    await cluster.start(killed2)

    // The same, and the fake refuses the old token as reused: marked, and the job ends.
    expect(await step(cluster, 'respend')).toBe(5)
    api.openai.state.tokenQueue.push(() => stalledAnswer(never), reused)
    const third = caller(cluster)
    await until(() => refreshForms(api.openai).length === 5, 'the third stalled request')
    const killed3 = await holderIndex(cluster, workers)
    await cluster.kill(killed3)
    expect(await third).toMatchObject({ refused: expect.stringContaining('needs attention') })
    await finished(cluster)
    expect(await state(cluster)).toMatchObject({ seq: 5, status: 'attention', row: null })
    await Bun.sleep(2_000)
    expect(refreshForms(api.openai)).toHaveLength(6)
    await cluster.start(killed3)

    // Acceptance 3a: the holder stops in order while the answer is held back; it is saved.
    expect(await step(cluster, 'respend')).toBe(6)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = true
    api.openai.state.beforeTokenAnswer = async () => {
      if (!held) return
      held = false
      await gate
    }
    const fourth = caller(cluster)
    await until(() => refreshForms(api.openai).length === 7, 'the held renewal request')
    const stopped = await holderIndex(cluster, workers)
    const stopping = cluster.stop(stopped)
    await Bun.sleep(1_000)
    release()
    await stopping
    expect(await fourth).toMatchObject({ answer: { token: expect.stringMatching(/^FAKE-/) } })
    await Bun.sleep(2_000)
    // The other worker took the released row, found the saved set and made no second call.
    expect(refreshForms(api.openai)).toHaveLength(7)
    await finished(cluster)
    expect(await state(cluster)).toMatchObject({ seq: 7, status: 'ok', row: null })
    await cluster.start(stopped)

    // An orderly stop while OpenAI's answer is out longer than the worker's 5 s stop bound, and
    // OpenAI has rotated the token (the answer never arrives). The row stays held
    // (`keepHoldAtStop`), so nobody calls during the hold. Then one holder calls with the old
    // token and is refused as reused, and the sign-in is marked. That is the same end as a crash
    // after OpenAI answered.
    expect(await step(cluster, 'respend')).toBe(8)
    api.openai.state.tokenQueue.push(() => stalledAnswer(never), reused)
    const fifth = caller(cluster)
    await until(() => refreshForms(api.openai).length === 8, 'the renewal request out at the stop')
    const stopped2 = await holderIndex(cluster, workers)
    const stoppedAt = Date.now()
    await cluster.stop(stopped2)
    expect((await state(cluster)).row).toMatchObject({ holder: expect.any(String), attempt: 1 })
    await until(() => refreshForms(api.openai).length === 9, 'the call after the hold', 40_000)
    const calledAfterMs = Date.now() - stoppedAt
    // Handed back at the bound, the row would have been called again about 5 s after the stop.
    expect(calledAfterMs).toBeGreaterThanOrEqual(8_000)
    await until(async () => (await state(cluster)).row === null, 'the marked renewal to finish')
    expect(await state(cluster)).toMatchObject({ seq: 8, status: 'attention', row: null })
    const fifthOutcome = await fifth
    console.log(
      `[POD-8106] stopped with the answer out: called again after ${calledAfterMs} ms; the caller was refused after ${fifthOutcome.ms} ms (${'refused' in fifthOutcome ? fifthOutcome.refused : 'not refused'})`,
    )
    // The mark ends the caller's wait at once: the clear "sign in again" refusal.
    expect(fifthOutcome).toMatchObject({ refused: expect.stringContaining('needs attention') })
    await Bun.sleep(2_000)
    expect(refreshForms(api.openai)).toHaveLength(9)
  } catch (error) {
    throw dump(cluster, error)
  } finally {
    await cluster.close()
    api.close()
  }
}, 300_000)

test('sqlite: one worker; held pool, no worker, a restart of every process, a killed worker', async () => {
  const api = servedOpenAi()
  const env = { 0: api.env, 1: api.env, 2: api.env }
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 3,
    // The asker (0) is a machine process (POD-8102): the keeper is a registry module.
    roles: { 0: 'machine', 1: 'machine', 2: 'worker' },
    jobPollMs: 500,
    env,
  })
  const WORKER = 2
  try {
    await cluster.effectOnce(0, { op: 'seed', scenario: RENEW, machineId: 'none' })

    // Acceptance 3c: eight ordinary jobs of the install keep the four ordinary slots busy.
    for (let i = 0; i < 8; i++) {
      await cluster.scheduleTestJob(0, {
        key: `busy-${i}`,
        payload: { sleepMs: 2_500 },
        install: true,
      })
    }
    await Bun.sleep(500)
    const busy = (await caller(cluster)) as { answer: RenewTriggerAnswer; ms: number }
    expect(busy.answer.token).toBe('FAKE-access-token-1')
    expect(busy.answer.waitedMs).toBeLessThan(2_000)
    console.log(
      `[POD-8106] beside busy ordinary slots the caller waited ${busy.answer.waitedMs} ms`,
    )
    // The caller is woken by the save, before the job's finish: let the row go first.
    await until(async () => (await state(cluster)).row === null, 'the renewal to finish')

    // Acceptance 3b: no worker runs.
    await cluster.kill(WORKER)
    await step(cluster, 'respend')
    const spent = await caller(cluster)
    expect(spent).toMatchObject({ refused: expect.stringContaining(NO_WORKER_MESSAGE) })
    expect(spent.ms).toBeGreaterThanOrEqual(20_000)
    expect(cluster.output(0)).toContain('no background worker claimed a ChatGPT sign-in renewal')
    expect(cluster.output(0)).toContain(RENEW)
    await step(cluster, 'usable')
    const usable = await caller(cluster)
    expect(usable).toMatchObject({
      answer: { token: expect.stringMatching(/^FAKE-access-token-seeded-/) },
    })
    await step(cluster, 'respend')
    const marked = caller(cluster)
    await Bun.sleep(1_000)
    await step(cluster, 'mark')
    const refused = await marked
    expect(refused).toMatchObject({ refused: expect.stringContaining('needs attention') })
    expect(refused.ms).toBeLessThan(5_000)

    // Acceptance 5: every process restarts while the renewal is due; it runs after the start.
    const before = (await step(cluster, 'respend')) as number
    await step(cluster, 'schedule')
    await cluster.kill(0)
    await cluster.kill(1)
    for (const index of [0, 1, WORKER]) await cluster.start(index)
    // The save comes before the run's finish: wait for both.
    await until(async () => {
      const now = await state(cluster)
      return now.seq > before && now.row === null
    }, 'the due renewal after restart')
    expect(await state(cluster)).toMatchObject({ seq: before + 1, status: 'ok', row: null })

    // Acceptance 3a, one worker: the holder is killed mid-call and replaced when it restarts.
    await step(cluster, 'respend')
    const seq = (await state(cluster)).seq
    let hang = true
    api.openai.state.beforeTokenAnswer = async () => {
      if (!hang) return
      hang = false
      await never
    }
    const count = refreshForms(api.openai).length
    const waiting = caller(cluster)
    await until(() => refreshForms(api.openai).length === count + 1, 'the request to kill')
    const killedAt = Date.now()
    await cluster.kill(WORKER)
    await cluster.start(WORKER)
    const restartedMs = Date.now() - killedAt
    await until(async () => (await state(cluster)).seq > seq, 'the renewal after the restart')
    const renewedMs = Date.now() - killedAt
    const outcome = await waiting
    console.log(
      `[POD-8106] one worker killed mid-call: restarted after ${restartedMs} ms, renewed after ${renewedMs} ms; the caller ${'answer' in outcome ? 'got the token' : `was refused (${outcome.refused})`} after ${outcome.ms} ms`,
    )
    expect((await state(cluster)).seq).toBe(seq + 1)
  } catch (error) {
    throw dump(cluster, error)
  } finally {
    await cluster.close()
    api.close()
  }
}, 300_000)
