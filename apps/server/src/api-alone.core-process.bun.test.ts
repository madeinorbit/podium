/**
 * THE API-ALONE HARNESS (POD-8185, acceptance 1, 5, 5a and 6), on both engines: process A with
 * only the `api` role, process M with only the `machine` role and a daemon, and a combined
 * reference process C on a copy of the database (`test-support/api-alone.ts`).
 *
 * - A boots and serves, and holds nothing of the live part before and after every row; M
 *   shows what it runs.
 * - Every row of `API_SURFACE` in the driven set answers on A as on C (since POD-8186 a person's
 *   rename and the agent's title; each task that converts an entry point adds its rows).
 * - `perf.*` answers name the process that gave them, and a reset resets only it (POD-8164).
 * - A machine command record's wait through A ends when the record ends in M, at its time
 *   limit, or at once for an ended record, as C's (POD-8164).
 * - An agent's wait through A ends when the turn's end is written in M, or in a second api
 *   process B, with M up or down; at its time limit otherwise (POD-8164).
 * - The harness says no: a planted entry point that answers from a process-local session object
 *   differs on A and C and fails by name; the same answer read from the row passes.
 * - Every read of the served router and every `GET` route answers on A without a live part, and
 *   A still holds nothing live after them (POD-8190, acceptance 3; `sweepEveryRead`).
 */
