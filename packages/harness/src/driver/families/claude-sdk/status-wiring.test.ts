// Claude's own state from the engine's output to the daemon's owner of it, over the real session
// runtime and engine host, across daemon lives (POD-9459). The CLI is a fake whose output a host
// keeps, as podium-host does.

import type { AgentState, SessionId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMemoryBindingRecords,
  type MemoryBindingRecords,
} from '../../testing/binding-records.js'
import {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  serverFamilyLaunch,
  testEngineTerms,
  testHarnessContext,
} from '../../testing/index.js'
import type { EngineAttachment, EngineSpawnRequest } from '../engine-supervision.js'
import { type ClaudeEngineJournalEntry, createClaudeEngineHost } from './engine-host.js'
import { type ClaudeSdkSessionDeps, createClaudeSdkSessionRuntime } from './session.js'

const SESSION = 'chat-state' as SessionId
type Line = Record<string, unknown>

/** One `claude` under its host: it outlives every daemon, and the host keeps its output. */
function fakeClaude() {
  let output = Buffer.alloc(0)
  let begins = 0
  let attached: ((seq: bigint, data: Buffer) => void)[] = []
  let exits: ((code: number, signal: number) => void)[] = []
  const written: Line[] = []
  const claude = {
    alive: true,
    attaches: 0,
    env: undefined as Record<string, string> | undefined,
    written,
    says(...lines: Line[]) {
      const data = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
      const seq = BigInt(begins + output.length)
      output = Buffer.concat([output, data])
      for (const handler of [...attached]) handler(seq, data)
    },
    /** The host's buffer is full: it drops everything but the last line. */
    forget() {
      const last = output.lastIndexOf('\n', output.length - 2) + 1
      begins += last
      output = output.subarray(last)
    },
    exit(code: number, signal: number) {
      claude.alive = false
      for (const handler of [...exits]) handler(code, signal)
    },
    /** The daemon is killed: its connection is gone, and nothing says goodbye. */
    detach() {
      attached = []
      exits = []
    },
    attach(from: bigint | 'tail'): EngineAttachment {
      claude.attaches++
      const start = from === 'tail' ? begins + output.length : begins
      const replay = output.subarray(start - begins)
      let mine: ((seq: bigint, data: Buffer) => void)[] = []
      return {
        ready: Promise.resolve({
          lease: true,
          childPid: 7,
          seqHigh: BigInt(begins + output.length),
        }),
        connection: {
          onData(handler: (seq: bigint, data: Buffer) => void) {
            attached.push(handler)
            mine.push(handler)
            if (replay.length) queueMicrotask(() => handler(BigInt(start), replay))
            return () => {
              attached = attached.filter((other) => other !== handler)
            }
          },
          onExit(handler: (code: number, signal: number) => void) {
            exits.push(handler)
            return () => {
              exits = exits.filter((other) => other !== handler)
            }
          },
          signal() {},
          async write(data: Uint8Array) {
            for (const text of Buffer.from(data).toString().trim().split('\n')) {
              const line = JSON.parse(text)
              written.push(line)
              if (line.request?.subtype === 'initialize') {
                claude.says({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: line.request_id, response: {} },
                })
              }
              if (line.type === 'user') {
                claude.says(
                  says('running', new Date().toISOString()),
                  { type: 'command_lifecycle', command_uuid: line.uuid, state: 'queued' },
                  { type: 'command_lifecycle', command_uuid: line.uuid, state: 'started' },
                )
              }
            }
            return data.byteLength
          },
        },
        dispose() {
          attached = attached.filter((handler) => !mine.includes(handler))
          mine = []
        },
      } as unknown as EngineAttachment
    },
  }
  return claude
}
type FakeClaude = ReturnType<typeof fakeClaude>

const says = (state: string, written_at = new Date().toISOString()): Line => ({
  type: 'system',
  subtype: 'session_state_changed',
  state,
  written_at,
})
const lists = (...types: string[]): Line => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: types.map((task_type, i) => ({ task_id: `t${i}`, task_type })),
  written_at: new Date().toISOString(),
})
const result: Line = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  terminal_reason: 'completed',
  result: 'ok',
}

