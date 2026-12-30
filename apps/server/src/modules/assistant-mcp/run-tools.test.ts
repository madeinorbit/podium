/**
 * STEERING THE AGENT OF A TASK, AND WAITING FOR ONE (POD-9317), over the composed server: the real
 * connection, guard, dispatcher, records and rows. The machine is the oracle's recorded daemon: it
 * runs every start it is handed, and the test answers the other commands as a daemon does.
 */

import { randomUUID } from 'node:crypto'
import {
  type AgentState,
  asSessionId,
  firstAdminMemberId,
  type IssueId,
  type SessionId,
} from '@podium/model'
import type { MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MODEL_CATALOG_VERSION } from '../../model-catalog'
import { savedReadingName } from '../../saved-reading-name'
import type { EffectRow } from '../../store/effects'
import { saveAgentState } from '../../test-support/agent-state-body'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import { reportToServer } from '../../test-support/machine-reports'
import { runDeliveryJobs } from '../../test-support/message-delivery-jobs'
import { seedRows } from '../../test-support/seed-rows'
import { sessionColumns } from '../../test-support/session-columns'
import {
  deliverCommandsSent,
  deliveredTurn,
  nextDeliverCommand,
} from '../../test-support/session-deliver'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { nextRunCommand, runCommandsSent } from '../../test-support/session-run'
import { storeSql } from '../../test-support/store-sql'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import { assistantReads } from './reads'
import { REPLY_TOOL } from './reply-tool'
import { assistantRunReads } from './run-control'
import { RUN_TOOLS } from './run-tools'
import { assistantHarness, TEST_RESOURCE } from './test-support'
import type { AssistantToolContext } from './tools'
import { WAIT_FOR_TASKS_TOOL, WAITS_AT_ONCE } from './wait-tool'

afterEach(async () => await disposeOracles())

const TOOLS = [...RUN_TOOLS, WAIT_FOR_TASKS_TOOL, REPLY_TOOL]
const OPUS = 'claude-opus-5-6'
const T1 = '2026-12-28T10:00:00.000Z'
const WORKING: AgentState = { state: 'working', since: T1, turnStartedAt: T1 }
const FAILED: AgentState = { ...WORKING, state: 'error', turnFinishedAt: T1 }
const IDLE: AgentState = { ...WORKING, state: 'idle', outcome: 'done', turnFinishedAt: T1 }

// biome-ignore lint/suspicious/noExplicitAny: each tool answers its own shape, checked by the test
type Structured = any

