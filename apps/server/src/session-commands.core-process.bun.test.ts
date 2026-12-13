/**
 * SESSION COMMANDS CREATED FROM ROWS (POD-8161, acceptance 2 to 5b), on both engines, in the
 * api-alone shape (`test-support/api-alone.ts`): process A with only the `api` role takes the
 * request, process M with only the `machine` role runs what it wrote.
 *
 * - 5b: A registers no effect executor (its registry is empty); M holds every served kind; a
 *   `refreshAssistant` record created through A runs once, on M.
 * - 5 and 3: with M stopped, a start created through A answers at once and its record stays
 *   `pending`: no executor code ran in A. Two requests with one mutation id write one record;
 *   two different ones write two (4, on the receipt).
 * - 5: a record left `running` when M stopped is recovered once by M after its restart.
 * - 3: when the machine is back on M, the waiting start runs once, on M.
 * - 2: A stopped right after the commit of a create: M starts it all the same.
 * - POD-8365: `sessions.create` and `issues.start` through A with M stopped answer at once with
 *   the pending record; `effects.wait` names the machine it waits for. It runs once M is back.
 */
import { expect, test } from 'bun:test'
import { mintDeviceId } from '@podium/model'
import { SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { ISSUE_WORK_EFFECT_KIND, type IssueStartAccepted } from './modules/issues/work-effects'
import { SESSION_LAUNCH_KIND } from './modules/sessions/session-launch-kind'
import type { EffectRow } from './store/effects'
import {
  type ApiAloneHarness,
  type ApiAloneProcess,
  sendProcedure,
  startApiAlone,
} from './test-support/api-alone'

const ENGINES = ['sqlite', 'pg'] as const

/** A shell's start on the fixture machine, through `effects.create` on `to`. */
async function createStart(
  to: ApiAloneProcess,
  h: ApiAloneHarness,
  mutationId: string,
  effectId = mintDeviceId('eff_'),
  sessionId: string = crypto.randomUUID(),
) {
  const answer = await sendProcedure(to, 'sync.submit', 'mutation', {
    mutationId,
    command: 'effects.create',
    version: 1,
    input: {
      id: effectId,
      kind: SESSION_LAUNCH_KIND,
      target: { kind: 'session', id: sessionId },
      input: { agentKind: 'shell', cwd: '/srv/repo', machineId: h.fixtures.machineId },
    },
  })
  return { answer, effectId, sessionId }
}

const effectOn = async (to: { op: ApiAloneProcess['op'] }, effectId: string) =>
  (await to.op({ op: 'effect', effectId })) as EffectRow | null

async function until<T>(read: () => Promise<T | undefined>, what: string, withinMs = 20_000) {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() - started > withinMs) throw new Error(`${what} within ${withinMs} ms`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** A tRPC answer's data, as a client app reads it without a transformer. */
const dataOf = (answer: { readonly body: unknown }) =>
  (answer.body as { result?: { data?: unknown } } | null)?.result?.data

const ended = (row: EffectRow | null) =>
  row !== null && row.status !== 'pending' && row.status !== 'running' ? row : undefined

for (const engine of ENGINES) {
  test(`${engine}: a session command's record is created by the api process and run by the machine process`, async () => {
    const h = await startApiAlone(engine)
    try {
      const machine = { op: h.machineOp }

      // 5b: the executors are the live part's: none in A, every served kind in M.
      expect(await h.a.op({ op: 'executorKinds' })).toEqual([])
      expect(await h.machineOp({ op: 'executorKinds' })).toEqual([...SERVED_EFFECT_KINDS].sort())

      // 5 and 3: M stopped. A answers at once; the record waits, and nothing ran in A.
      await h.stopMachine()
      const waiting = await createStart(h.a, h, 'mut_8161_waiting')
      expect(waiting.answer.status).toBe(200)
      expect(JSON.stringify(waiting.answer.body)).toContain('"applied"')
      // 4: the same mutation again is the receipt's replay: still one record.
      const again = await createStart(
        h.a,
        h,
        'mut_8161_waiting',
        waiting.effectId,
        waiting.sessionId,
      )
      expect(again.answer.status).toBe(200)
      // Two different creates at once: two records, no error.
      const [one, two] = await Promise.all([
        createStart(h.a, h, 'mut_8161_one'),
        createStart(h.a, h, 'mut_8161_two'),
      ])
      expect([one.answer.status, two.answer.status]).toEqual([200, 200])
      // POD-8365: the old route answers at once too, with its pending record; it never waits.
      const createdAt = Date.now()
      const created = await sendProcedure(h.a, 'sessions.create', 'mutation', {
        agentKind: 'shell',
        cwd: '/srv/repo',
        machineId: h.fixtures.machineId,
      })
      expect(created.status).toBe(200)
      expect(Date.now() - createdAt).toBeLessThan(10_000)
      const route = dataOf(created) as { sessionId: string; effectId: string }
      expect(route).toEqual({ sessionId: expect.any(String), effectId: expect.any(String) })
      const read = await sendProcedure(h.a, 'effects.wait', 'query', {
        id: route.effectId,
        waitMs: 0,
      })
      expect(read.status).toBe(200)
      expect(dataOf(read)).toMatchObject({
        record: {
          kind: SESSION_LAUNCH_KIND,
          target: { kind: 'session', id: route.sessionId },
          effect: { status: 'pending' },
        },
        machineName: expect.any(String),
      })
      // An issue's start answers at once the same way, and waits for the machine too.
      const issueStartAt = Date.now()
      const issueStarted = await sendProcedure(h.a, 'issues.start', 'mutation', {
        id: h.fixtures.issues.start,
      })
      expect(issueStarted.status).toBe(200)
      expect(Date.now() - issueStartAt).toBeLessThan(10_000)
      // Check the fields directly. Bun 1.4.4's toMatchObject replaces matching values with
      // expect.any(String) objects, which would turn these IDs into {} on the next request.
      const issueRoute = dataOf(issueStarted) as IssueStartAccepted
      expect(issueRoute.ok).toBe(true)
      expect(typeof issueRoute.sessionId).toBe('string')
      expect(typeof issueRoute.effectId).toBe('string')
      expect((await effectOn(h.a, issueRoute.effectId))?.input).toMatchObject({
        sessionId: issueRoute.sessionId,
      })
      const issueRead = await sendProcedure(h.a, 'effects.wait', 'query', {
        id: issueRoute.effectId,
        waitMs: 0,
      })
      expect(dataOf(issueRead)).toMatchObject({
        record: {
          kind: ISSUE_WORK_EFFECT_KIND.start,
          target: { kind: 'issue', id: h.fixtures.issues.start },
          effect: { status: 'pending' },
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      for (const id of [
        waiting.effectId,
        one.effectId,
        two.effectId,
        route.effectId,
        issueRoute.effectId,
      ]) {
        expect(await effectOn(h.a, id)).toMatchObject({ status: 'pending', attempts: 0 })
      }
      expect(h.liveProblems(await h.census())).toEqual([])

      // 5: a record M was running when it stopped (its claim, as the stopped run left it).
      const interrupted = await createStart(h.a, h, 'mut_8161_interrupted')
      expect(await h.a.op({ op: 'claimEffect', effectId: interrupted.effectId })).toMatchObject({
        status: 'running',
        attempts: 1,
      })

      // 3: the machine is back on M. Each waiting start runs once, there.
      await h.startMachine()
      for (const id of [waiting.effectId, one.effectId, two.effectId, route.effectId]) {
        const row = await until(async () => ended(await effectOn(machine, id)), `${id} to run`)
        expect(row).toMatchObject({ status: 'succeeded', attempts: 1 })
      }
      // The issue's start runs once there too, using the fake daemon's advertised terminal
      // runtime (POD-8376), after M came back. A never ran its executor.
      const issueRan = await until(
        async () => ended(await effectOn(machine, issueRoute.effectId)),
        'the issue start to run',
      )
      expect(issueRan).toMatchObject({
        status: 'succeeded',
        attempts: 1,
      })
      // 5: recovered once, by M: nothing had started under its id.
      const recovered = await until(
        async () => ended(await effectOn(machine, interrupted.effectId)),
        'the interrupted record to be recovered',
      )
      expect(recovered).toMatchObject({
        status: 'failed',
        attempts: 1,
        error: { code: 'interrupted' },
      })
      expect(h.liveProblems(await h.census())).toEqual([])

      // 5b: a `refreshAssistant` record created through A runs once, on M (POD-8364).
      const assistantId = mintDeviceId('eff_')
      const assistant = await sendProcedure(h.a, 'sync.submit', 'mutation', {
        mutationId: 'mut_8364_assistant',
        command: 'effects.create',
        version: 1,
        input: {
          id: assistantId,
          kind: ISSUE_WORK_EFFECT_KIND.refreshAssistant,
          target: { kind: 'issue', id: h.fixtures.issues.assistant },
          input: {},
        },
      })
      expect(JSON.stringify(assistant.body)).toContain('"applied"')
      expect(
        await until(async () => ended(await effectOn(machine, assistantId)), 'the assistant run'),
      ).toMatchObject({ status: 'succeeded', attempts: 1 })
      expect(h.liveProblems(await h.census())).toEqual([])

      // 2: A stops right after the commit of a create; M starts the session all the same.
      const orphan = await createStart(h.a, h, 'mut_8161_orphan')
      expect(orphan.answer.status).toBe(200)
      await h.stopApi()
      expect(
        await until(async () => ended(await effectOn(machine, orphan.effectId)), 'the start'),
      ).toMatchObject({ status: 'succeeded', attempts: 1 })
    } finally {
      await h.close()
    }
  }, 900_000)
}