const words = (states: readonly AgentState[]) =>
  states.map(({ state, outcome, waitingOn, need, error }) =>
    [
      state,
      outcome,
      need && `${need.kind}${need.summary ? ` ${need.summary}` : ''}`,
      error?.class,
      waitingOn && `+${waitingOn.agents}/${waitingOn.commands}`,
    ]
      .filter(Boolean)
      .join(' '),
  )

/** What outlives a daemon: the engine, the binding journal and the saved state. */
function machine(claude: FakeClaude = fakeClaude()) {
  const journal: MemoryBindingRecords<ClaudeEngineJournalEntry> = createMemoryBindingRecords()
  return { claude, journal, saved: undefined as AgentState | undefined }
}

const lives: { dispose(): void }[] = []
afterEach(() => {
  for (const life of lives.splice(0)) life.dispose()
})

function daemon(
  world: ReturnType<typeof machine>,
  ports: Pick<ClaudeSdkSessionDeps, 'askUserGate'> = {},
) {
  const { claude, journal } = world
  const reports: AgentState[] = []
  const frames: Parameters<ClaudeSdkSessionDeps['send']>[0][] = []
  const detail = { tool: vi.fn(), finished: vi.fn(), replace: vi.fn(), clear: vi.fn() }
  let spawns = 0
  const engine = createClaudeEngineHost({
    facts: {
      harnessKind: 'claude-code',
      command: 'claude',
      stripEnv: [],
      scopeToken: 'cl',
      journalNamespace: 'claude-engines',
      attachKind: 'claude-code',
    },
    supervision: { scopeUnitFor: () => undefined },
    engines: {
      async startEngine(req: EngineSpawnRequest) {
        spawns++
        claude.env = { ...req.env }
        return { attachment: claude.attach('tail') }
      },
      reattachEngine: async ({ fromSeq }) => ({ attachment: claude.attach(fromSeq) }),
      engineAlive: async () => claude.alive && journal.recorded(SESSION) !== undefined,
      destroyEngine: async () => {},
      bound: journal.bound,
      released: journal.released,
      recorded: journal.recorded,
    },
    buildEnv: ({ sessionEnv }) => ({ ...(sessionEnv ?? {}) }),
    gracefulExitMs: 50,
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'claude-code' }),
  })
  const runtime = createClaudeSdkSessionRuntime({
    ...ports,
    stageAttachment: createMemoryAttachmentStager(),
    driverSlots: createMemoryDriverSlots(),
    send: (frame) => void frames.push(frame),
    emitBind: () => {},
    sessionReady: () => {},
    traceRuntimeEvent: () => {},
    startMailContinuation: () => () => {},
    facts: {
      harnessKind: 'claude-code',
      command: 'claude',
      stripEnv: [],
      scopeToken: 'cl',
      journalNamespace: 'claude-engines',
      attachKind: 'claude-code',
    },
    engine,
    agentDetail: () => detail,
    agentState: {
      read: () => world.saved,
      report(_, state) {
        world.saved = state
        reports.push(state)
      },
    },
    transcript: {
      readHistory: async () => ({ items: [], hasMore: false }),
      archiveTranscript: async () => {
        throw new Error('no file')
      },
      expectedPath: () => '/nonexistent/session.jsonl',
      readFileBytes: async () => new Uint8Array(),
    },
  })
  lives.push(runtime)
  return {
    runtime,
    detail,
    reports,
    words: () => words(reports),
    spawns: () => spawns,
    /** The requests a person was shown, by id. */
    cards: () =>
      frames.flatMap((f) => (f.type === 'runtimeInteractionAsked' ? [f.interaction.id] : [])),
    /** Those taken back without an answer. */
    expired: () =>
      frames.flatMap((f) =>
        f.type === 'runtimeEvent' && f.event.t === 'interaction' && f.event.ev.ev === 'expired'
          ? [f.event.ev.id]
          : [],
      ),
    /** How each request ended, in order. */
    ends: () =>
      frames.flatMap((f) =>
        f.type === 'runtimeEvent' && f.event.t === 'interaction' && f.event.ev.ev !== 'asked'
          ? [`${f.event.ev.ev} ${f.event.ev.id}`]
          : [],
      ),
    notes: () =>
      frames.flatMap((f) =>
        f.type === 'runtimeEvent' && f.event.t === 'item' && f.event.item.kind === 'complete'
          ? [f.event.item.item.text]
          : [],
      ),
    handle() {
      const handle = runtime.handleFor(SESSION)
      if (!handle) throw new Error('no chat')
      return handle
    },
    async start() {
      await runtime.launch(
        serverFamilyLaunch({
          harness: 'claude-code',
          driverId: 'claude-sdk',
          harnessContext: testHarnessContext({ kind: 'claude-code' }),
          sessionId: SESSION,
          cwd: '/project',
        }),
      )
    },
    async say(text: string) {
      const handle = runtime.handleFor(SESSION)
      if (!handle) throw new Error('no chat')
      return await handle.send({ id: text, text }, { origin: 'human', delivery: 'when-ready' })
    },
    /** The daemon is gone at once, as for a crash. */
    crash: () => claude.detach(),
    async adopt() {
      await runtime.adoptFromJournal(SESSION)
      await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0))
    },
  }
}