async function setup() {
  const o = await makeOracle()
  const { store } = o
  const { services } = o.reg
  const admin = firstAdminMemberId()
  await store.repos.addRepo('/r', o.machineId)
  await store.machines.setMachineInventory(
    o.machineId,
    JSON.stringify(
      fixtureInventory({
        runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
      }),
    ),
  )
  await seedRows(store, async () => {
    await store.settings.setModelCatalog({
      machineId: o.machineId,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1,
      byAgent: {
        'claude-code': [
          { value: OPUS, label: 'Claude Opus 5.6', efforts: ['low', 'high'] },
          { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', efforts: [] },
        ],
      },
    })
  })
  const connected = await services.assistantConnections.connect(admin, {
    clientId: 'https://grok.example/client.json',
    clientName: 'Grok',
    allTasks: true,
  })
  if (!connected.ok) throw new Error(connected.reason)
  const { connection } = connected

  const context = async (
    over: Partial<AssistantToolContext> = {},
  ): Promise<AssistantToolContext> => {
    const resolved = await services.assistantConnections.resolvePrincipal(connection.id)
    if (!resolved.ok) throw new Error(resolved.message)
    const { principal } = resolved
    return {
      principal,
      connection: resolved.connection,
      issueCommand: async (proc, input) =>
        await services.issueCommands.dispatch(
          { capability: principal.capability, principal },
          'issues',
          proc,
          input,
          'mcp',
        ),
      noteTask: () => undefined,
      noteSteering: () => undefined,
      origin: 'https://app.podium.test/w/acme',
      reads: assistantReads({ store, services }, principal),
      runs: assistantRunReads(store),
      signal: new AbortController().signal,
      patienceMs: 1_000,
      services,
      now: Date.now,
      ...over,
    }
  }
  const call = async (
    name: string,
    args: Record<string, unknown>,
    over: Partial<AssistantToolContext> = {},
  ): Promise<Structured> => {
    const tool = TOOLS.find((each) => each.name === name)
    if (!tool) throw new Error(`no tool ${name}`)
    return (await tool.run(args, await context(over))).structuredContent
  }
  const refused = async (name: string, args: Record<string, unknown>): Promise<string> =>
    await call(name, args).then(
      (answer) => {
        throw new Error(`not refused: ${JSON.stringify(answer)}`)
      },
      (error: Error) => error.message,
    )
  const task = async (title = 'Add a dark mode', over: object = {}) => {
    const row = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title,
      startNow: false,
      ownerUserId: admin,
    })
    if (Object.keys(over).length > 0) {
      const stored = await store.issues.getIssue(row.id)
      if (!stored) throw new Error('no task')
      await o.reg.issues.reports.store.serverWriter.commit({
        write: async (scope) =>
          await store.issues.upsertIssue(scope, { ...stored, ...over } as never),
      })
    }
    const report = await services.issues.reports.get(row.id)
    if (!report) throw new Error('no task')
    return { id: row.id as IssueId, ref: report.displayRef }
  }
  /** What a session's row holds from now on, as the machine's reports would write it. */
  const patch = async (
    id: SessionId,
    { agentState, ...over }: { agentState?: AgentState; [column: string]: unknown },
  ) => {
    const row = await store.sessions.getSession(id)
    if (!row) throw new Error('no session')
    if (agentState) {
      await saveAgentState(store, id, agentState)
      store.database.wakeUps.publishSavedReadings(store.workspaceId, [
        savedReadingName('session.agentState', id),
      ])
    }
    await o.reg.live.sessions.serverWriter.commit({
      write: async (scope) => await seedSessionRow(store, scope, { ...row, ...over } as never),
    })
    await o.reg.sessionFollower.catchUp(id)
  }
  /** An agent of the person's on the task, with a conversation to go back to. */
  const agent = async (issueId: IssueId, over: object = {}): Promise<SessionId> => {
    const { sessionId } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
      issueId,
    })
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/r',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: randomUUID() },
      confidence: 'exact',
    } as never)
    // Its first start is over: a wake is refused while one is open.
    await vi.waitFor(
      async () =>
        expect(
          await store.machineCommands.openOfKindInPartition(`session:${sessionId}`, 'session.run'),
        ).toBeUndefined(),
      { timeout: 10_000 },
    )
    await patch(sessionId, {
      agentState: IDLE,
      ...over,
    })
    return sessionId
  }
  /** Answer the next command of `kind` for the session as its machine does. */
  const machineAnswers = async (kind: string, sessionId: SessionId, result: object) => {
    const command = await vi.waitFor(() => {
      const sent = o.daemon.find(
        (frame): frame is MachineCommandMessage =>
          frame.type === 'machineCommand' &&
          frame.kind === kind &&
          (frame.body as { sessionId?: string }).sessionId === sessionId,
      )
      if (!sent) throw new Error(`no ${kind} was handed over`)
      return sent
    })
    await reportToServer(o.reg, o.machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      ...result,
    } as never)
    return command
  }
  /** The agent's answer, as its machine sent it to the stored conversation. */
  const says = async (sessionId: SessionId, text: string) => {
    await storeSql(store).transaction(
      async () =>
        await store.chatItems.append(
          sessionId,
          [{ id: 'answer', cursor: 'native-answer', role: 'assistant', text, ts: T1 }],
          { now: Date.parse(T1) },
        ),
    )
  }
  const textOf = async (sessionId: SessionId) =>
    (await deliveredTurn(o.reg, o.machineId, await nextDeliverCommand(o.daemon, sessionId))).text
  /** The starts asked for, whatever became of them. */
  const launches = async (): Promise<EffectRow[]> => {
    const found: EffectRow[] = []
    for await (const page of store.effects.livePages()) {
      found.push(...page.filter((row) => row.kind === 'session.launch'))
    }
    return found
  }
  return {
    o,
    launches,
    store,
    services,
    admin,
    connection,
    call,
    refused,
    task,
    patch,
    agent,
    machineAnswers,
    textOf,
    says,
  }
}

const HOURS = 60_000

