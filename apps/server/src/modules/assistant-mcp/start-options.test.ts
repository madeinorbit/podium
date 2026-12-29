/**
 * AGENT, MODEL AND MACHINE FOR AN ASSISTANT'S TASK (POD-9316), over the composed server: the real
 * connection, guard, grants, model lists, dispatcher and start records. What was started is read
 * from the task's row, its launch and its session, as the app reads them.
 */

import {
  type AgentCandidate,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type ModelChoiceWire,
  newMemberId,
} from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { MODEL_CATALOG_VERSION } from '../../model-catalog'
import { memberFacts } from '../../store/fixtures/test-support'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import { seedRows } from '../../test-support/seed-rows'
import { followIssueStart, runStarted } from '../../test-support/session-run'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import { SET_DEFAULTS_TOOL } from './defaults-tool'
import { LIST_OPTIONS_TOOL } from './list-options'
import { assistantReads } from './reads'
import { assistantRunReads } from './run-control'
import { agentStateOf, modelsNamed } from './start-options'
import { derivedUuid, TASK_TOOLS } from './task-tools'
import type { AssistantToolContext } from './tools'

afterEach(async () => await disposeOracles())

const model = (value: string, label: string, efforts?: string[]): ModelChoiceWire => ({
  value,
  label,
  ...(efforts ? { efforts } : {}),
})
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE = [
  model('claude-opus-5-6', 'Claude Opus 5.6', LEVELS),
  model('claude-fable-5-2', 'Claude Fable 5.2', LEVELS),
  model('claude-opus-5-5', 'Claude Opus 5.5', LEVELS),
  model('claude-haiku-5-5-20260901', 'Claude Haiku 5.5', []),
]
const CODEX = [
  model('gpt-6.1-sol', 'GPT-6.1-Sol', LEVELS),
  model('gpt-6-astra', 'GPT-6-Astra', LEVELS),
  model('gpt-6-sol', 'GPT-6-Sol', LEVELS),
]

const AT = '2026-12-01T00:00:00.000Z'
const MAC = asMachineId('m-mac')
const THEIRS = asMachineId('m-theirs')

// biome-ignore lint/suspicious/noExplicitAny: each tool answers its own shape, checked by the test
type Structured = any