import { expect, test } from 'bun:test'
import { type AgentState, asSessionId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  DAEMON_LOG_LEVEL_SETTING_KEY,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { autoContinueMessageId } from './message-ids'
import {
  type ApiAloneAnswer,
  type ApiAloneHarness,
  type DrivenRow,
  drivenRows,
  sendProcedure,
  startApiAlone,
  sweepEveryRead,
} from './test-support/api-alone'
import {
  type ApiAloneFixtures,
  AUTOMATION_FRESH_RUN,
  NO_TERMINAL_DRIVER,
  WAIT_RECORDS,
} from './test-support/api-alone-inputs'
import type { AgentCall } from './test-support/core-test-api-alone'

const ENGINES = ['sqlite', 'pg'] as const

/** When the errored fixtures' turns errored (`test-support/api-alone.ts`). */
const ERRORED_SINCE = '2026-12-01T00:00:00.000Z'

/** A planted entry point of the fixture process (`core-test-api-alone.ts`), driven as a row. */
const planted = (name: 'noop' | 'rowRead' | 'notRunning'): DrivenRow => ({
  entry: `planted:${name}`,
  cases: [{ name: 'the fixture session', input: (fixtures) => fixtures.sessionId }],
  send: async (to, input) => ({
    status: 200,
    body: await to.op({ op: 'planted', name, sessionId: String(input) }),
  }),
})

/**
 * THE AGENT OF THE FIXTURE SESSION (a running one) through each process's api services, as its
 * relay call reaches them (POD-8187 acceptance 0 and 2): its lock, a person's acquire of the lock
 * it holds (the holder's session is running by its row), its release; a workflow it creates, and
 * one in a task scope its session is not on (the caller's authorization reads the session).
 */
function agentRows(): DrivenRow[] {
  const agent = (
    entry: string,
    cases: readonly {
      name: string
      call: (fixtures: ApiAloneFixtures) => AgentCall
      /** Whose agent calls: the fixture session's unless named. */
      as?: (fixtures: ApiAloneFixtures) => string
    }[],
  ): DrivenRow => ({
    entry: `agent:${entry}`,
    cases: cases.map((which) => ({
      name: which.name,
      input: (fixtures) => ({
        sessionId: which.as?.(fixtures) ?? fixtures.sessionId,
        call: which.call(fixtures),
      }),
    })),
    send: async (to, input): Promise<ApiAloneAnswer> => {
      const { sessionId, call } = input as { sessionId: string; call: AgentCall }
      return { status: 200, body: await to.op({ op: 'agent', sessionId, call }) }
    },
  })
  const LOCK = { repoPath: '/srv/repo', name: 'api-alone-agent-lock' }
  return [
    agent('lock.acquire', [
      { name: 'a free lock', call: () => ({ kind: 'lock', proc: 'acquire', input: LOCK }) },
      {
        name: 'a lock another running session holds',
        call: () => ({ kind: 'lock', proc: 'acquire', input: LOCK }),
        as: (fixtures) => fixtures.otherSessionId,
      },
    ]),
    {
      entry: 'trpc:lock.acquire',
      cases: [{ name: 'a lock a running session holds', input: () => LOCK }],
      send: async (to, input) => await sendProcedure(to, 'lock.acquire', 'mutation', input),
    },
    agent('lock.release', [
      { name: 'the lock it holds', call: () => ({ kind: 'lock', proc: 'release', input: LOCK }) },
    ]),
    // The agent's own offer, by row (POD-8156); its set's seat check reads the calling session
    // from rows (POD-8162). The set: an offer, and one with no message (refused).
    agent('offer.set', [
      {
        name: 'an offer of the fixture session',
        call: () => ({
          kind: 'sync',
          command: 'offer.set',
          mutationId: 'mut_api_alone_agent_offer_set',
          input: { message: 'Ready to merge', actions: [{ label: 'Merge', prompt: 'merge it' }] },
        }),
      },
      {
        name: 'an offer with no message',
        call: () => ({
          kind: 'sync',
          command: 'offer.set',
          mutationId: 'mut_api_alone_agent_offer_empty',
          input: { message: '', actions: [] },
        }),
      },
    ]),
    agent('offer.clear', [
      {
        name: 'the offer standing',
        call: () => ({
          kind: 'sync',
          command: 'offer.clear',
          mutationId: 'mut_api_alone_agent_offer_clear',
          input: {},
        }),
        as: (fixtures) => fixtures.columnSessionId,
      },
    ]),
    // The claim an agent's await retires (POD-8164): the child's provenance is read from its row
    // in every process. Another session than its own child: the gate's target check decides.
    agent('mail.awaitObserved', [
      {
        name: 'a session it did not start',
        call: (fixtures) => ({
          kind: 'sync',
          command: 'mail.awaitObserved',
          mutationId: 'mut_api_alone_agent_await_observed',
          input: { sessionId: fixtures.otherSessionId },
        }),
      },
    ]),
    agent('workflows.create', [
      {
        name: 'a global workflow',
        call: () => ({
          kind: 'sync',
          command: 'workflows.create',
          mutationId: 'mut_api_alone_agent_workflow',
          input: { scope: 'global', name: 'agent flow' },
        }),
      },
      {
        name: 'a task its session is not on',
        call: () => ({
          kind: 'sync',
          command: 'workflows.create',
          mutationId: 'mut_api_alone_agent_task_workflow',
          input: { scope: 'task', scopeRef: 'iss_api_alone_absent', name: 'task flow' },
        }),
      },
    ]),
  ]
}

/**
 * The background worker fires a due occurrence through these same api services. The
 * session, queued first turn and machine command must agree in both processes.
 */
function automationRow(): DrivenRow {
  return {
    entry: 'job:automation-fires',
    cases: [AUTOMATION_FRESH_RUN],
    send: async (to, input) => ({
      status: 200,
      body: await to.op({ op: 'automationFire', automationId: String(input) }),
    }),
  }
}

/**
 * POD-8164: `effects.wait` on a record that ends while it waits, driven as a row. Each world's
 * request waits; a second later the record is ended in that world, in M for A (a process other
 * than the one waiting) and in C for C. The answers, the rows and the change log compare as for
 * every row; `endedAfterMs` collects how long after the end each wait answered.
 */
function effectEndsWhileWaiting(harness: ApiAloneHarness, endedAfterMs: number[]): DrivenRow {
  return {
    entry: 'trpc:effects.wait',
    cases: [
      {
        name: 'a record that ends while it waits',
        input: () => ({ id: WAIT_RECORDS.endsWhileWaiting, waitMs: 20_000 }),
      },
    ],
    send: async (to, input) => {
      const waiting = sendProcedure(to, 'effects.wait', 'query', input)
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      const effectId = WAIT_RECORDS.endsWhileWaiting
      const ended = performance.now()
      await (to.name === 'A' ? harness.machineOp : to.op)({ op: 'endEffect', effectId })
      const answer = await waiting
      endedAfterMs.push(performance.now() - ended)
      return answer
    },
  }
}

/** What A answers for an entry that meets an open port: 503, the port named, logged. */
async function openPortAnswer(
  harness: ApiAloneHarness,
  name: string,
  type: 'query' | 'mutation',
  input: unknown,
): Promise<ApiAloneAnswer> {
  return await sendProcedure(harness.a, name, type, input)
}

/** The fixture machine in a `machines.list` answer, or undefined. */
function listedMachine(
  answer: ApiAloneAnswer,
  machineId: string,
): Record<string, unknown> | undefined {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) for (const item of value) walk(item)
    else if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      if (record.id === machineId && 'online' in record) found.push(record)
      else for (const item of Object.values(record)) walk(item)
    }
  }
  walk(answer.body)
  return found[0]
}