/** A chat whose turn is over while the command it started still runs. */
async function waitingChat() {
  const world = machine()
  const first = daemon(world)
  await first.start()
  await first.say('go')
  world.claude.says(lists('local_bash'), result, says('idle'))
  await vi.waitFor(() => expect(first.words().at(-1)).toBe('idle done +0/1'))
  // The turn has closed, too: the journal knows of none that is open.
  await vi.waitFor(() =>
    expect(world.journal.recorded(SESSION)?.stream).not.toHaveProperty('openTurn'),
  )
  return { world, first }
}

const asks = (request_id: string, tool_name = 'Bash', input: Line = { command: 'ls' }): Line => ({
  type: 'control_request',
  request_id,
  request: { subtype: 'can_use_tool', tool_name, input },
})
const aborted: Line = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  terminal_reason: 'aborted_tools',
  errors: ['[ede_diagnostic] stop_reason=tool_use'],
}
const interrupts = (claude: FakeClaude) =>
  claude.written.filter((line) => (line.request as Line | undefined)?.subtype === 'interrupt')

/** Stop, and Claude's answer to it. */
async function stop(life: ReturnType<typeof daemon>, claude: FakeClaude, ...then: Line[]) {
  const before = interrupts(claude).length
  const stopping = life.handle().interrupt()
  await vi.waitFor(() => expect(interrupts(claude)).toHaveLength(before + 1))
  const { request_id } = interrupts(claude).at(-1) ?? {}
  claude.says(
    { type: 'control_response', response: { subtype: 'success', request_id, response: {} } },
    ...then,
  )
  await stopping
}

/** A chat in which Claude went on by itself when its command ended. */
async function ownRun(...then: Line[]) {
  const { world, first } = await waitingChat()
  world.claude.says(lists(), says('running'), ...then)
  return { world, claude: world.claude, life: first }
}