async function setup() {
  const o = await makeOracle({
    offlineMachines: [
      {
        id: MAC,
        name: 'Robins MacBook',
        agents: [
          { kind: 'claude-code', installed: true, login: { state: 'in' } },
          { kind: 'codex', installed: true, login: { state: 'out' } },
        ],
      },
    ],
  })
  const { store } = o
  const services = o.reg.services
  const admin = firstAdminMemberId()
  const other = asUserId(newMemberId())
  await memberFacts(store).create({
    id: other,
    displayName: 'Other',
    role: 'member',
    createdAt: AT,
    disabledAt: null,
  })
  await store.machines.upsertMachine({
    id: THEIRS,
    name: 'Secret box',
    hostname: 'secret-box',
    tokenHash: 'hash-theirs',
    ownerUserId: other,
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.setMachineInventory(
    MAC,
    JSON.stringify(
      fixtureInventory({
        os: 'darwin',
        agents: [
          { kind: 'claude-code', installed: true, login: { state: 'in' } },
          { kind: 'codex', installed: true, login: { state: 'out' } },
        ],
        // Without this report a start is refused, online or not (`requestedTerminalDriver`).
        runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
      }),
    ),
  )
  await store.machines.setMachineInventory(
    o.machineId,
    JSON.stringify(
      fixtureInventory({
        runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
      }),
    ),
  )
  await seedRows(store, async () => {
    for (const [machineId, byAgent] of [
      [o.machineId, { 'claude-code': CLAUDE }],
      [MAC, { 'claude-code': CLAUDE, codex: CODEX }],
    ] as const) {
      await store.settings.setModelCatalog({
        machineId,
        version: MODEL_CATALOG_VERSION,
        fetchedAt: 1,
        byAgent: byAgent as Record<string, ModelChoiceWire[]>,
      })
    }
  })
  await store.repos.addRepo('/home/robin/app', o.machineId, 'git@example.com:acme/app.git')
  await store.repos.addRepo('/Users/robin/app', MAC, 'git@example.com:acme/app.git')
  await store.repos.addRepo('/home/robin/tool', o.machineId, 'git@example.com:acme/tool.git')

  const connected = await services.assistantConnections.connect(admin, {
    clientId: 'https://grok.example/client.json',
    clientName: 'Grok',
    allTasks: true,
  })
  if (!connected.ok) throw new Error(connected.reason)
  const connectionId = connected.connection.id
  const noted: string[] = []
  const context = async (): Promise<AssistantToolContext> => {
    const resolved = await services.assistantConnections.resolvePrincipal(connectionId)
    if (!resolved.ok) throw new Error(resolved.reason)
    const { principal, connection } = resolved
    return {
      principal,
      connection,
      issueCommand: async (proc, input) =>
        await services.issueCommands.dispatch(
          { capability: principal.capability, principal },
          'issues',
          proc,
          input,
          'mcp',
        ),
      noteTask: (id) => noted.push(id),
      noteSteering: () => undefined,
      origin: 'https://app.podium.test/w/acme',
      reads: assistantReads({ store, services }, principal),
      runs: assistantRunReads(store),
      signal: new AbortController().signal,
      services,
      now: Date.now,
    }
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = [...TASK_TOOLS, LIST_OPTIONS_TOOL, SET_DEFAULTS_TOOL].find((t) => t.name === name)
    if (!tool) throw new Error(`no tool ${name}`)
    const result = await tool.run(args, await context())
    const first = result.content?.[0]
    return {
      text: first?.type === 'text' ? first.text : '',
      data: result.structuredContent as Structured,
    }
  }
  const start = async (args: Record<string, unknown> = {}) => {
    const answer = await call('start_task', {
      repo: 'app',
      instructions: 'Add a dark mode.',
      ...args,
    })
    const row = await store.issues.getIssue(noted.at(-1) ?? '')
    if (!row) throw new Error('no task')
    return { ...answer, row }
  }
  const refused = async (args: Record<string, unknown>): Promise<string> => {
    const before = (await store.issues.listIssueRows()).length
    let words: string | undefined
    try {
      await start(args)
    } catch (error) {
      words = (error as Error).message
    }
    if (words === undefined) throw new Error('start_task was not refused')
    expect(await store.issues.listIssueRows()).toHaveLength(before)
    return words
  }
  /** Follow a task's start until its agent runs. */
  const running = async (taskId: string) => {
    const sessionId = asSessionId(derivedUuid('assistant-session', connectionId, taskId, 1))
    const effectId = `eff_${derivedUuid('assistant-start', connectionId, taskId, 1)}`
    await followIssueStart(o.reg, { effectId }, 20_000)
    await runStarted(o.reg, sessionId, 20_000)
    return sessionId
  }
  const profile = async (name: string, candidate: AgentCandidate) =>
    await seedRows(
      store,
      async () =>
        await store.agentProfiles.insert({
          id: `agp_${name}`,
          name,
          description: `For ${name}.`,
          candidates: [candidate],
          machineId: null,
          instructions: 'secret instructions',
          actor: admin,
          now: AT,
        }),
    )
  return { o, store, services, admin, connectionId, call, start, refused, running, profile }
}

describe('a model as people say it', () => {
  const all = [...CLAUDE, ...CODEX]
  it.each([
    ['Opus', ['claude-opus-5-6']],
    ['opus 5.5', ['claude-opus-5-5']],
    ['Claude Opus', ['claude-opus-5-6']],
    ['claude-opus-5-5', ['claude-opus-5-5']],
    ['GPT Astra', ['gpt-6-astra']],
    ['ast', ['gpt-6-astra']],
    ['Sol', ['gpt-6.1-sol']],
    ['GPT 6 Sol', ['gpt-6-sol']],
    ['Haiku', ['claude-haiku-5-5-20260901']],
    ['Claude', ['claude-opus-5-6', 'claude-fable-5-2', 'claude-haiku-5-5-20260901']],
    ['GPT', ['gpt-6.1-sol', 'gpt-6-astra']],
    ['Gemini', []],
    ['Opus 4', []],
    ['?!', []],
  ])('%s', (asked, expected) => {
    expect(modelsNamed(all, asked).map((entry) => entry.value)).toEqual(expected)
  })
})

describe('what an agent does', () => {
  it.each([
    ['starting', true, 'starting'],
    ['starting', false, 'queued'],
    ['live', true, 'ready'],
    ['live', false, 'unreachable'],
    ['reconnecting', false, 'unreachable'],
    ['hibernated', false, 'parked'],
    ['exited', true, 'stopped'],
  ])('%s, machine online %s: %s', (status, online, expected) => {
    expect(agentStateOf(status, online)).toBe(expected)
  })
})

describe('list_options', () => {
  it('shows what the member can use now, and nothing private', async () => {
    const h = await setup()
    await h.profile('my-review', { harness: 'codex', model: 'gpt-6-astra', effort: 'high' })
    const { data, text } = await h.call('list_options', { repo: 'app' })
    expect(data.default).toEqual({
      agent: 'Claude Code',
      model: null,
      effort: null,
      machine: 'Fixture machine',
      profile: null,
    })
    expect(data.machines).toMatchObject([
      { name: 'Fixture machine', os: 'Linux', online: true, isDefault: true, hasRepo: true },
      { name: 'Robins MacBook', os: 'macOS', online: false, isDefault: false, hasRepo: true },
    ])
    expect(data.machines[1].agents).toEqual([
      { agent: 'claude-code', signedIn: true },
      { agent: 'codex', signedIn: false },
    ])
    // Each agent once for both machines; a model says only what is not so for the others.
    const reported = data.agents.filter((each: Structured) => each.models.length > 0)
    expect(reported).toEqual([
      {
        agent: 'claude-code',
        name: 'Claude Code',
        efforts: LEVELS,
        models: [
          { name: 'Opus 5.6', id: 'claude-opus-5-6' },
          { name: 'Fable 5.2', id: 'claude-fable-5-2' },
          { name: 'Haiku 5.5', id: 'claude-haiku-5-5-20260901', efforts: [] },
        ],
        moreModels: 1,
      },
      expect.objectContaining({ agent: 'codex', efforts: LEVELS, moreModels: 1 }),
    ])
    // A filter by model shows every match, and counts none that was not asked for.
    const opus = (await h.call('list_options', { model: 'opus' })).data.agents
    expect(opus.every((each: Structured) => each.moreModels === 0)).toBe(true)
    expect(data.connection.alerts).toBe('unavailable')
    expect(data.profiles).toContainEqual({
      name: 'my-review',
      description: 'For my-review.',
      agent: 'Codex',
      model: 'gpt-6-astra',
      effort: 'high',
    })
    const said = `${text}\n${JSON.stringify(data)}`
    for (const hidden of ['Secret box', '/home/', '/Users/', 'secret instructions', 'm-mac']) {
      expect(said).not.toContain(hidden)
    }
    const { data: tool } = await h.call('list_options', { repo: 'tool' })
    expect(tool.machines).toMatchObject([{ hasRepo: true }, { hasRepo: false }])
    expect((await h.call('list_options')).data.machines).toHaveLength(2)
  })

  it('a filter shows only that, older versions of a model too', async () => {
    const h = await setup()
    const opus = (await h.call('list_options', { model: 'opus' })).data
    expect(opus.agents).toMatchObject([
      { agent: 'claude-code', models: [{ name: 'Opus 5.6' }, { name: 'Opus 5.5' }] },
    ])
    const mac = (await h.call('list_options', { machine: 'my mac', agent: 'codex' })).data
    expect(mac.machines).toMatchObject([{ name: 'Robins MacBook', agents: [{ agent: 'codex' }] }])
    expect(mac.agents.map((each: Structured) => each.agent)).toEqual(['codex'])
  })

  it('tells the bot where it stands', async () => {
    const h = await setup()
    const [repo] = await h.store.repos.listRepos()
    await h.services.assistantConnections.updatePolicy(h.admin, h.connectionId, {
      allTasks: false,
      repos: [repo?.repoId as never],
    })
    await h.call('set_defaults', { model: 'Fable' })
    const { data, text } = await h.call('list_options')
    expect(data.connection).toEqual({
      name: 'Grok',
      tasks: 'own',
      repos: ['app'],
      remembered: { machine: null, agent: 'Claude Code', model: 'Fable 5.2', effort: null },
      problem: null,
      profile: null,
    })
    expect(data.default).toMatchObject({ model: 'Fable 5.2' })
    expect(text).toContain('only the tasks you started in these repositories: "app"')
  })
})

describe('what the connection remembers', () => {
  it('every later task uses it until it is changed; what is named comes first', async () => {
    const h = await setup()
    await h.profile('my-build', { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'low' })
    await h.services.assistantConnections.updatePolicy(h.admin, h.connectionId, {
      agentProfileId: 'agp_my-build',
    })
    const saved = await h.call('set_defaults', {
      machine: 'fixture',
      model: 'fable',
      effort: 'high',
    })
    expect(saved.data).toEqual({
      remembered: {
        machine: 'Fixture machine',
        agent: 'Claude Code',
        model: 'Fable 5.2',
        effort: 'high',
      },
      warning: null,
    })
    // Before the agent profile chosen in Settings.
    const first = await h.start({ instructions: 'One.' })
    expect(first.data).toMatchObject({
      asked: {},
      fromDefaults: ['machine', 'agent', 'model', 'effort'],
      runsWith: { model: 'claude-fable-5-2', effort: 'high', machine: 'Fixture machine' },
    })
    expect(first.text).toContain('from what this connection remembers')
    // A model named for one task; it has no effort levels, so the remembered one is no choice.
    const haiku = await h.start({ instructions: 'Two.', model: 'Haiku' })
    expect(haiku.row).toMatchObject({ defaultModel: 'claude-haiku-5-5-20260901' })
    expect(haiku.data.fromDefaults).toEqual(['machine'])
    // A task's own picks come before it, too.
    const filed = await h.o.call.issues.create({
      repoPath: '/home/robin/app',
      title: 'Filed by the person',
      brief: 'Do it.',
      startNow: false,
      defaultAgent: 'claude-code',
      defaultModel: 'claude-opus-5-5',
    })
    const held = (await h.call('start_task', { task: filed.id })).data
    expect(held.runsWith).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
    // A repeat of a start changes nothing.
    expect((await h.call('start_task', { task: filed.id })).data.task).toBe(held.task)

    const cleared = await h.call('set_defaults', { clear: ['agent', 'effort'] })
    expect(cleared.data.remembered).toEqual({
      machine: 'Fixture machine',
      agent: null,
      model: null,
      effort: null,
    })
  })

  it('one that no longer works refuses the start, says why, and files nothing', async () => {
    const h = await setup()
    const remember = async (defaults: object) =>
      await h.services.assistantConnections.updatePolicy(h.admin, h.connectionId, { defaults })
    await remember({ agent: 'claude-code', model: 'claude-gone-4' })
    expect(await h.refused({})).toMatch(
      /does not offer the model "claude-gone-4"\. Nothing was started.*set_defaults/,
    )
    expect((await h.call('list_options')).data.connection.problem).toMatch(/claude-gone-4/)
    // What would not work is not stored either.
    await expect(h.call('set_defaults', { machine: 'Mac' })).rejects.toThrow(
      /does not offer the model.*Nothing was changed/,
    )
    expect((await h.call('list_options')).data.connection.remembered.machine).toBeNull()
    // Named for this task, another one runs.
    expect((await h.start({ model: 'Opus' })).data.runsWith.model).toBe('claude-opus-5-6')

    await remember({ agent: null, model: null, machineId: THEIRS })
    expect(await h.refused({})).toMatch(/no longer one this Podium member can run agents on/)

    const codex = await h.call('set_defaults', { machine: 'Mac', agent: 'Codex' })
    expect(codex.data.warning).toMatch(/signed out on "Robins MacBook"/)
    expect(await h.refused({})).toMatch(/Codex is signed out.*They can sign it in there/)
  })
})

describe('start: false', () => {
  it('files the task and no agent; start_task with task starts it', async () => {
    const h = await setup()
    const { data, text, row } = await h.start({ start: false, model: 'Fable' })
    expect(data).toMatchObject({ word: 'not-started', agentState: null, failure: null })
    expect(text).toContain('is filed and NOT started')
    const record = `eff_${derivedUuid('assistant-start', h.connectionId, row.id, 1)}`
    expect(await h.services.effects.get(record)).toBeUndefined()
    const begun = await h.call('start_task', { task: data.task })
    expect(['starting', 'ready']).toContain(begun.data.agentState)
    expect(begun.data.runsWith.model).toBe('claude-fable-5-2')
  })
})

describe('start_task runs with what the person named', () => {
  it('"Opus on my Mac": the newest Opus, in the Mac’s own checkout, waiting while it is offline', async () => {
    const h = await setup()
    const { data, text, row } = await h.start({ model: 'Opus', machine: 'my Mac' })
    expect(row).toMatchObject({
      defaultAgent: 'claude-code',
      defaultModel: 'claude-opus-5-6',
      defaultEffort: 'auto',
      machineId: MAC,
      repoPath: '/Users/robin/app',
    })
    expect(data.runsWith).toEqual({
      agent: 'claude-code',
      agentName: 'Claude Code',
      model: 'claude-opus-5-6',
      modelName: 'Opus 5.6',
      effort: null,
      machine: 'Robins MacBook',
      machineOnline: false,
      signedIn: true,
    })
    expect(data).toMatchObject({ failure: null, agentState: 'queued' })
    expect(text).toMatch(/^\S+ queued on "Robins MacBook", which is offline.*: Queued · /)
    expect(text).toContain('Runs with Claude Code, "Opus 5.6", on "Robins MacBook".')
    // The other two say the same: nothing on an offline machine reads as up.
    const got = await h.call('get_task', { task: data.task })
    expect(got.data.sessions).toMatchObject([{ state: 'queued', machineOnline: false }])
    const listed = await h.call('list_tasks')
    expect(listed.data.tasks).toMatchObject([{ task: data.task, agentState: 'queued' }])
    for (const said of [text, got.text, listed.text]) expect(said).not.toMatch(/Working|ready/)
  })

  it('a model finds its agent, and the agent runs with it; get_task says so', async () => {
    const h = await setup()
    const { row, data, text } = await h.start({ model: 'fable', effort: 'extra high' })
    // The launch succeeds (`running` throws when it does not), so nothing may read as a failure.
    expect(data.failure).toBeNull()
    expect(['starting', 'ready']).toContain(data.agentState)
    expect(text).not.toContain('did not start')
    const sessionId = await h.running(row.id)
    expect(await h.store.sessions.getSession(sessionId)).toMatchObject({
      agentKind: 'claude-code',
      model: 'claude-fable-5-2',
      effort: 'xhigh',
      machineId: h.o.machineId,
    })
    const got = await h.call('get_task', { task: data.task })
    expect(got.data.sessions).toMatchObject([
      {
        sessionId,
        agentName: 'Claude Code',
        model: 'claude-fable-5-2',
        modelName: 'Fable 5.2',
        effort: 'xhigh',
        machine: 'Fixture machine',
        machineOnline: true,
      },
    ])
    expect(got.text).toContain('Claude Code, "Fable 5.2", effort "xhigh", on "Fixture machine"')
  })

  it('nothing named: the task holds no pick, and runs the member’s own default', async () => {
    const h = await setup()
    await seedRows(
      h.store,
      async () =>
        await h.store.settings.setSettings(
          normalizeSettings({ roles: { coding: { model: 'claude-opus-5-5', effort: 'high' } } }),
        ),
    )
    const { row, data } = await h.start()
    expect(row).toMatchObject({ defaultAgent: 'auto', defaultModel: 'auto', defaultEffort: 'auto' })
    expect(data.runsWith).toMatchObject({
      agent: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'high',
      machine: 'Fixture machine',
    })
    const session = await h.store.sessions.getSession(await h.running(row.id))
    expect(session).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
  })

  it('a named profile beats the connection’s, and a named model goes on top', async () => {
    const h = await setup()
    for (const [name, value] of [
      ['my-build', 'claude-opus-5-5'],
      ['my-quick', 'claude-haiku-5-5-20260901'],
    ] as const) {
      await h.profile(name, { harness: 'claude-code', model: value, effort: 'auto' })
    }
    await h.services.assistantConnections.updatePolicy(h.admin, h.connectionId, {
      agentProfileId: 'agp_my-build',
    })
    expect((await h.start({ instructions: 'One.' })).data.runsWith.model).toBe('claude-opus-5-5')
    const quick = await h.start({ instructions: 'Two.', profile: 'My quick' })
    expect(quick.row.agentProfileId).toBe('agp_my-quick')
    expect(quick.data.runsWith.model).toBe('claude-haiku-5-5-20260901')
    const fable = await h.start({ instructions: 'Three.', profile: 'my-q', model: 'Fable' })
    expect(fable.data.runsWith.model).toBe('claude-fable-5-2')
  })

  it('base branch, priority, labels and parent are the ordinary task’s', async () => {
    const h = await setup()
    const parent = await h.start({ instructions: 'The whole thing.' })
    await h.o.call.issues.setLabels({ id: parent.row.id, labels: ['ui'] })
    const { row } = await h.start({
      instructions: 'One part.',
      baseBranch: 'release/2',
      priority: 0,
      labels: ['ui'],
      parent: parent.data.task,
    })
    expect(row).toMatchObject({ parentId: parent.row.id, parentBranch: 'release/2', priority: 0 })
    expect(await h.store.issues.getIssueLabels(row.id)).toEqual(['ui'])
    const unknown = await h.refused({ instructions: 'x', labels: ['nope'] })
    expect(unknown).toMatch(/no label "nope"\. It has "ui"/)
    expect(unknown).not.toContain('--create-label')
    expect(await h.refused({ instructions: 'x', parent: 'APP-999' })).toMatch(/APP-999/)
  })
})

describe('a name that does not fit is refused before anything is filed', () => {
  it('says what fits', async () => {
    const h = await setup()
    expect(await h.refused({ machine: 'toaster' })).toBe(
      'no machine "toaster" is available to this Podium member; there is "Fixture machine", "Robins MacBook"',
    )
    // Another member's machine is not one, and its existence is not told apart.
    expect(await h.refused({ machine: 'Secret box' })).toMatch(/^no machine "Secret box"/)
    expect(await h.refused({ machine: THEIRS })).toMatch(/^no machine/)
    expect(await h.refused({ model: 'Claude', agent: 'claude' })).toMatch(
      /^more than one Claude Code model fits "Claude": "Opus 5.6", "Fable 5.2", "Haiku 5.5"$/,
    )
    expect(await h.refused({ model: 'GPT Astra' })).toBe(
      'no model "GPT Astra" on "Fixture machine"; it is on "Robins MacBook": pass that as machine',
    )
    expect(await h.refused({ model: 'Llama' })).toMatch(/^no model "Llama".*"Opus 5.6"/)
    expect(await h.refused({ model: 'Opus', effort: 'banana' })).toMatch(
      /^no effort level "banana".*"low", "medium", "high", "xhigh", "max"$/,
    )
    expect(await h.refused({ model: 'Haiku', effort: 'high' })).toMatch(/no effort levels/)
    expect(await h.refused({ agent: 'Skynet' })).toMatch(/^no agent "Skynet"/)
    expect(await h.refused({ profile: 'none-such' })).toMatch(/^no agent profile "none-such"/)
  })
})

describe('the choices are part of the request', () => {
  it('the same words are one task; another model is another task', async () => {
    const h = await setup()
    const first = await h.start({ model: 'Opus' })
    const again = await h.start({ model: 'opus 5.6' })
    expect(again.row.id).toBe(first.row.id)
    const [a, b] = await Promise.all([h.start({ model: 'Fable' }), h.start({ model: 'Fable' })])
    expect(a.data.task).toBe(b.data.task)
    expect(a.data.task).not.toBe(first.data.task)
    const plain = await h.start()
    const mac = await h.start({ machine: 'Robins MacBook' })
    expect(new Set([first, a, plain, mac].map((t) => t.data.task)).size).toBe(4)
  })

  it('a requestId with other arguments is refused; the same ones answer the first task', async () => {
    const h = await setup()
    const args = { requestId: 'r-1', model: 'Opus' }
    const first = await h.start(args)
    expect(first.data.asked).toEqual({ model: 'Opus' })
    expect((await h.start(args)).data.task).toBe(first.data.task)
    // The task the first call filed stays the only one.
    for (const other of [{ model: 'Fable' }, { machine: 'Mac' }, { instructions: 'Else.' }]) {
      expect(await h.refused({ ...args, ...other })).toBe(
        `requestId "r-1" already started ${first.data.task} with other arguments; use a new requestId for another task`,
      )
    }
  })
})

describe('starting a task that is already filed', () => {
  const file = async (h: Awaited<ReturnType<typeof setup>>, defaultModel?: string) => {
    const filed = await h.o.call.issues.create({
      repoPath: '/home/robin/app',
      title: 'Filed by the person',
      brief: 'Do it.',
      startNow: false,
      ...(defaultModel ? { defaultAgent: 'claude-code', defaultModel } : {}),
    })
    return filed.id
  }
  const startFiled = async (h: Awaited<ReturnType<typeof setup>>, args: object) =>
    (await h.call('start_task', { ...args })).data

  it('runs what the task holds, or what was named; a repeat is harmless', async () => {
    const h = await setup()
    const id = await file(h, 'claude-opus-5-5')
    const held = await startFiled(h, { task: id })
    expect(held.runsWith).toMatchObject({ model: 'claude-opus-5-5', machine: 'Fixture machine' })
    const session = await h.store.sessions.getSession(await h.running(id))
    expect(session).toMatchObject({ model: 'claude-opus-5-5', issueId: id })
    expect(['starting', 'ready']).toContain((await startFiled(h, { task: id })).agentState)
    expect(
      await h.refused({ task: id, repo: undefined, instructions: undefined, model: 'Fable' }),
    ).toMatch(/already has an agent.*continue_task/)
    expect(await h.refused({ task: id })).toBe(
      'task starts one that is filed; leave out repo, instructions',
    )

    const other = await file(h, 'claude-opus-5-5')
    const mac = await startFiled(h, { task: other, model: 'Fable', machine: 'Mac' })
    expect(mac).toMatchObject({
      agentState: 'queued',
      runsWith: { model: 'claude-fable-5-2', machine: 'Robins MacBook', machineOnline: false },
    })
    expect(await h.store.issues.getIssue(other)).toMatchObject({ machineId: MAC })
  })
})

describe('a start that fails', () => {
  it('says why instead of "starting", with the machine’s name and no path', async () => {
    const h = await setup()
    // Codex is on the Mac, but the Mac never reported a terminal driver for it.
    const { data, text } = await h.start({ agent: 'Codex', machine: 'Mac' })
    expect(data).toMatchObject({
      agentState: 'failed',
      failure: 'machine Robins MacBook has no advertised terminal runtime driver for codex',
    })
    expect(text).toContain('its agent did not start')
    expect(data.runsWith.signedIn).toBe(false)
    expect(text).toContain('Codex is signed out on "Robins MacBook"')
    expect(`${text}${JSON.stringify(data)}`).not.toMatch(/\/Users\/|m-mac/)
  })
})