/** Whether A lists the fixture machine as online. */
async function listedOnline(harness: ApiAloneHarness): Promise<boolean | undefined> {
  const answer = await sendProcedure(harness.a, 'machines.list', 'query', undefined)
  const machine = listedMachine(answer, harness.fixtures.machineId)
  return machine === undefined ? undefined : machine.online === true
}

/** Ms until A lists the machine as `online`, asked again until `withinMs` has passed; -1 if never. */
async function msUntilListed(
  harness: ApiAloneHarness,
  online: boolean,
  withinMs: number,
): Promise<number> {
  const started = performance.now()
  while (performance.now() - started < withinMs) {
    if ((await listedOnline(harness)) === online) return performance.now() - started
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return -1
}

/** A listing with its times and connection fields taken out: what a restart must not change. */
function apartFromConnection(machine: Record<string, unknown> | undefined): unknown {
  return JSON.parse(
    JSON.stringify(machine ?? null, (key, value) =>
      key === 'online' || key === 'availability' || /At$|lastSeen/.test(key) ? undefined : value,
    ),
  )
}

interface PerfAnswer {
  readonly process?: { readonly id: string; readonly roles: readonly string[] }
  readonly sinceAt?: number
  readonly clientSwitches?: readonly { readonly switchId: string }[]
}

const perfData = (answer: ApiAloneAnswer): PerfAnswer =>
  (answer.body as { result?: { data?: PerfAnswer } }).result?.data ?? {}

/** `perf.snapshot`, `perf.report` and `perf.reset` on A and C: each its own process (POD-8164). */
async function perfIsPerProcess(harness: ApiAloneHarness): Promise<void> {
  const snapshot = async (to: ApiAloneHarness['a']) =>
    perfData(await sendProcedure(to, 'perf.snapshot', 'query', undefined))
  const a0 = await snapshot(harness.a)
  const c0 = await snapshot(harness.c)
  expect(a0.process?.roles).toEqual(['api'])
  expect(c0.process?.roles).toContain('machine')
  expect(a0.process?.id).toBeString()
  expect(a0.process?.id).not.toBe(c0.process?.id)
  // A trace reported to A is in A's ring, named by A, and not in C's; one reported to C is C's.
  const trace = (switchId: string) => ({
    switchId,
    startedAt: Date.now(),
    sessionId: harness.fixtures.sessionId,
    mode: 'chat',
    cold: true,
    totalMs: 5,
    timedOut: false,
    marks: [{ name: 'painted', atMs: 5 }],
  })
  const reported = perfData(
    await sendProcedure(harness.a, 'perf.report', 'mutation', trace('api-alone-perf-h')),
  )
  expect(reported.process).toEqual(a0.process)
  const toC = perfData(
    await sendProcedure(harness.c, 'perf.report', 'mutation', trace('api-alone-perf-c')),
  )
  expect(toC.process).toEqual(c0.process)
  const ids = (answer: PerfAnswer) => (answer.clientSwitches ?? []).map((each) => each.switchId)
  expect(ids(await snapshot(harness.a))).toContain('api-alone-perf-h')
  expect(ids(await snapshot(harness.a))).not.toContain('api-alone-perf-c')
  expect(ids(await snapshot(harness.c))).not.toContain('api-alone-perf-h')
  // A reset of A empties A's ring (a hosted workspace's part of it) and leaves C's; the id is
  // A's for its whole life.
  // `{}`: the body of a mutation without input is `null`, which the reset's input refuses.
  const resetAnswer = await sendProcedure(harness.a, 'perf.reset', 'mutation', {})
  expect(resetAnswer.status, JSON.stringify(resetAnswer.body)).toBe(200)
  const reset = perfData(resetAnswer)
  expect(reset.process).toEqual(a0.process)
  const a1 = await snapshot(harness.a)
  const c1 = await snapshot(harness.c)
  expect(a1.process).toEqual(a0.process)
  expect(ids(a1)).not.toContain('api-alone-perf-h')
  expect(ids(c1)).toContain('api-alone-perf-c')
  expect(c1.sinceAt).toBe(c0.sinceAt)
}

type LevelSetting = Extract<ControlMessage, { type: 'machineSettingSet' }>

/** The daemon log level settings a daemon socket receives; resolves the first that matches. */
function daemonLevels(socket: WebSocket) {
  const frames: LevelSetting[] = []
  socket.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString()) as LevelSetting
      if (message.type === 'machineSettingSet' && message.key === DAEMON_LOG_LEVEL_SETTING_KEY)
        frames.push(message)
    } catch {
      // Binary terminal traffic is not a setting.
    }
  })
  return async (until: number): Promise<LevelSetting> => {
    const deadline = Date.now() + 15_000
    for (;;) {
      const frame = frames.find((each) => (each.value as { until?: number }).until === until)
      if (frame) return frame
      if (Date.now() >= deadline)
        throw new Error(`no daemon log level until ${until}: ${JSON.stringify(frames)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

const dataOf = <T>(answer: ApiAloneAnswer): T => {
  const data = (answer.body as { result?: { data?: T } }).result?.data
  if (data === undefined) throw new Error(`no answer data: ${JSON.stringify(answer)}`)
  return data
}

interface ClientLevelAnswer {
  readonly level: string | null
  readonly until: number
  readonly clients?: readonly { readonly clientId: string }[]
}

/**
 * POD-8164 acceptance 1 (A): a client app's level set through A reaches the client app whose
 * socket is on M, by its connection id and at its `hello`; a daemon level set through A reaches
 * the daemon linked to M (linked again with the settings capability; the harness closes it).
 */
async function levelsReachMachine(harness: ApiAloneHarness): Promise<void> {
  const setLevel = async (input: unknown) =>
    dataOf<ClientLevelAnswer>(await sendProcedure(harness.a, 'logs.setLevel', 'mutation', input))
  const first = await harness.openClient()
  const firstId = String((await first.frame('welcome')).clientId)
  // One connection, named by the id a previous reply listed (`podium logs level --client`).
  const one = await setLevel({ level: 'debug', ttlMs: 60_000, target: { clientId: firstId } })
  expect(one.clients?.map((client) => client.clientId)).toEqual([firstId])
  const pushed = await first.frame('setLogLevel')
  expect(pushed).toMatchObject({ level: 'debug' })
  expect(Number(pushed.ttlMs)).toBeLessThanOrEqual(60_000)
  // A raise of every client reaches one that connects after it, with the time left.
  const every = await setLevel({ level: 'info', ttlMs: 60_000 })
  expect(every.clients?.map((client) => client.clientId)).toContain(firstId)
  const later = await harness.openClient()
  const atHello = await later.frame('setLogLevel')
  expect(atHello).toMatchObject({ level: 'info' })
  expect(Number(atHello.ttlMs)).toBeLessThanOrEqual(60_000)
  const reset = await setLevel({ level: null })
  expect(reset.level).toBeNull()
  await first.close()
  await later.close()

  // The daemon: linked to M with the settings capability, its level set through A.
  const socket = await harness.linkDaemon([MACHINE_SETTINGS_CAPABILITY])
  const next = daemonLevels(socket)
  socket.send(JSON.stringify({ type: 'machineSettingsHeld', complete: true, settings: [] }))
  const { machineId } = harness.fixtures
  const raised = dataOf<{ until: number; daemons: { machineId: string }[] }>(
    await sendProcedure(harness.a, 'logs.setDaemonLevel', 'mutation', {
      level: 'debug',
      ttlMs: 60_000,
      target: { machineId },
    }),
  )
  expect(raised.daemons.map((daemon) => daemon.machineId)).toEqual([machineId])
  expect((await next(raised.until)).value).toEqual({ level: 'debug', until: raised.until })
}

/**
 * POD-8164 acceptance 3 (A): a daemon level set through A while M is down reaches the daemon
 * once it is linked to M again.
 */
async function levelWhileMachineDown(harness: ApiAloneHarness): Promise<void> {
  const { machineId } = harness.fixtures
  const saved = dataOf<{ until: number }>(
    await sendProcedure(harness.a, 'logs.setDaemonLevel', 'mutation', {
      level: 'trace',
      ttlMs: 120_000,
      target: { machineId },
    }),
  )
  await harness.startMachine()
  const socket = await harness.linkDaemon([MACHINE_SETTINGS_CAPABILITY])
  const next = daemonLevels(socket)
  socket.send(JSON.stringify({ type: 'machineSettingsHeld', complete: true, settings: [] }))
  expect((await next(saved.until)).value).toEqual({ level: 'trace', until: saved.until })
}

/** A turn of an agent, and its end, as the session row holds them. */
const WORKING: AgentState = { state: 'working', since: '2026-12-11T09:00:00.000Z' }
const NOTHING_LEFT: AgentState = {
  state: 'idle',
  since: '2026-12-11T09:01:00.000Z',
  outcome: 'done',
  turnFinishedAt: '2026-12-11T09:01:00.000Z',
}
/** The turn ended; a command it started still runs. */
const COMMAND_LEFT: AgentState = {
  ...NOTHING_LEFT,
  waitingOn: { agents: 0, commands: 1, timers: 0 },
}

interface AwaitAnswer {
  readonly done: boolean
  readonly result: string
  readonly snapshot: { readonly sessionId?: string; readonly state?: string } | null
}

let awaitedChildren = 0

/** A running agent session of the fixture machine, its rows written inside `on`. */
async function runningChild(
  harness: ApiAloneHarness,
  on: 'M' | 'B',
  state: AgentState,
): Promise<string> {
  awaitedChildren += 1
  const sessionId = `sess-api-alone-await-${awaitedChildren}`
  await harness.sessionRow(on, {
    op: 'seed',
    row: {
      sessionId,
      machineId: harness.fixtures.machineId,
      status: 'live',
    },
  })
  await harness.sessionRow(on, { op: 'agentState', sessionId, state })
  return sessionId
}

/**
 * POD-9454 (POD-8164 item C): `messages.awaitAgent` through A, which holds no session objects,
 * begun while the agent waits for its own command. The command's end is saved inside `on` (M, the
 * machine process; B, a second api process) as a saved reading: no turn, and no entry in the change
 * log. The wait hears the reading's signal and answers `done`. Answers the ms from the save.
 */
async function waitEndsWhenNothingRuns(harness: ApiAloneHarness, on: 'M' | 'B'): Promise<number> {
  const sessionId = await runningChild(harness, on, COMMAND_LEFT)
  let answered = false
  const waiting = sendProcedure(harness.a, 'messages.awaitAgent', 'mutation', {
    sessionId,
    timeoutSeconds: 30,
  }).finally(() => {
    answered = true
  })
  // The wait has read the waiting child and subscribed.
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  expect(answered).toBe(false)
  const endedAt = performance.now()
  expect(await harness.sessionRow(on, { op: 'agentState', sessionId, state: NOTHING_LEFT })).toBe(0)
  const answer = await waiting
  const ms = performance.now() - endedAt
  expect(answer.status, JSON.stringify(answer.body)).toBe(200)
  expect(dataOf<AwaitAnswer>(answer)).toMatchObject({
    done: true,
    result: 'done',
    snapshot: { sessionId, state: 'idle' },
  })
  expect(
    ms,
    `the wait on A answered ${Math.round(ms)} ms after the command ended in ${on}`,
  ).toBeLessThan(1_000)
  return ms
}

/** POD-8164 item C: a wait through A whose agent keeps working answers `working` at its limit. */
async function waitEndsAtItsLimit(harness: ApiAloneHarness): Promise<void> {
  const sessionId = await runningChild(harness, 'M', WORKING)
  const started = performance.now()
  const answer = await sendProcedure(harness.a, 'messages.awaitAgent', 'mutation', {
    sessionId,
    timeoutSeconds: 1,
  })
  expect(dataOf<AwaitAnswer>(answer)).toMatchObject({
    done: false,
    result: 'working',
    snapshot: { sessionId, state: 'working' },
  })
  expect(performance.now() - started).toBeGreaterThanOrEqual(900)
}

async function machineRuns(harness: ApiAloneHarness): Promise<void> {
  const census = await harness.machineCensus()
  // What a machine process holding the workspace, with a daemon linked, has built.
  for (const name of [
    'composeLive',
    'SessionRegistry',
    'Session',
    'EffectsRunner',
    'SessionLifecycleController',
    'MachineNudges',
    'MemberAccessFollower',
    'DaemonMux',
    'ClientMux',
    'SessionFollower',
  ] as const) {
    expect(census.constructed[name], name).toBeGreaterThan(0)
  }
}

/** A racing create and a later submit refuse the taken name, on both process compositions. */
async function duplicateWorkflowAnswers(harness: ApiAloneHarness): Promise<void> {
  const input = { scope: 'global', name: 'duplicate workflow name' }
  const message = `an active workflow named '${input.name}' already exists in this scope`
  for (const process of [harness.a, harness.c]) {
    const racing = await Promise.all([
      sendProcedure(process, 'workflows.create', 'mutation', input),
      sendProcedure(process, 'workflows.create', 'mutation', input),
    ])
    expect(racing.map((answer) => answer.status).sort()).toEqual([200, 409])
    expect(racing.find((answer) => answer.status === 409)).toMatchObject({
      body: { error: { message, data: { code: 'CONFLICT' } } },
    })
    const duplicate = await sendProcedure(process, 'sync.submit', 'mutation', {
      command: 'workflows.create',
      mutationId: 'mut_api_alone_duplicate_workflow',
      version: 1,
      input,
    })
    expect(duplicate).toMatchObject({
      status: 200,
      body: {
        result: {
          data: { outcome: 'rejected', refusal: { kind: 'conflict', message } },
        },
      },
    })
  }
  expect(harness.liveProblems(await harness.census())).toEqual([])
}

for (const engine of ENGINES) {
  test(`${engine}: a parked wake reports a queued replacement, never held`, async () => {
    const row = drivenRows().find((row) => row.entry === 'trpc:messages.send')
    const wake = row?.cases.find(
      (which) =>
        which.name === 'to a parked agent with no conversation, which spawns one in its place',
    )
    if (!row || !wake) throw new Error('the unresumable parked wake is not driven')
    const harness = await startApiAlone(engine)
    try {
      const messageIds = new Map<string, string>()
      expect(
        await harness.drive([
          {
            ...row,
            cases: [wake],
            send: async (to, input, which) => {
              const answer = await row.send(to, input, which)
              messageIds.set(to.name, dataOf<{ id: string }>(answer).id)
              return answer
            },
          },
        ]),
      ).toEqual([])
      // The launch and first turn are now durable. Replaying the same send through
      // either API process reads spawning, with no second launch or turn.
      for (const to of [harness.a, harness.c]) {
        const messageId = messageIds.get(to.name)
        expect(messageId).toBeString()
        const replay = await sendProcedure(to, 'messages.send', 'mutation', {
          ...(wake.input(harness.fixtures) as Record<string, unknown>),
          messageId,
        })
        expect(dataOf(replay)).toMatchObject({
          id: messageId,
          ok: true,
          queued: true,
          disposition: 'spawning',
        })
      }
      expect(harness.liveProblems(await harness.census())).toEqual([])
    } finally {
      await harness.close()
    }
  }, 180_000)

  test(`${engine}: an api-only process orders an errored continue for its machine, shell and agent`, async () => {
    const harness = await startApiAlone(engine, { machineCommandMark: false })
    try {
      const row = drivenRows().find((row) => row.entry === 'trpc:sessions.continue')
      if (!row) throw new Error('sessions.continue is not driven')
      // Every case answers on A as on C, the errored agent's included (POD-8372).
      expect(await harness.drive([row])).toEqual([])
      const { erroredShellId, erroredAgentId, parkedShellId } = harness.fixtures
      for (const sessionId of [erroredShellId, erroredAgentId]) {
        expect(
          dataOf<{ ok: boolean }>(
            await sendProcedure(harness.a, 'sessions.continue', 'mutation', { sessionId }),
          ),
        ).toEqual({ ok: true })
      }
      expect(
        dataOf<{ ok: boolean }>(
          await sendProcedure(harness.a, 'sessions.continue', 'mutation', {
            sessionId: parkedShellId,
          }),
        ),
      ).toEqual({ ok: false })
      expect(harness.liveProblems(await harness.census())).toEqual([])
      // Only M holds the socket. A committed the rows without reaching any live port; M hands
      // each session its command once the daemon says which commands it holds.
      const socket = await harness.linkDaemon([CAP_MACHINE_COMMANDS_V1])
      const waiting = new Set<string>([erroredShellId, erroredAgentId])
      const frames = new Map<string, ControlMessage>()
      const received = new Promise<void>((resolve) => {
        const onMessage = (raw: WebSocket.RawData) => {
          const frame = JSON.parse(raw.toString()) as ControlMessage
          if (frame.type !== 'machineCommand' || frame.kind !== 'session.deliver') return
          const sessionId = (frame.body as { sessionId?: string }).sessionId
          if (sessionId === undefined || !waiting.delete(sessionId)) return
          frames.set(sessionId, frame)
          if (waiting.size > 0) return
          socket.off('message', onMessage)
          resolve()
        }
        socket.on('message', onMessage)
      })
      socket.send(
        JSON.stringify({
          type: 'machineCommandsReceived',
          databaseId: 'continue-test',
          epoch: 0,
          mark: 0,
        }),
      )
      await received
      for (const sessionId of [erroredShellId, erroredAgentId]) {
        expect(frames.get(sessionId)).toMatchObject({
          type: 'machineCommand',
          kind: 'session.deliver',
          // The row is the continue's message, by its id: one per errored turn.
          body: {
            sessionId,
            rowId: autoContinueMessageId(asSessionId(sessionId), `since:${ERRORED_SINCE}`),
            origin: 'auto_continue',
          },
        })
      }
    } finally {
      await harness.close()
    }
  }, 180_000)

  test(`${engine}: a fresh automation starts without building a live session in the api process`, async () => {
    const harness = await startApiAlone(engine)
    try {
      expect(await harness.drive([automationRow()])).toEqual([])
    } finally {
      await harness.close()
    }
  }, 180_000)

  test(`${engine}: an api process alone holds nothing live, and the harness catches a planted difference`, async () => {
    const started = performance.now()
    const harness = await startApiAlone(engine)
    try {
      // Acceptance 1: A boots and serves; nothing live; M shows what it runs.
      expect(harness.liveProblems(await harness.census())).toEqual([])
      const health = await fetch(`${harness.a.route.httpUrl}/health`)
      expect(health.status).toBe(200)
      // A route of the data composition answers its member.
      const status = await fetch(`${harness.a.route.httpUrl}/auth/status`, {
        headers: harness.a.route.clientHeaders,
      })
      expect(status.status).toBe(200)
      await machineRuns(harness)

      // The former shared refusal remains one explicit row; every successful start below must
      // instead reach a live session and first terminal output on M, as on C (POD-8376).
      await harness.terminalDriver(false)
      expect(
        await harness.drive([
          {
            entry: 'trpc:messages.spawnAgent',
            cases: [NO_TERMINAL_DRIVER],
            send: async (to, input) =>
              await sendProcedure(to, 'messages.spawnAgent', 'mutation', input),
          },
        ]),
      ).toEqual([])
      await harness.terminalDriver(true)

      // The driven set: every row answers on A as on C.
      const rows = drivenRows()
      const drivenFailures = await harness.drive(rows)
      for (const failure of drivenFailures) console.info(JSON.stringify(failure))
      // POD-8187: an agent of a running session, through A as through C.
      const agentFailures = await harness.drive(agentRows())
      for (const failure of agentFailures) console.info(JSON.stringify(failure))
      // POD-8164: a record's wait through A ends when the record ends in M, as C's in C.
      const waitAnsweredMs: number[] = []
      const waitFailures = await harness.drive([effectEndsWhileWaiting(harness, waitAnsweredMs)])
      for (const failure of waitFailures) console.info(JSON.stringify(failure))
      expect(drivenFailures).toEqual([])
      expect(agentFailures).toEqual([])
      expect(waitFailures).toEqual([])
      // Each answer came from the change notice, well inside the wake-up's 5 s heal poll.
      expect(waitAnsweredMs).toHaveLength(2)
      for (const ms of waitAnsweredMs) expect(ms).toBeLessThan(4_000)
      console.info(
        `effects.wait (${engine}): answered ${waitAnsweredMs.map((ms) => Math.round(ms)).join(' ms (A), ')} ms (C) after the record ended`,
      )
      await duplicateWorkflowAnswers(harness)
      const drivenSetMs = performance.now() - started

      // POD-8164 acceptance 1 (H): `perf.*` names the process that answers, and a reset resets
      // only it.
      await perfIsPerProcess(harness)
      // POD-8164 acceptance 1 (A): log levels set through A reach M's clients and daemon.
      await levelsReachMachine(harness)
      // POD-8164 acceptance 1 and 2 (C): a wait through A ends when the agent's own command ends
      // on M, and when that is written through a second api process B; at its limit otherwise.
      const awaitOnM = await waitEndsWhenNothingRuns(harness, 'M')
      const awaitOnB = await waitEndsWhenNothingRuns(harness, 'B')
      await waitEndsAtItsLimit(harness)
      expect(harness.liveProblems(await harness.census())).toEqual([])

      // POD-8162: the readiness a client app reads answers on A as on C.
      for (const path of ['/readiness', '/setup/config']) {
        const [onA, onC] = await Promise.all(
          [harness.a, harness.c].map(async (to) => {
            const response = await fetch(`${to.route.httpUrl}${path}`)
            return { path, status: response.status, body: await response.text() }
          }),
        )
        expect(onA).toEqual(onC)
      }

      // POD-8187 acceptance 6: M restarts while A serves. A answers its rows with M down, and
      // again once M is back with the daemon linked to it.
      // The agent takes the lock in A alone; the other agent's ask is answered from the holder's
      // session row; the lock shows its holder, before and after M is back.
      await harness.stopMachine()
      const lock = { repoPath: '/srv/repo', name: 'api-alone-restart-lock' }
      const asAgent = async (sessionId: string, proc: string) =>
        (await harness.a.op({
          op: 'agent',
          sessionId,
          call: { kind: 'lock', proc, input: lock },
        })) as { ok?: unknown; error?: unknown }
      const { sessionId, otherSessionId } = harness.fixtures
      expect(await asAgent(sessionId, 'acquire')).toMatchObject({ ok: { granted: true } })
      // Its sibling in the same worktree is refused by the holder's running row.
      const asked = await asAgent(otherSessionId, 'acquire')
      expect(String(asked.error)).toContain(`sibling ${sessionId}`)
      expect(String(asked.error)).toContain("already holds lock 'api-alone-restart-lock'")
      const whileDown = await openPortAnswer(harness, 'lock.status', 'query', lock)
      expect(whileDown).toMatchObject({ status: 200 })
      expect(JSON.stringify(whileDown.body)).toContain(sessionId)
      // POD-8164 acceptance 3 (C): with M down, a wait on A still ends when the command's end is
      // written through B.
      const awaitWhileDown = await waitEndsWhenNothingRuns(harness, 'B')
      console.info(
        `awaitAgent (${engine}): answered ${Math.round(awaitOnM)} ms after a command ended on M, ${Math.round(awaitOnB)} ms through B, ${Math.round(awaitWhileDown)} ms through B with M down`,
      )
      // POD-8164 acceptance 3 (A): a level saved while M is down reaches the daemon once it is
      // linked to M again (this starts M).
      await levelWhileMachineDown(harness)
      const afterRestart = await openPortAnswer(harness, 'lock.status', 'query', lock)
      // The same lock and holder (its lease's seconds left have run on).
      expect(afterRestart.status).toBe(200)
      expect(JSON.stringify(afterRestart.body)).toContain(sessionId)
      expect((await asAgent(sessionId, 'release')).error).toBeUndefined()
      expect(harness.liveProblems(await harness.census())).toEqual([])

      // Acceptance 5 and 5a: the planted rows. The noop and the row read pass.
      const failures = await harness.drive([
        planted('noop'),
        planted('rowRead'),
        planted('notRunning'),
      ])
      // A control row that fails says why, as a driven row does.
      for (const failure of failures) {
        if (failure.entry === 'planted:noop' || failure.entry === 'planted:rowRead')
          console.error(JSON.stringify(failure))
      }
      expect(failures.map((failure) => failure.entry)).toEqual(['planted:notRunning'])
      const [differs] = failures
      expect(differs?.problems.join('\n')).toContain(
        'the answers differ: A {"body":"not running","status":200} | C {"body":"running","status":200}',
      )
      // And still nothing live in A.
      expect(harness.liveProblems(await harness.census())).toEqual([])

      // POD-8162 acceptance 4 and 5, after the planted rows (a relink makes M push its settings,
      // which a planted row's window must not see): who is connected is `machine_links`. A daemon that drops
      // its link shows offline on A within 3 s, and online again once linked; M killed (its rows
      // left behind) shows offline at A's next list, which asks M and finds it gone; M started
      // again changes nothing in the listing but the connection.
      const before = listedMachine(
        await sendProcedure(harness.a, 'machines.list', 'query', undefined),
        harness.fixtures.machineId,
      )
      expect(before?.online).toBe(true)
      await harness.dropDaemon()
      const offlineMs = await msUntilListed(harness, false, 3_000)
      expect(offlineMs, 'offline after a dropped link').toBeGreaterThanOrEqual(0)
      await harness.relinkDaemon()
      expect(
        await msUntilListed(harness, true, 3_000),
        'online once linked',
      ).toBeGreaterThanOrEqual(0)
      await harness.killMachine()
      const killedMs = await msUntilListed(harness, false, 3_000)
      expect(killedMs, 'offline after M is killed').toBeGreaterThanOrEqual(0)
      await harness.startMachine()
      expect(
        await msUntilListed(harness, true, 3_000),
        'online once M is back',
      ).toBeGreaterThanOrEqual(0)
      const after = listedMachine(
        await sendProcedure(harness.a, 'machines.list', 'query', undefined),
        harness.fixtures.machineId,
      )
      expect(apartFromConnection(after)).toEqual(apartFromConnection(before))
      console.info(
        `machine presence (${engine}): offline ${Math.round(offlineMs)} ms after a dropped link, ${Math.round(killedMs)} ms after M was killed`,
      )
      // POD-8190 acceptance 3: every read and every GET route answers on A without a live part.
      // Last: a read that waits, or a route a person opens, changes nothing a later step reads.
      const swept = await sweepEveryRead(harness)
      expect(swept.problems).toEqual([])
      expect(harness.liveProblems(await harness.census())).toEqual([])
      console.info(
        `api-alone harness (${engine}): ${rows.length} driven rows; boot, copy and the driven set ${Math.round(drivenSetMs)} ms; with the planted rows ${Math.round(performance.now() - started)} ms; ${swept.sent} reads and routes swept`,
      )
    } finally {
      await harness.close()
    }
    // Postgres took 226 s for 132 rows on an agent VM (POD-8161 added nine, POD-8364 eleven).
  }, 600_000)
}