describe('a run that Claude started itself', () => {
  it('ends with Stop, and the chat does not say that nothing ran', async () => {
    const { claude, life } = await ownRun()
    await stop(life, claude, aborted, says('idle'))
    expect(life.words().slice(-2)).toEqual(['working', 'idle interrupted'])
    expect(life.notes()).toEqual([])
    // Nothing runs any more: that is said, and nothing is sent.
    await life.handle().interrupt()
    await vi.waitFor(() => expect(life.notes()).toEqual([expect.stringMatching(/no turn was in/)]))
    expect(interrupts(claude)).toHaveLength(1)
  })

  it('says so when Claude refuses the Stop', async () => {
    const { claude, life } = await ownRun()
    const stopping = life.handle().interrupt()
    await vi.waitFor(() => expect(interrupts(claude)).toHaveLength(1))
    const { request_id } = interrupts(claude)[0] ?? {}
    claude.says({
      type: 'control_response',
      response: { subtype: 'error', request_id, error: 'not now.' },
    })
    await stopping
    await vi.waitFor(() => expect(life.notes()).toEqual([expect.stringMatching(/not now\./)]))
  })

  it.each([
    ['permission', asks('r1'), { decision: 'allow' }, { command: 'ls' }],
    [
      'plan',
      asks('r1', 'ExitPlanMode', { plan: 'write a.txt' }),
      { decision: 'allow' },
      { plan: 'write a.txt' },
    ],
    [
      'question',
      asks('r1', 'AskUserQuestion', {
        questions: [
          {
            question: 'Red or blue?',
            header: 'Color',
            multiSelect: false,
            options: [{ label: 'Red' }, { label: 'Blue' }],
          },
        ],
      }),
      { kind: 'question', selections: [{ optionIndices: [2] }] },
      { answers: { 'Red or blue?': 'Blue' } },
    ],
  ])('shows its %s once, and takes the answer', async (kind, request, answer, updatedInput) => {
    const { claude, life } = await ownRun(says('requires_action'), request)
    await vi.waitFor(() => expect(life.cards()).toEqual(['claude-ask-r1']))
    expect(life.words().at(-1)).toMatch(`blocked ${kind} `)
    expect(await life.handle().answer('claude-ask-r1', answer)).toEqual({ ok: true })
    expect(claude.written.at(-1)).toMatchObject({
      response: { request_id: 'r1', response: { behavior: 'allow', updatedInput } },
    })
    claude.says(says('running'), result, says('idle'))
    expect(life.words().slice(-2)).toEqual(['working', 'idle done'])
    // The next message goes in.
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
    expect(life.cards()).toHaveLength(1)
    expect(life.expired()).toEqual([])
  })

  it('takes its request back with Stop, and the chat goes on', async () => {
    const { claude, life } = await ownRun(says('requires_action'), asks('r1'))
    await vi.waitFor(() => expect(life.cards()).toHaveLength(1))
    await stop(life, claude, aborted, says('idle'))
    await vi.waitFor(() => expect(life.expired()).toEqual(['claude-ask-r1']))
    expect(life.words().at(-1)).toBe('idle interrupted')
    expect(await life.handle().interactions()).toEqual([])
    expect(await life.handle().answer('claude-ask-r1', { decision: 'allow' })).toMatchObject({
      ok: false,
    })
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
  })

  it('takes its request back when Claude dies', async () => {
    const { claude, life } = await ownRun(says('requires_action'), asks('r1'))
    await vi.waitFor(() => expect(life.cards()).toHaveLength(1))
    claude.exit(0, 9)
    await vi.waitFor(() => expect(life.expired()).toEqual(['claude-ask-r1']))
    expect(await life.handle().interactions()).toEqual([])
  })

  it('a message sent with "interrupt" while it asks ends it, and goes in once', async () => {
    const { claude, life } = await ownRun(says('requires_action'), asks('r1'))
    await vi.waitFor(() => expect(life.cards()).toHaveLength(1))
    const row = { id: 'm1', rowId: 'm1', deliveryRecovery: false, text: 'stop that' }
    await life.handle().send(row, { origin: 'human', delivery: 'interrupt' })
    await vi.waitFor(() => expect(interrupts(claude)).toHaveLength(1))
    const { request_id } = interrupts(claude)[0] ?? {}
    claude.says(
      { type: 'control_response', response: { subtype: 'success', request_id, response: {} } },
      aborted,
      says('idle'),
    )
    await vi.waitFor(() => expect(users(claude)).toHaveLength(2))
    expect(users(claude)[1]).toMatchObject({ message: { content: [{ text: 'stop that' }] } })
  })

  it('a message during it: each request is shown once, before and after the run ends', async () => {
    const { claude, life } = await ownRun()
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
    claude.says(says('requires_action'), asks('r1'))
    await vi.waitFor(() => expect(life.cards()).toEqual(['claude-ask-r1']))
    expect(await life.handle().answer('claude-ask-r1', { decision: 'allow' })).toEqual({ ok: true })
    // The run ends, and Claude takes up the message.
    claude.says(says('running'), result, says('requires_action'), asks('r2'))
    await vi.waitFor(() => expect(life.cards()).toEqual(['claude-ask-r1', 'claude-ask-r2']))
    expect(await life.handle().answer('claude-ask-r2', { decision: 'allow' })).toEqual({ ok: true })
    expect(claude.written.at(-1)).toMatchObject({ response: { request_id: 'r2' } })
    expect(claude.written.filter((line) => line.type === 'user')).toHaveLength(2)
  })

  it.each([
    'before the daemon was gone',
    'while no daemon ran',
  ])('has its card after a restart when it asked %s', async (when) => {
    const { world, claude, life } = await ownRun()
    const request = [says('requires_action'), asks('r1')]
    if (when !== 'while no daemon ran') {
      claude.says(...request)
      await vi.waitFor(() => expect(life.cards()).toHaveLength(1))
    }
    life.crash()
    if (when === 'while no daemon ran') claude.says(...request)
    const second = daemon(world)
    await second.adopt()
    await vi.waitFor(() => expect(second.cards()).toEqual(['claude-ask-r1']))
    expect(second.words().at(-1)).toBe('blocked permission Bash')
    expect(await second.handle().answer('claude-ask-r1', { decision: 'allow' })).toEqual({
      ok: true,
    })
    expect(claude.written.at(-1)).toMatchObject({ response: { request_id: 'r1' } })
    expect(second.cards()).toHaveLength(1)
  })

  it('has its card after a restart when our turn ended meanwhile, too', async () => {
    const world = machine()
    const first = daemon(world)
    await first.start()
    await first.say('go')
    first.crash()
    world.claude.says(result, says('idle'), says('running'), says('requires_action'), asks('r1'))
    const second = daemon(world)
    await second.adopt()
    await vi.waitFor(() => expect(second.cards()).toEqual(['claude-ask-r1']))
    expect(await second.handle().answer('claude-ask-r1', { decision: 'allow' })).toEqual({
      ok: true,
    })
    expect(world.claude.written.at(-1)).toMatchObject({ response: { request_id: 'r1' } })
  })

  it('shows no request of a run that is over after a restart', async () => {
    const { world, claude, life } = await ownRun(says('requires_action'), asks('r1'))
    life.crash()
    claude.says(aborted, says('idle'))
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['idle interrupted'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(second.cards()).toEqual([])
  })
})

/** A turn of ours in which Claude asks for a permission. */
async function askingTurn() {
  const world = machine()
  const life = daemon(world)
  await life.start()
  await life.say('go')
  world.claude.says(says('requires_action'), asks('r1'))
  await vi.waitFor(() => expect(life.cards()).toEqual(['claude-ask-r1']))
  return { claude: world.claude, life }
}
const turnOver = (life: ReturnType<typeof daemon>) =>
  vi.waitFor(async () => expect((await life.handle().state()).phase).toBe('idle'))
const users = (claude: FakeClaude) => claude.written.filter((line) => line.type === 'user')

describe('a request of our turn', () => {
  it('ends with Stop, and the next message is taken', async () => {
    const { claude, life } = await askingTurn()
    await stop(life, claude, aborted, says('idle'))
    await vi.waitFor(() => expect(life.ends()).toEqual(['expired claude-ask-r1']))
    expect(life.words().at(-1)).toBe('idle interrupted')
    expect(await life.handle().interactions()).toEqual([])
    await vi.waitFor(async () =>
      expect(await life.handle().state()).toMatchObject({ idle: { kind: 'interrupted' } }),
    )
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
  })

  it('ends when Claude dies', async () => {
    const { claude, life } = await askingTurn()
    claude.exit(0, 9)
    await vi.waitFor(() => expect(life.ends()).toEqual(['expired claude-ask-r1']))
    expect(await life.handle().interactions()).toEqual([])
  })

  it('is not ended by the idle of the run before it', async () => {
    const { claude, life } = await askingTurn()
    await stop(life, claude, aborted, says('idle'))
    await turnOver(life)
    // Another idle comes after the next message went out, and before Claude asks again.
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
    claude.says(says('idle', new Date(Date.now() - 1_000).toISOString()))
    claude.says(says('running'), says('requires_action'), asks('r2'))
    await vi.waitFor(() => expect(life.cards()).toEqual(['claude-ask-r1', 'claude-ask-r2']))
    expect(await life.handle().answer('claude-ask-r2', { decision: 'allow' })).toEqual({ ok: true })
    expect(claude.written.at(-1)).toMatchObject({ response: { request_id: 'r2' } })
    await vi.waitFor(() =>
      expect(life.ends()).toEqual(['expired claude-ask-r1', 'answered claude-ask-r2']),
    )
  })

  it('ends once when Claude turns idle while the answer is on its way', async () => {
    const { claude, life } = await askingTurn()
    const answering = life.handle().answer('claude-ask-r1', { decision: 'allow' })
    claude.says(result, says('idle'))
    expect(await answering).toEqual({ ok: true })
    await turnOver(life)
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
    expect(life.ends()).toEqual(['expired claude-ask-r1'])
  })

  it('lets a message that waited behind it go out once', async () => {
    const { claude, life } = await askingTurn()
    const row = { id: 'm1', rowId: 'm1', deliveryRecovery: false, text: 'after that' }
    await life.handle().send(row, { origin: 'human', delivery: 'when-ready' })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(users(claude)).toHaveLength(1)
    await stop(life, claude, aborted, says('idle'))
    await vi.waitFor(() => expect(users(claude)).toHaveLength(2))
    claude.says(result, says('idle'))
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(users(claude)).toHaveLength(2)
  })

  it('is not shown when the run ended before Podium knew whom to ask', async () => {
    const world = machine()
    let decide: (reason: string | null) => void = () => {}
    const askUserGate = () => new Promise<string | null>((resolve) => (decide = resolve))
    const life = daemon(world, { askUserGate })
    await life.start()
    await life.say('go')
    world.claude.says(says('requires_action'), asks('r1', 'AskUserQuestion', {}))
    await stop(life, world.claude, aborted, says('idle'))
    decide(null)
    await turnOver(life)
    expect(await life.say('next')).toMatchObject({ outcome: 'accepted' })
    expect(life.cards()).toEqual([])
    expect(await life.handle().interactions()).toEqual([])
  })
})

describe('the state of a chat', () => {
  it('sends SDK tools and non-ambient task titles to live detail only', async () => {
    const world = machine()
    const life = daemon(world)
    await life.start()
    await life.say('go')
    const input = { command: 'sleep 17' }
    world.claude.says({
      type: 'assistant',
      message: { id: 'm', content: [{ type: 'tool_use', id: 'call', name: 'Bash', input }] },
    })
    expect(life.detail.tool).toHaveBeenCalledWith('call', 'Bash', input)
    world.claude.says(
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: '' }] },
      },
      {
        ...lists(),
        tasks: [
          { task_id: 'a', task_type: 'local_bash', description: 'Wait for deployment' },
          { task_id: 'b', task_type: 'remote_agent', description: 'Review tests' },
          { task_id: 'c', task_type: 'local_agent', ambient: true, description: 'Housekeeping' },
        ],
      },
      result,
      says('idle'),
    )
    expect(life.detail.finished).toHaveBeenCalledWith('call')
    expect(life.detail.replace).toHaveBeenCalledWith([
      { id: 'a', kind: 'command', title: 'Wait for deployment' },
      { id: 'b', kind: 'agent', title: 'Review tests' },
    ])
    expect(life.words().at(-1)).toBe('idle done +1/1')
    expect(JSON.stringify([life.reports, world.journal.recorded(SESSION)])).not.toMatch(
      /sleep 17|Wait for deployment|Review tests/,
    )
  })

  it('is what Claude says, from a turn over its command to the run Claude starts itself', async () => {
    const { world, first } = await waitingChat()
    expect(world.claude.env).toMatchObject({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' })
    world.claude.says(lists(), says('running'), result, says('idle'))
    expect(first.words()).toEqual([
      'working',
      'idle done +0/1',
      'idle done',
      'working',
      'idle done',
    ])
  })

  it('has the content of a request, and goes on once it is answered', async () => {
    const world = machine()
    const { claude } = world
    const life = daemon(world)
    await life.start()
    await life.say('go')
    claude.says(says('requires_action'), {
      type: 'control_request',
      request_id: 'r1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    })
    await vi.waitFor(() => expect(life.words().at(-1)).toBe('blocked permission Bash'))
    expect(life.reports.at(-1)?.need?.ask).toEqual({ toolName: 'Bash', detail: '{"command":"ls"}' })
    const handle = life.runtime.handleFor(SESSION)
    const [open] = (await handle?.interactions()) ?? []
    expect(await handle?.answer(open?.id ?? '', { decision: 'allow' })).toEqual({ ok: true })
    expect(claude.written.at(-1)).toMatchObject({ response: { request_id: 'r1' } })
    claude.says(says('running'), result, says('idle'))
    expect(life.words()).toEqual([
      'working',
      'blocked permission',
      'blocked permission Bash',
      'working',
      'idle done',
    ])
  })

  it('is an error when Claude dies in a turn', async () => {
    const world = machine()
    const life = daemon(world)
    await life.start()
    await life.say('go')
    world.claude.exit(0, 9)
    expect(life.words()).toEqual(['working', 'error host_death'])
  })

  it('is left to the turns when Claude does not report one', async () => {
    const world = machine()
    const life = daemon(world)
    await life.start()
    world.claude.says(lists('local_bash'), result)
    expect(life.reports).toEqual([])
    expect(world.journal.recorded(SESSION)?.stream?.status).toBeUndefined()
  })
})

describe('after a restart of the daemon', () => {
  it('is the same, and hears the command end although no message was sent', async () => {
    const { world, first } = await waitingChat()
    const before = first.reports.at(-1)
    first.crash()
    const second = daemon(world)
    await second.adopt()
    expect(second.reports).toEqual([before])
    world.claude.says(lists(), says('running'), result, says('idle'))
    expect(second.words()).toEqual(['idle done +0/1', 'idle done', 'working', 'idle done'])
    expect(second.spawns()).toBe(0)
  })

  it('is what Claude said while no daemon ran', async () => {
    const { world, first } = await waitingChat()
    first.crash()
    const at = new Date(Date.now() + 5_000).toISOString()
    const end = new Date(Date.now() + 9_000).toISOString()
    world.claude.says(
      { ...lists(), written_at: at },
      says('running', at),
      result,
      says('idle', end),
    )
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['idle done'])
    expect(second.reports[0]).toMatchObject({ turnStartedAt: at, turnFinishedAt: end })
  })

  it.each([
    'over',
    'still open in the journal',
  ])('answers what a run that Claude started meanwhile waits for (our turn %s)', async (turn) => {
    const { world, first } = await waitingChat()
    first.crash()
    const entry = world.journal.recorded(SESSION)
    if (turn !== 'over' && entry?.stream) {
      const openTurn = { line: '00000000-0000-4000-8000-0000000000cc' }
      world.journal.bound({ ...entry, stream: { ...entry.stream, openTurn } })
    }
    world.claude.says(lists(), says('running'), {
      type: 'control_request',
      request_id: 'hook-1',
      request: { subtype: 'hook_callback', callback_id: 'podium_boundary_UserPromptSubmit' },
    })
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['working'])
    // Before the new handshake, on which Claude would drop the run.
    expect(world.claude.written.slice(-2)).toMatchObject([
      { type: 'control_response', response: { request_id: 'hook-1' } },
      { type: 'control_request', request: { subtype: 'initialize' } },
    ])
  })

  it('is unknown when the buffer has lost that, until Claude speaks again', async () => {
    const { world, first } = await waitingChat()
    first.crash()
    const other = { type: 'assistant', message: { content: [] } }
    world.claude.says(other, other)
    world.claude.forget()
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['unknown'])
    world.claude.says(says('running'))
    expect(second.words()).toEqual(['unknown', 'working'])
  })

  it('is the same when the buffer lost only what the last daemon had handled', async () => {
    const { world, first } = await waitingChat()
    const before = first.reports.at(-1)
    first.crash()
    world.claude.forget()
    const second = daemon(world)
    await second.adopt()
    expect(second.reports).toEqual([before])
  })

  it('goes on in the turn that outlived the daemon', async () => {
    const world = machine()
    const first = daemon(world)
    await first.start()
    await first.say('go')
    world.claude.says(lists('local_agent'))
    first.crash()
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['working'])
    world.claude.says(result, says('idle'))
    expect(second.words()).toEqual(['working', 'idle done +1/0'])
  })

  it('waits for nothing any more when Claude ended meanwhile', async () => {
    const { world, first } = await waitingChat()
    first.crash()
    world.claude.alive = false
    const second = daemon(world)
    await second.adopt()
    expect(second.words()).toEqual(['idle done'])
  })

  it('a message sent at once goes to the engine that was attached', async () => {
    const { world, first } = await waitingChat()
    first.crash()
    const attaches = world.claude.attaches
    const second = daemon(world)
    const adopted = second.runtime.adoptFromJournal(SESSION)
    await adopted
    expect(await second.say('next')).toMatchObject({ outcome: 'accepted' })
    expect(world.claude.attaches).toBe(attaches + 1)
    expect(second.spawns()).toBe(0)
    await vi.waitFor(() => expect(second.words()).toEqual(['idle done +0/1', 'working']))
  })
})
