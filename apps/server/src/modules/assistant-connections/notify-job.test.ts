/**
 * A BOT IS TOLD ABOUT ITS TASK (POD-9406), over the composed server: the machine reports the
 * agent's state, the write that saves it schedules the job, and the job calls a real HTTP receiver
 * on this machine. The guarded fetch refuses loopback, so the test's network resolves the bot's
 * name to a public address and carries the call for that very address to the receiver.
 */

import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type AgentRuntimeState,
  type AgentState,
  firstAdminMemberId,
  type IssueId,
  type SessionId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runJobNow } from '../../test-support/jobs'
import { reportToServer } from '../../test-support/machine-reports'
import { storeSql } from '../../test-support/store-sql'
import { jobKinds } from '../jobs/kinds'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import './notify-job'
import { bindAssistantAlertParts } from './notify-parts'
import { ASSISTANT_ALERT } from './notify-refs'
import { alertAddress, alertHeaders, sendAlert } from './notify-send'

const HOOK = 'https://hooks.bot.example/routine/7'
const PUBLIC = '93.184.215.14'
const KEY = 'grok-key-1234567890'
const T1 = '2026-12-29T10:00:00.000Z'
const WORKING: AgentRuntimeState = {
  phase: 'working',
  since: T1,
  nativeSubagentCount: 0,
  turnStartedAt: T1,
}
const FINISHED: AgentRuntimeState = {
  ...WORKING,
  phase: 'idle',
  since: '2026-12-29T10:05:00.000Z',
  idle: { kind: 'done', summary: 'Finished.' },
}

interface Received {
  readonly headers: IncomingHttpHeaders
  // biome-ignore lint/suspicious/noExplicitAny: read field by field
  readonly body: any
}

const received: Received[] = []
let later = 0
const answer = { status: 200, headers: {} as Record<string, string> }
const receiver = createServer((request, response) => {
  let text = ''
  request.on('data', (chunk) => {
    text += chunk
  })
  request.on('end', () => {
    received.push({ headers: request.headers, body: JSON.parse(text) })
    response.writeHead(answer.status, answer.headers).end('ignored')
  })
})

beforeEach(async () => {
  received.length = 0
  Object.assign(answer, { status: 200, headers: {} })
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
})
afterEach(async () => {
  receiver.closeAllConnections()
  await new Promise((resolve) => receiver.close(resolve))
  await disposeOracles()
})

/** The network between: `addresses` is what the bot's name resolves to. */
const network = (addresses: readonly string[] = [PUBLIC]) => ({
  ownHosts: ['podium.example'],
  resolve: async () => [...addresses],
  send: async (url: string, init?: RequestInit) => {
    const target = new URL(url)
    expect(target.hostname).toBe(PUBLIC)
    const { port } = receiver.address() as AddressInfo
    return await fetch(`http://127.0.0.1:${port}${target.pathname}`, init)
  },
})

async function setup() {
  const o = await makeOracle()
  const { store } = o
  const { services } = o.reg
  const admin = firstAdminMemberId()
  await store.repos.addRepo('/r', o.machineId)
  const outcome = await services.assistantConnections.connect(admin, {
    clientId: 'https://grok.example/client.json',
    clientName: 'Grok',
  })
  if (!outcome.ok) throw new Error(outcome.reason)
  const { id } = outcome.connection
  const net = (addresses?: readonly string[]) =>
    bindAssistantAlertParts(store.database, {
      ...network(addresses),
      workspaceAppUrl: async () => 'https://app.podium.example/w/acme',
    })
  net()
  const api = o.call.assistantConnections
  await api.setAlerts({ id, url: HOOK, key: `Bearer ${KEY}`, on: true })

  const task = async (createdByActor = `connection:${id}`) => {
    const row = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Add a "dark" mode',
      startNow: false,
      ownerUserId: admin,
      createdByActor,
    })
    const report = await services.issues.reports.get(row.id)
    if (!report) throw new Error('no task')
    return { id: row.id as IssueId, ref: report.displayRef }
  }
  const agent = async (issueId: IssueId): Promise<SessionId> => {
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
    return sessionId
  }
  /** The machine reports the agent's state, as it does. */
  const reports = async (sessionId: SessionId, state: AgentRuntimeState) => {
    const refusal = await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
      sessionId,
      state,
    } as never)
    expect(refusal).toBeUndefined()
  }
  /** The same, of a machine that says the state in its new form alone. */
  const saves = async (sessionId: SessionId, state: AgentState) => {
    const observedAt = new Date(Date.now() + 1_000 * ++later).toISOString()
    const refusal = await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
      sessionId,
      state,
      observedAt,
    } as never)
    expect(refusal).toBeUndefined()
  }
  const job = async (key: string) =>
    await store.database.jobs.get(store.workspaceId, ASSISTANT_ALERT.kind, key)
  /** Run the job that is waiting under `key`; false when nothing scheduled one. */
  const run = async (key: string): Promise<boolean> => {
    if (!(await job(key))) return false
    await runJobNow(store.database, jobKinds, {
      kind: ASSISTANT_ALERT.kind,
      workspace: store.workspaceId,
      key,
      services: async () => services,
    })
    return true
  }
  return { o, store, services, admin, id, api, net, task, agent, reports, saves, run, job }
}