describe('interrupt_task', () => {
  it('stops the turn it read and keeps the session and the task', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { agentState: WORKING })
    const answer = h.call('interrupt_task', { task: task.ref })
    const command = await h.machineAnswers('session.interrupt', sid, {
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
    expect(command.body).toMatchObject({ sessionId: sid, turn: T1 })
    await h.patch(sid, { agentState: IDLE })
    expect(await answer).toMatchObject({
      task: task.ref,
      outcome: 'stopped',
      agent: { sessionId: sid, agent: 'claude-code', state: 'live' },
      otherAgents: [],
    })
    const row = await h.store.issues.getIssue(task.id)
    expect(row?.closedReason ?? null).toBeNull()
    expect((await h.store.sessions.getSession(sid))?.status).toBe('live')
  })

  it('stops nothing when the agent rests, or is on a newer turn than the one named', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id)
    expect((await h.call('interrupt_task', { task: task.ref })).outcome).toBe('not-working')
    await h.patch(sid, { agentState: WORKING })
    const older = { task: task.ref, turn: '2026-12-28T09:00:00.000Z' }
    expect((await h.call('interrupt_task', older)).outcome).toBe('newer-turn')
    expect(
      h.o.daemon.filter(
        (frame) => frame.type === 'machineCommand' && frame.kind === 'session.interrupt',
      ),
    ).toEqual([])
  })

  it('acts on the agent that is named, and refuses one of another task', async () => {
    const h = await setup()
    const task = await h.task()
    const first = await h.agent(task.id, { agentState: WORKING })
    const second = await h.agent(task.id)
    const elsewhere = await h.agent((await h.task('Another')).id, { agentState: WORKING })
    // The newest that runs is taken without a name.
    const resting = await h.call('interrupt_task', { task: task.ref })
    expect(resting).toMatchObject({ outcome: 'not-working', agent: { sessionId: second } })
    const name = resting.otherAgents[0]
    const answer = h.call('interrupt_task', { task: task.ref, session: name })
    await h.machineAnswers('session.interrupt', first, {
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
    expect((await answer).agent.sessionId).toBe(first)
    expect(await h.refused('interrupt_task', { task: task.ref, session: elsewhere })).toMatch(
      /is not an agent on/,
    )
  })
})

describe('continue_task', () => {
  it("sends a resting or failed agent the person's words, naming the connection", async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { agentState: FAILED })
    const answer = await h.call('continue_task', { task: task.ref, text: 'Try the other API.' })
    expect(answer).toMatchObject({ outcome: 'continued', agent: { sessionId: sid } })
    expect(await h.textOf(sid)).toBe('Try the other API.\n\n(via Grok)')
    const sent = await h.store.messages.latestPendingOperatorForSession(sid)
    expect(sent?.delegationRef).toBe(`connection:${h.connection.id}`)
  })

  it('wakes a sleeping agent with its conversation', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { status: 'hibernated' })
    const before = runCommandsSent(h.o.daemon, sid).length
    expect((await h.call('continue_task', { task: task.ref })).outcome).toBe('woken')
    const run = await nextRunCommand(h.o.daemon, sid, { after: before })
    expect(run.body).toMatchObject({ sessionId: sid })
    expect(await h.textOf(sid)).toBe('Continue where you left off.\n\n(via Grok)')
  })

  it(
    'puts one new agent on the branch when the old one left no conversation',
    async () => {
      const h = await setup()
      const task = await h.task('Old work', { branch: 'issue/1-old-work', worktreePath: null })
      const sid = await h.agent(task.id, {
        status: 'exited',
        resumeKind: null,
        resumeValue: null,
      })
      const [one, two] = await Promise.all([
        h.call('continue_task', { task: task.ref, text: 'Finish the tests.' }),
        h.call('continue_task', { task: task.ref, text: 'Finish the tests.' }),
      ])
      expect([one.outcome, two.outcome]).toEqual(['new-agent', 'new-agent'])
      const launches = (await h.launches()).filter((row) => row.target.id !== sid)
      expect(launches).toHaveLength(1)
      expect(launches[0]).toMatchObject({ actor: `connection:${h.connection.id}` })
      const input = launches[0]?.input as { initialPrompt: string; issueId: string }
      expect(input.issueId).toBe(task.id)
      expect(input.initialPrompt).toMatch(
        /take over this task[\s\S]*Finish the tests\.\n\n\(via Grok\)$/,
      )
    },
    HOURS,
  )

  it('leaves a working agent alone, and a question to reply', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { agentState: WORKING })
    expect((await h.call('continue_task', { task: task.ref })).outcome).toBe('already-working')
    await h.store.interactions.insert({
      id: 'ixn-1',
      sessionId: sid,
      kind: 'question',
      payload: { v: 1, questions: [] },
      source: 'protocol',
      answerable: 'structured',
      fingerprint: 'runtime:ixn-1',
      askedAt: T1,
    } as never)
    expect(await h.refused('continue_task', { task: task.ref, text: 'Go on' })).toMatch(
      /waits for the person's answer.*Nothing was sent/,
    )
    expect(deliverCommandsSent(h.o.daemon, sid)).toEqual([])
  })
})