describe('an assistant’s alerts', () => {
  it('tells it once that its task finished, with the key, the link and the answer', async () => {
    const h = await setup()
    const task = await h.task()
    const agent = await h.agent(task.id)
    await h.reports(agent, WORKING)
    expect(await h.job(agent)).toBeUndefined()
    // The full answer comes from the conversation. The old report's summary is different.
    const text = 'Dark mode is in, see /home/person/x.'
    await storeSql(h.store).transaction(async () => {
      await h.store.chatItems.append(
        agent,
        [{ id: 'answer', cursor: 'native-answer', role: 'assistant', text, ts: FINISHED.since }],
        { now: Date.parse(FINISHED.since) },
      )
    })
    await h.reports(agent, FINISHED)
    expect(await h.run(agent)).toBe(true)

    expect(received).toHaveLength(1)
    const [{ headers, body }] = received as [Received]
    expect(headers).toMatchObject({
      host: 'hooks.bot.example',
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'webhook-id': body.id,
    })
    expect(body).toMatchObject({
      event: 'task.finished',
      task: task.ref,
      title: 'Add a "dark" mode',
      status: 'idle',
      agentText: { answer: 'Dark mode is in, see ~/x.' },
    })
    expect(body.url).toMatch(new RegExp(`^https://app.podium.example/w/acme/.*${task.ref}`))
    expect(body.text).toBe(body.message)
    expect(body.context).toBe(body.message)
    expect(body.message).toContain(`${task.ref} "Add a \\"dark\\" mode" finished its turn`)

    const view = await h.api.alerts({ id: h.id })
    expect(view).toMatchObject({
      on: true,
      url: HOOK,
      hasKey: true,
      stopped: null,
      last: { ok: true, task: task.ref },
    })
    expect(JSON.stringify(view)).not.toContain(KEY)

    // The same turn, heard of again after a restart, is no second alert.
    await h.store.database.jobs.schedule({
      workspace: h.store.workspaceId,
      kind: ASSISTANT_ALERT.kind,
      key: agent,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ tries: 0 }),
    })
    await h.run(agent)
    expect(received).toHaveLength(1)
  })

  it('tells it of a question, and of a failure', async () => {
    const h = await setup()
    const task = await h.task()
    const agent = await h.agent(task.id)
    await h.reports(agent, {
      ...WORKING,
      phase: 'needs_user',
      need: { kind: 'question', summary: 'Which database?' },
    })
    await h.run(agent)
    await h.reports(agent, {
      ...WORKING,
      phase: 'errored',
      error: { class: 'server_error', retryable: true },
    })
    await h.run(agent)
    expect(received.map(({ body }) => [body.event, body.agentText])).toEqual([
      ['task.needs_answer', { question: 'Which database?' }],
      ['task.failed', undefined],
    ])
  })

  it('is told that the task finished only when nothing of the agent runs any more', async () => {
    const h = await setup()
    const agent = await h.agent((await h.task()).id)
    await h.reports(agent, WORKING)
    const ended: AgentState = {
      state: 'idle',
      since: '2026-12-29T10:05:00.000Z',
      outcome: 'done',
      turnStartedAt: T1,
      turnFinishedAt: '2026-12-29T10:05:00.000Z',
    }
    await h.saves(agent, { ...ended, waitingOn: { agents: 0, commands: 1, timers: 0 } })
    expect(await h.job(agent)).toBeUndefined()
    // The command ends without a turn: the state's old form did not move.
    await h.saves(agent, ended)
    expect(await h.run(agent)).toBe(true)
    expect(received.map(({ body }) => body.event)).toEqual(['task.finished'])
  })

  it('says nothing of tasks it did not start, of a turn the person wrote, or while paused', async () => {
    const h = await setup()
    const other = await h.agent((await h.task(h.admin)).id)
    await h.reports(other, FINISHED)
    expect(await h.job(other)).toBeUndefined()

    const agent = await h.agent((await h.task()).id)
    const now = new Date().toISOString()
    const turn = { ...FINISHED, since: now, turnStartedAt: now }
    await h.o.call.sessions.sendText({ sessionId: agent, text: 'And the login page.' })
    await h.reports(agent, { ...turn, phase: 'working', idle: undefined })
    await h.reports(agent, turn)
    const written = await h.store.messages.newestHandedTo(agent)
    expect(written).toMatchObject({ fromKind: 'operator', delegationRef: null })
    expect(await h.run(agent)).toBe(true)
    expect(received).toEqual([])

    const paused = await h.agent((await h.task()).id)
    await h.reports(paused, FINISHED)
    await h.api.update({ id: h.id, paused: true })
    expect(await h.run(paused)).toBe(true)
    expect(received).toEqual([])
  })

  it('refuses a name that leads inside, and does not try again', async () => {
    const h = await setup()
    const agent = await h.agent((await h.task()).id)
    h.net(['10.0.0.8'])
    await h.reports(agent, FINISHED)
    await h.run(agent)
    expect(received).toEqual([])
    expect(await h.job(agent)).toBeUndefined()
    expect((await h.api.alerts({ id: h.id })).last).toMatchObject({
      ok: false,
      result: 'The address does not lead to a public server.',
    })
    // And the refusal holds for every kind of inside address, before anything is sent.
    const signal = new AbortController().signal
    for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1']) {
      const input = { url: HOOK, key: undefined, id: 'evt_1', body: {}, signal }
      expect(await sendAlert(input, network([PUBLIC, address]))).toMatchObject({ kind: 'failed' })
    }
    expect(received).toEqual([])
  })

  it('tries a busy receiver again, and switches itself off after repeated failures', async () => {
    const h = await setup()
    const agent = await h.agent((await h.task()).id)
    Object.assign(answer, { status: 503 })
    await h.reports(agent, FINISHED)
    await h.run(agent)
    expect(await h.job(agent)).toBeDefined()
    Object.assign(answer, { status: 200 })
    await h.run(agent)
    expect(received.map(({ body }) => body.id)).toEqual([
      received[0]?.body.id,
      received[0]?.body.id,
    ])
    expect(await h.job(agent)).toBeUndefined()

    Object.assign(answer, { status: 401 })
    for (let turn = 1; turn <= 5; turn++) {
      const startedAt = `2026-12-29T11:0${turn}:00.000Z`
      await h.reports(agent, { ...WORKING, since: startedAt, turnStartedAt: startedAt })
      await h.reports(agent, { ...FINISHED, turnStartedAt: startedAt })
      await h.run(agent)
    }
    expect(received).toHaveLength(7)
    expect(await h.api.alerts({ id: h.id })).toMatchObject({
      on: false,
      stopped: 'Switched off after 5 failed deliveries in a row.',
      last: { ok: false, result: 'The server refused the key (401).' },
    })
  })

  it('sends a test, and forgets the key when the address moves or the connection ends', async () => {
    const h = await setup()
    await h.api.testAlerts({ id: h.id })
    await h.run(`test:${h.id}`)
    expect(received[0]?.body.event).toBe('test')
    expect((await h.api.alerts({ id: h.id })).last?.ok).toBe(true)

    await h.api.setAlerts({ id: h.id, url: 'https://elsewhere.example/' })
    expect(await h.api.alerts({ id: h.id })).toMatchObject({ hasKey: false, last: null })
    expect(await h.store.secrets.assistantAlertKey(h.id)).toBeUndefined()
    await h.api.setAlerts({ id: h.id, key: KEY })
    expect(await h.store.secrets.assistantAlertKey(h.id)).toBe(KEY)
    await h.api.revoke({ id: h.id })
    expect(await h.store.secrets.assistantAlertKey(h.id)).toBeUndefined()
  })

  it('takes only a public https address that is not Podium’s, and signs with a whsec_ key', () => {
    for (const address of [
      'http://hooks.bot.example/',
      'https://app.podium.example/x',
      'https://PODIUM.example./',
      'https://user:pass@hooks.bot.example/',
      'https://localhost/',
      'nonsense',
    ])
      expect(alertAddress(address, ['podium.example'])).toHaveProperty('refusal')
    const input = { url: HOOK, id: 'msg_1', body: '{}', now: 1_700_000_000_000 }
    const signed = alertHeaders({ ...input, key: 'whsec_c2VjcmV0' })
    expect(signed['webhook-signature']).toMatch(/^v1,/)
    expect(signed.authorization).toBeUndefined()
    const claude = alertHeaders({
      ...input,
      url: 'https://api.anthropic.com/v1/claude_code/routines/trig_1/fire',
      key: 'k',
    })
    expect(claude).toMatchObject({
      authorization: 'Bearer k',
      'anthropic-version': '2023-06-01',
    })
  })
})