describe('change_model', () => {
  it('changes a running agent for its next message, by the name a person says', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, {
      boundDriverCapabilities: { configureFields: ['model', 'effort'] },
    })
    const answer = h.call('change_model', { task: task.ref, model: 'Opus', effort: 'high' })
    const command = await h.machineAnswers('session.configure', sid, {
      state: 'succeeded',
      result: { ok: true, effective: 'next-turn', granted: { model: OPUS, effort: 'high' } },
    })
    expect(command.body).toMatchObject({ sessionId: sid, model: OPUS, effort: 'high' })
    expect((await answer).outcome).toBe('from-next-message')
    expect(await h.store.sessions.getSession(sid)).toMatchObject({ requestedModel: OPUS })
  })

  it('says how when the model is fixed, and changes nothing unasked', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { boundDriverCapabilities: { configureFields: [] } })
    const words = await h.refused('change_model', { task: task.ref, model: 'opus' })
    expect(words).toMatch(/only when it starts.*same-agent.*new-agent.*Nothing was changed/)
    expect(await h.refused('change_model', { task: task.ref, model: 'Gemini' })).toMatch(
      /no model "Gemini"/,
    )
    expect((await h.store.sessions.getSession(sid))?.status).toBe('live')
  })

  it('same-agent wakes it on the new model with its conversation, as the connection', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { status: 'hibernated' })
    const before = runCommandsSent(h.o.daemon, sid).length
    const answer = await h.call('change_model', {
      task: task.ref,
      model: 'Opus',
      restart: 'same-agent',
      text: 'Think again.',
    })
    expect(answer).toMatchObject({ outcome: 'restarted', agent: { sessionId: sid } })
    const run = await nextRunCommand(h.o.daemon, sid, { after: before })
    expect(JSON.stringify(run.body)).toContain(OPUS)
    const wake = (await h.launches()).find(
      (row) => (row.input as { wake?: object }).wake !== undefined,
    )
    expect(wake).toMatchObject({ actor: `connection:${h.connection.id}`, createdBy: h.admin })
    // The message waited for the woken session; the background worker hands it on.
    await runDeliveryJobs(h.store, h.services.messages, { which: 'all' })
    expect(await h.textOf(sid)).toBe('Think again.\n\n(via Grok)')
    const sent = await h.store.messages.latestPendingOperatorForSession(sid)
    expect(sent?.delegationRef).toBe(`connection:${h.connection.id}`)
  })

  it(
    'new-agent starts one on the task with the new model once the old one sleeps',
    async () => {
      const h = await setup()
      const task = await h.task('Long work', { branch: 'issue/2-long-work', worktreePath: '/r' })
      const old = await h.agent(task.id)
      const answer = await h.call(
        'change_model',
        { task: task.ref, model: 'Opus', restart: 'new-agent' },
        { patienceMs: 5_000 },
      )
      expect(answer.outcome).toBe('new-agent')
      expect((await h.store.sessions.getSession(old))?.status).toBe('hibernated')
      expect(await h.store.issues.getIssue(task.id)).toMatchObject({
        defaultAgent: 'claude-code',
        defaultModel: OPUS,
      })
      expect(answer.agent.sessionId).not.toBe(old)
      const fresh = await h.store.sessions.getSession(asSessionId(answer.agent.sessionId))
      expect(fresh).toMatchObject({ issueId: task.id, model: OPUS })
    },
    HOURS,
  )
})

describe('a task out of reach', () => {
  it('is refused by every tool, and nothing is done to its agent', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { agentState: WORKING })
    await h.services.assistantConnections.updatePolicy(h.admin, h.connection.id, {
      allTasks: false,
    })
    for (const [name, args] of [
      ['interrupt_task', { task: task.ref }],
      ['continue_task', { task: task.ref, text: 'Go on' }],
      ['change_model', { task: task.ref, model: 'Opus', restart: 'new-agent' }],
      ['wait_for_tasks', { tasks: [task.ref] }],
    ] as const) {
      expect(await h.refused(name, args)).toMatch(/not one of this assistant's tasks/)
    }
    expect((await h.store.sessions.getSession(sid))?.status).toBe('live')
    expect(deliverCommandsSent(h.o.daemon, sid)).toEqual([])
  })
})

describe('wait_for_tasks', () => {
  it(
    'ends when another process changes the word, and reads the rows seldom',
    async () => {
      const h = await setup()
      const task = await h.task()
      const other = await h.task('Quiet one')
      const sid = await h.agent(task.id, { agentState: WORKING })
      await h.agent(other.id, { agentState: WORKING })
      const decks = vi.spyOn(h.services.issueCommands, 'dispatch')
      const answer = h.call('wait_for_tasks', { tasks: [task.ref, other.ref], seconds: 20 })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const failedAt = performance.now()
      await h.patch(sid, { agentState: FAILED })
      expect(await answer).toMatchObject({
        stillWaiting: false,
        tasks: [
          { task: task.ref, word: 'error', news: 'error', was: 'working' },
          { task: other.ref, word: 'working', news: null },
        ],
      })
      expect(performance.now() - failedAt).toBeLessThan(8_000)
      // Two reads of both tasks, then only the one that changed (and at most one more round).
      const reads = decks.mock.calls.filter(([, , proc]) => proc === 'deck').length
      expect(reads).toBeLessThanOrEqual(5)
    },
    HOURS,
  )

  it(
    'answers at once for what needs the person, and says so when nothing happened',
    async () => {
      const h = await setup()
      const task = await h.task()
      const sid = await h.agent(task.id, { agentState: WORKING })
      const nothing = await h.call('wait_for_tasks', { tasks: [task.ref], seconds: 1 })
      expect(nothing).toMatchObject({
        stillWaiting: true,
        tasks: [{ word: 'working', news: null }],
      })
      await h.patch(sid, { agentState: FAILED })
      const startedAt = performance.now()
      const failed = await h.call('wait_for_tasks', { tasks: [task.ref] })
      expect(failed).toMatchObject({ stillWaiting: false, tasks: [{ news: 'error' }] })
      expect(performance.now() - startedAt).toBeLessThan(5_000)
    },
    HOURS,
  )

  it(
    'ends with the client, and takes only a few of the workspace’s requests',
    async () => {
      const h = await setup()
      const task = await h.task()
      await h.agent(task.id, { agentState: WORKING })
      const gone = new AbortController()
      const waits = Array.from({ length: WAITS_AT_ONCE }, () =>
        h.call('wait_for_tasks', { tasks: [task.ref] }, { signal: gone.signal }).then(
          () => 'answered',
          () => 'ended',
        ),
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      const startedAt = performance.now()
      expect((await h.call('wait_for_tasks', { tasks: [task.ref] })).stillWaiting).toBe(true)
      expect(performance.now() - startedAt).toBeLessThan(5_000)
      gone.abort()
      expect(await Promise.all(waits)).toEqual(waits.map(() => 'ended'))
      // Their places are free again.
      const again = h.call('wait_for_tasks', { tasks: [task.ref], seconds: 1 })
      expect((await again).stillWaiting).toBe(true)
    },
    HOURS,
  )

  it(
    'with the cursor, tells what happened between two calls, and each thing once',
    async () => {
      const h = await setup()
      const task = await h.task()
      const sid = await h.agent(task.id, { agentState: WORKING })
      const wait = async (after?: string) =>
        await h.call('wait_for_tasks', {
          tasks: [task.ref],
          seconds: 1,
          ...(after ? { after } : {}),
        })
      const first = await wait()
      expect(first.stillWaiting).toBe(true)
      // It finished while nobody waited: the answer comes with the news, once.
      await h.says(sid, 'All tests pass.')
      await h.patch(sid, { agentState: IDLE })
      const finished = await wait(first.cursor)
      expect(finished.tasks[0]).toMatchObject({
        word: 'idle',
        news: 'turn-ended',
        was: 'working',
        turn: { state: 'finished', finishedAt: T1, sessionId: sid },
        result: { conversation: sid, agentText: { text: 'All tests pass.' } },
      })
      // Told already, and nothing runs: waiting on is no use.
      const rest = await wait(finished.cursor)
      expect(rest).toMatchObject({
        stillWaiting: false,
        tasks: [{ news: null, turn: { state: 'finished' }, result: null }],
      })
      expect(rest.next).toMatch(/Nothing new.*stop waiting/)
      // Who waits for the first time hears that it is over.
      const late = await wait()
      expect(late).toMatchObject({
        stillWaiting: false,
        tasks: [{ news: 'turn-ended', result: { agentText: { text: 'All tests pass.' } } }],
      })
      expect(late.next).toMatch(/stop waiting.*was over before this call/)
      // Another whole turn went by, under the same word.
      await h.patch(sid, {
        agentState: {
          ...IDLE,
          turnStartedAt: '2026-12-28T11:00:00.000Z',
          turnFinishedAt: '2026-12-28T11:05:00.000Z',
        },
      })
      const again = await wait(finished.cursor)
      expect(again.tasks[0]).toMatchObject({ word: 'idle', news: 'turn-ended' })
      await h.patch(sid, { agentState: FAILED })
      const failed = await wait(again.cursor)
      expect(failed.tasks[0]).toMatchObject({ news: 'error', turn: { state: 'failed' } })
      expect((await wait(failed.cursor)).tasks[0].news).toBe(null)
      // One that began to work again is no news.
      await h.patch(sid, { agentState: IDLE })
      const idle = await wait(failed.cursor)
      await h.patch(sid, { agentState: WORKING })
      expect(await wait(idle.cursor)).toMatchObject({
        stillWaiting: true,
        tasks: [{ word: 'working', news: null }],
      })
      // A new question comes with its text and the id that reply takes.
      await sessionColumns(h.o.reg).setOffer(h.o.reg.live.sessions.serverWriter, {
        sessionId: sid,
        message: 'Postgres or SQLite?',
        actions: [],
      })
      await h.patch(sid, { agentState: IDLE })
      const asked = await wait(failed.cursor)
      expect(asked.tasks[0]).toMatchObject({
        news: 'needs-you',
        asks: [{ id: expect.any(String), agentText: { message: 'Postgres or SQLite?' } }],
      })
      expect(await h.refused('wait_for_tasks', { tasks: [task.ref], after: '???' })).toMatch(
        /not a cursor/,
      )
    },
    HOURS,
  )

  it(
    'ends for a revoked connection',
    async () => {
      const h = await setup()
      const task = await h.task()
      const sid = await h.agent(task.id, { agentState: WORKING })
      const answer = h.call('wait_for_tasks', { tasks: [task.ref], seconds: 20 }).then(
        () => 'answered',
        (error: Error) => error.message,
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      await h.services.assistantConnections.revoke(h.admin, h.connection.id)
      await h.patch(sid, { agentState: FAILED })
      expect(await answer).not.toBe('answered')
    },
    HOURS,
  )
})

describe('over the endpoint', () => {
  it('a client that goes away ends the tool it called', async () => {
    for (const headers of [undefined, { 'mcp-protocol-version': '2025-11-25' }]) {
      let ended = false
      const h = await assistantHarness({
        tools: [
          {
            name: 'hang',
            description: 'Waits for its caller to go.',
            inputSchema: { type: 'object', properties: {} },
            run: async (_args, ctx) =>
              await new Promise((resolve) => {
                ctx.signal.addEventListener('abort', () => {
                  ended = true
                  resolve({ content: [] })
                })
              }),
          },
        ],
      })
      const gone = new AbortController()
      const response = h.app.fetch(
        new Request(TEST_RESOURCE, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${await h.token()}`,
            ...headers,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'hang', arguments: {} },
          }),
          signal: gone.signal,
        }),
      )
      void Promise.resolve(response).catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 300))
      gone.abort()
      await vi.waitFor(() => expect(ended).toBe(true))
    }
  })
})

describe('reply', () => {
  it('says whether the agent has seen the message, and "now" cuts its turn', async () => {
    const h = await setup()
    const task = await h.task()
    const sid = await h.agent(task.id, { agentState: WORKING })
    const queued = await h.call('reply', { task: task.ref, text: 'Use Postgres.', requestId: 'a' })
    expect(queued.delivered).toMatchObject({ kind: 'text', seen: 'queued' })
    const now = await h.call('reply', { task: task.ref, text: 'Stop. Use SQLite.', urgency: 'now' })
    expect(await h.store.messages.getMessage(now.delivered.messageId)).toMatchObject({
      urgency: 'interrupt',
      toId: task.id,
    })
    const named = await h.call('reply', { task: task.ref, text: 'You.', session: sid })
    expect(await h.store.messages.getMessage(named.delivered.messageId)).toMatchObject({
      toKind: 'session',
      toId: sid,
    })
  })
})
