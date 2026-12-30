import { readdirSync, readFileSync } from 'node:fs'
import type { AgentState } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { createClaudeStatusReducer, type StatusRecord } from './status.js'

// The recorder is a Bun script outside this package. Read just its two terminal
// channels here. Keys, process exit and the SDK stream never reach the reducer.
type Entry =
  | { at: number; from: 'osc'; raw: string }
  | { at: number; from: 'hook'; payload: Record<string, unknown> }

const fixtures = new URL('./__fixtures__/status/', import.meta.url)
function recording(name: string): Entry[] {
  const { entries }: { entries: (Entry | { from: 'key' })[] } = JSON.parse(
    readFileSync(new URL(`${name}.json`, fixtures), 'utf8'),
  )
  return entries.filter((entry) => entry.from !== 'key')
}

function decode(raw: string): StatusRecord {
  const fields = Object.fromEntries(raw.split(':').map((field) => field.split(/=(.*)/)))
  for (const key of ['title', 'msg']) {
    if (fields[key]) fields[key] = Buffer.from(fields[key], 'base64').toString()
  }
  return { id: '', ...fields } as StatusRecord
}

function play(entries: Entry[], seed?: AgentState) {
  const reducer = createClaudeStatusReducer(seed)
  const changes: AgentState[] = []
  for (const entry of entries) {
    const at = new Date(entry.at).toISOString()
    const change =
      entry.from === 'osc' ? reducer.status(decode(entry.raw), at) : reducer.hook(entry.payload, at)
    if (change) changes.push(change)
  }
  return changes
}

type Reading = Pick<AgentState, 'state' | 'outcome' | 'waitingOn' | 'need' | 'error'>
function reading(state?: AgentState): Reading | undefined {
  if (!state) return
  const { turnStartedAt, turnFinishedAt, workingMsTotal, since, ...value } = state
  return value
}

const working = { state: 'working' } as const
const done = { state: 'idle', outcome: 'done' } as const
const permission = {
  state: 'blocked',
  need: {
    kind: 'permission',
    summary: 'Bash',
    ask: { toolName: 'Bash', detail: 'touch made.txt', canAlwaysAllow: true },
  },
} as const
const question: Reading = {
  state: 'blocked',
  need: {
    kind: 'question',
    summary: 'Red or blue?',
    interview: {
      questions: [
        {
          question: 'Red or blue?',
          header: 'Choice',
          multiSelect: false,
          options: [
            { label: 'Red', description: 'Choose red' },
            { label: 'Blue', description: 'Choose blue' },
          ],
        },
      ],
    },
  },
}
const planHook = recording('plan').find(
  (e) => e.from === 'hook' && e.payload.tool_name === 'ExitPlanMode',
)
if (planHook?.from !== 'hook') throw new Error('Missing plan hook')
const plan = {
  state: 'blocked',
  need: {
    kind: 'plan',
    summary: 'approve plan',
    ask: {
      toolName: 'ExitPlanMode',
      detail: (planHook.payload.tool_input as { plan: string }).plan,
    },
  },
} as const
const expected: Record<string, Reading[]> = {
  'trust-dialog': [
    { state: 'blocked', need: { kind: 'permission', summary: 'trust this folder' } },
    { state: 'idle' },
  ],
  'plain-turn': [working, done],
  'background-command': [
    working,
    { ...done, waitingOn: { agents: 0, commands: 1, timers: 0 } },
    working,
    done,
  ],
  'background-subagent': [
    working,
    { ...done, waitingOn: { agents: 1, commands: 0, timers: 0 } },
    working,
    done,
  ],
  'cancelled-subagent': [working, done],
  escape: [working, { state: 'idle', outcome: 'interrupted' }],
  permission: [working, permission, working, done],
  question: [working, question, working, done],
  plan: [working, plan],
  // Claude says `done` after the second turn, although the command of the first still runs.
  'message-waiting': [
    working,
    { ...done, waitingOn: { agents: 0, commands: 1, timers: 0 } },
    working,
    { ...done, waitingOn: { agents: 0, commands: 1, timers: 0 } },
    working,
    done,
  ],
  // A local command is no turn.
  rename: [working, done, working, { state: 'idle' }],
  // The recorder made a normal turn first, to give /compact something to compact.
  compaction: [working, done, working, { state: 'idle' }],
  kill: [working],
}

// Keep the order of each channel. Only reports within four seconds of one
// another can cross. Play the resulting orders in the recorded arrival slots.
function* orders(entries: Entry[]) {
  const hooks = entries.filter((e) => e.from === 'hook')
  const statuses = entries.filter((e) => e.from === 'osc')
  function* visit(h: number, s: number, order: Entry[]): Generator<Entry[]> {
    const slot = entries[order.length]
    if (!slot) {
      yield order
      return
    }
    const hook = hooks[h]
    const status = statuses[s]
    if (hook && (!status || hook.at - status.at <= 4000)) {
      yield* visit(h + 1, s, [...order, { ...hook, at: slot.at }])
    }
    if (status && (!hook || status.at - hook.at <= 4000)) {
      yield* visit(h, s + 1, [...order, { ...status, at: slot.at }])
    }
  }
  yield* visit(0, 0, [])
}

it('covers every terminal recording', () => {
  const names = readdirSync(fixtures)
    .filter((name) => name.endsWith('.json') && !name.startsWith('sdk-'))
    .map((name) => name.slice(0, -5))
  expect(names.sort()).toEqual(Object.keys(expected).sort())
})

for (const [name, states] of Object.entries(expected)) {
  describe(name, () => {
    const entries = recording(name)
    it('matches the recorded sequence, including request content and remaining work', () => {
      const changes = play(entries)
      // Only a late PermissionRequest fills an already reported block.
      // Verify the exact raw sequence too, including the provisional value.
      const bare = { state: 'blocked', need: { kind: 'permission' } }
      const raw = name === 'permission' ? [working, bare, permission, working, done] : states
      expect(changes.map(reading)).toEqual(raw)
      const completed = changes.filter((state, index) => state.since !== changes[index + 1]?.since)
      expect(completed.map(reading)).toEqual(states)
    })

    it('keeps the final state in every hook and status order within four seconds', () => {
      for (const order of orders(entries)) {
        expect(reading(play(order).at(-1)), order.map((e) => e.from).join(' ')).toEqual(
          states.at(-1),
        )
      }
    })

    for (const hook of entries) {
      if (hook.from !== 'hook') continue
      it(`keeps the final state without ${hook.payload.hook_event_name} at ${hook.at}`, () => {
        const rest = entries.filter((e) => e !== hook)
        expect(reading(play(rest).at(-1))).toEqual(states.at(-1))
      })
    }
  })
}

function hook(name: string, extra: Record<string, unknown> = {}) {
  return { hook_event_name: name, ...extra }
}

const root = { id: '', state: 'working' } as const
const child = { id: 'one', state: 'working' } as const
const stop = hook('Stop', { background_tasks: [{ id: child.id, type: 'shell' }] })

describe('the parent turn and its background work', () => {
  it('stays working without the first Stop until OSC itself reports done', () => {
    const entries = recording('background-command')
    const index = entries.findIndex(
      (e) => e.from === 'hook' && e.payload.hook_event_name === 'Stop',
    )
    expect(index).toBeGreaterThan(-1)
    entries.splice(index, 1)
    expect(play(entries).map(reading)).toEqual([working, done])
  })

  it('recovers a missing wake-up at a parent tool hook and ignores child turn hooks', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    reducer.status(child, '2')
    for (const event of ['Stop', 'StopFailure', 'Interrupt']) {
      expect(
        reducer.hook({ ...stop, hook_event_name: event, agent_id: child.id }, '3'),
      ).toBeUndefined()
    }
    expect(reducer.hook(stop, '4')?.waitingOn).toEqual({ agents: 0, commands: 1, timers: 0 })
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse']) {
      expect(reducer.hook(hook(event, { agent_id: child.id }), '5')).toBeUndefined()
    }
    expect(reading(reducer.hook(hook('PreToolUse'), '6'))).toEqual(working)
  })

  it('counts parent crons, adds OSC tasks and ignores the stale SubagentStop list after clear', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    expect(reducer.hook({ ...stop, session_crons: [{ id: 'cron' }] }, '2')?.waitingOn).toEqual({
      agents: 0,
      commands: 1,
      timers: 1,
    })
    reducer.hook(hook('SubagentStart', { agent_id: 'two' }), '3')
    expect(reducer.status({ ...child, id: 'two' }, '4')?.waitingOn).toEqual({
      agents: 1,
      commands: 1,
      timers: 1,
    })
    expect(reducer.status({ id: 'two', state: 'clear' }, '5')?.waitingOn).toEqual({
      agents: 0,
      commands: 1,
      timers: 1,
    })
    expect(
      reducer.hook(
        hook('SubagentStop', {
          agent_id: 'two',
          background_tasks: [{ id: 'two', type: 'subagent' }],
        }),
        '6',
      ),
    ).toBeUndefined()
    expect(reducer.status({ id: child.id, state: 'clear' }, '7')?.waitingOn).toEqual({
      agents: 0,
      commands: 0,
      timers: 1,
    })
  })

  it('does not re-add a cleared task from a late Stop', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    reducer.status(child, '2')
    reducer.status({ ...child, state: 'clear' }, '3')
    expect(reducer.hook(stop, '4')).toBeUndefined()
    expect(reading(reducer.status({ id: '', state: 'done' }, '5'))).toEqual(done)
  })

  it('restores a waiting command once and resumes on its clear', () => {
    const reducer = createClaudeStatusReducer({
      ...done,
      waitingOn: { agents: 0, commands: 1, timers: 0 },
      since: 'waiting',
      turnFinishedAt: 'waiting',
    })
    expect(reducer.status(root, '1')).toBeUndefined()
    expect(reducer.reported).toBe(true)
    expect(reducer.status(child, '2')).toBeUndefined()
    expect(reducer.status({ ...child, state: 'clear' }, '3')).toEqual({
      ...working,
      since: '3',
      turnStartedAt: '3',
      turnFinishedAt: 'waiting',
    })
  })

  it('drops seeded work that none of the first records names', () => {
    const reducer = createClaudeStatusReducer({
      ...done,
      waitingOn: { agents: 0, commands: 2, timers: 1 },
      since: 'waiting',
    })
    expect(reducer.status(root, '1')).toBeUndefined()
    expect(reducer.status(child, '2')).toBeUndefined()
    expect(reducer.caughtUp('3')?.waitingOn).toEqual({ agents: 0, commands: 1, timers: 1 })
    // A later snapshot names its work, so nothing of it can be dropped.
    reducer.hook(hook('Stop', { background_tasks: [{ id: 'two', type: 'shell' }] }), '4')
    expect(reducer.caughtUp('5')).toBeUndefined()
  })

  // The time of each finished turn, whatever single hook is lost.
  it.each([
    ['plain-turn', 1],
    ['rename', 1],
    ['compaction', 1],
    ['permission', 1],
    ['message-waiting', 3],
  ])('%s: finishes its turns once each, also without any one hook', (name, turns) => {
    const entries = recording(name)
    const finishes = (list: Entry[]) => [
      ...new Set(play(list).flatMap((state) => state.turnFinishedAt ?? [])),
    ]
    const all = finishes(entries)
    expect(all).toHaveLength(turns)
    for (const hook of entries) {
      if (hook.from !== 'hook') continue
      const rest = finishes(entries.filter((entry) => entry !== hook))
      // Without its Stop, a turn that leaves work ends only with the next one that has it.
      const kept = name === 'message-waiting' && hook.payload.hook_event_name === 'Stop'
      if (!kept) expect(rest, String(hook.payload.hook_event_name)).toHaveLength(turns)
      expect(Date.parse(rest.at(-1) ?? '')).toBeCloseTo(Date.parse(all.at(-1) ?? ''), -3)
    }
  })

  it('gives a turn whose hooks all come after its done the time of that done', () => {
    const at = (ms: number) => new Date(ms).toISOString()
    for (const late of [['UserPromptSubmit', 'Stop'], ['Stop'], ['UserPromptSubmit']]) {
      const reducer = createClaudeStatusReducer()
      reducer.status(root, at(1000))
      expect(reading(reducer.status({ id: '', state: 'done' }, at(2000)))).toEqual({
        state: 'idle',
      })
      const [first = '', ...rest] = late
      const end = { ...done, since: at(2000), turnStartedAt: at(1000), turnFinishedAt: at(2000) }
      expect(reducer.hook(hook(first), at(4000))).toEqual({ ...end, workingMsTotal: 1000 })
      for (const event of rest) expect(reducer.hook(hook(event), at(4100))).toBeUndefined()
      if (late.at(-1) !== 'Stop') continue
      // It proves nothing for the local command after it.
      reducer.status(root, at(9000))
      expect(reading(reducer.status({ id: '', state: 'done' }, at(9100)))).toEqual({
        state: 'idle',
      })
    }
  })

  it('keeps named work and timers after done until they end, and nothing after a clear', () => {
    const waiting = (commands: number, timers: number) => ({ agents: 0, commands, timers })
    const start = () => {
      const reducer = createClaudeStatusReducer()
      reducer.status(root, '1')
      reducer.status(child, '2')
      reducer.hook(hook('UserPromptSubmit'), '3')
      const background_tasks = [
        { id: child.id, type: 'shell' },
        { id: 'no-record', type: 'shell' },
      ]
      reducer.hook(hook('Stop', { background_tasks, session_crons: [{ id: 'cron' }] }), '4')
      expect(reducer.status({ id: '', state: 'done' }, '5')?.waitingOn).toEqual(waiting(1, 1))
      return reducer
    }
    const reducer = start()
    expect(reducer.status({ ...child, state: 'clear' }, '6')?.waitingOn).toEqual(waiting(0, 1))
    reducer.status(root, '7')
    reducer.hook(hook('UserPromptSubmit'), '8')
    reducer.hook(hook('Stop', { session_crons: [] }), '9')
    expect(reading(reducer.status({ id: '', state: 'done' }, '10'))).toEqual(done)
    expect(start().status({ id: '', state: 'clear' }, '6')).not.toHaveProperty('waitingOn')
  })

  it('restores the wait of a turn that is done, and drops what ended meanwhile', () => {
    const seed: AgentState = {
      ...done,
      waitingOn: { agents: 1, commands: 1, timers: 1 },
      since: 'waiting',
      turnFinishedAt: 'waiting',
    }
    const end = { id: '', state: 'done' } as const
    const same = createClaudeStatusReducer(seed)
    same.status(end, '1')
    same.status(child, '1')
    same.status({ ...child, id: 'two' }, '1')
    same.caughtUp('1')
    expect(same.hook(hook('SubagentStop', { agent_id: 'other' }), '2')).toBeUndefined()
    expect(same.status({ id: 'two', state: 'clear' }, '3')).toMatchObject({ since: 'waiting' })

    const gone = createClaudeStatusReducer(seed)
    gone.status(end, '1')
    expect(gone.caughtUp('1')).toEqual({
      ...seed,
      waitingOn: { agents: 0, commands: 0, timers: 1 },
    })
  })

  it('ends cancelled-subagent without waiting even if the final Stop is lost', () => {
    const events = recording('cancelled-subagent').filter(
      (e) => e.from !== 'hook' || e.payload.hook_event_name !== 'Stop',
    )
    expect(play(events).map(reading)).toEqual([working, done])
  })
})

describe('requests and failures', () => {
  it('leaves a tool prompt bare for the send gate when OSC beats every hook', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    const blocked = { id: '', state: 'blocked', kind: 'permission', msg: 'approve Bash' } as const
    expect(reducer.status(blocked, '2')?.need).toEqual({ kind: 'permission' })
    expect(reducer.hook(hook('UserPromptSubmit'), '3')).toBeUndefined()
    expect(reducer.hook(hook('PermissionRequest', { tool_name: 'Bash' }), '4')).toMatchObject({
      state: 'blocked',
      since: '2',
      need: { ask: { toolName: 'Bash' } },
    })
  })

  it.each(['before', 'after'])('interrupts a blocked request with Interrupt %s idle', (order) => {
    const reducer = createClaudeStatusReducer()
    const at = (ms: number) => new Date(ms).toISOString()
    reducer.status(root, at(1))
    reducer.status({ id: '', state: 'blocked', kind: 'question' }, at(2))
    if (order === 'before') expect(reducer.hook(hook('Interrupt'), at(3))).toBeUndefined()
    const idle = reducer.status({ id: '', state: 'idle' }, at(4))
    const result = order === 'before' ? idle : (reducer.hook(hook('Interrupt'), at(5)) ?? idle)
    expect(result).toEqual({
      state: 'idle',
      outcome: 'interrupted',
      since: at(4),
      turnStartedAt: at(1),
      workingMsTotal: 1,
    })
  })

  it.each(['permission', 'question', 'plan'])('joins %s content either side of blocked', (name) => {
    const entries = recording(name)
    const blocked = entries.find((e) => e.from === 'osc' && e.raw.startsWith('state=blocked'))
    const content = entries.find(
      (e) =>
        e.from === 'hook' &&
        (name === 'permission'
          ? e.payload.hook_event_name === 'PermissionRequest'
          : e.payload.hook_event_name === 'PreToolUse' &&
            ['AskUserQuestion', 'ExitPlanMode'].includes(String(e.payload.tool_name))),
    )
    if (blocked?.from !== 'osc' || content?.from !== 'hook') throw new Error('Missing request')
    const target = expected[name]?.[1]
    for (const [first, second] of [
      [blocked, content],
      [content, blocked],
    ] as const) {
      const changes = play([
        { ...first, at: 0 },
        { ...second, at: 4000 },
      ])
      expect(reading(changes.at(-1))).toEqual(target)
      expect(changes.at(-1)?.since).toEqual(new Date(first === blocked ? 0 : 4000).toISOString())
    }
  })

  it('keeps bounded plan markdown through a permission hook without the plan', () => {
    const reducer = createClaudeStatusReducer()
    const input = '# Proposal\n\n' + 'x'.repeat(5000)
    const tool = { tool_name: 'ExitPlanMode' }
    reducer.hook(hook('PreToolUse', { ...tool, tool_input: { plan: input } }), '1')
    reducer.hook(hook('PermissionRequest', tool), '2')
    const blocked = reducer.status(
      { id: '', state: 'blocked', kind: 'permission', msg: 'approve plan' },
      '3',
    )
    expect(blocked?.need?.ask?.detail).toBe(input.slice(0, 3999) + '…')
  })

  it('matches requests by child and kind, and drops answered content', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    const request = hook('PermissionRequest', { agent_id: 'one', tool_name: 'Write' })
    expect(reducer.hook(request, '2')).toBeUndefined()
    const blocked = { ...child, state: 'blocked', kind: 'permission' } as const
    expect(reducer.status({ ...blocked, id: 'other' }, '3')?.need?.ask).toBeUndefined()
    reducer.status({ id: 'other', state: 'clear' }, '4')
    expect(reducer.status(blocked, '5')?.need?.ask).toEqual({ toolName: 'Write' })
    expect(reading(reducer.status(child, '6'))).toEqual(working)
    expect(reducer.status(blocked, '7')?.need).toEqual({ kind: 'permission' })
    expect(reducer.status({ ...blocked, kind: 'auth', msg: 'sign in' }, '8')?.need).toEqual({
      kind: 'auth',
      summary: 'sign in',
    })
    expect(reducer.hook(request, '9')).toBeUndefined()
    expect(reading(reducer.status({ ...child, state: 'clear' }, '10'))).toEqual(working)
  })

  it('keeps restored permission content until the answer and never reuses it', () => {
    const reducer = createClaudeStatusReducer({
      ...permission,
      since: 'waiting',
      turnStartedAt: 'start',
    })
    const blocked = { id: '', state: 'blocked', kind: 'permission' } as const
    expect(reducer.status(blocked, '1')).toBeUndefined()
    expect(reading(reducer.status(root, '2'))).toEqual(working)
    expect(reducer.status(blocked, '3')?.need).toEqual({ kind: 'permission' })
  })

  it('uses StopFailure only to refine an OSC error', () => {
    const reducer = createClaudeStatusReducer()
    reducer.status(root, '1')
    expect(reducer.hook(hook('StopFailure', { error: 'rate_limit' }), '2')).toBeUndefined()
    expect(reducer.status({ id: '', state: 'error', msg: 'Try later' }, '3')).toMatchObject({
      state: 'error',
      error: { class: 'rate_limit', retryable: true, detail: 'Try later' },
      turnStartedAt: '1',
      turnFinishedAt: '3',
    })
  })
})

describe('only OSC reports state', () => {
  it('counts the plain turn from its OSC working and done reports', () => {
    const entries = recording('plain-turn')
    const [start, end] = entries.filter((entry) => entry.from === 'osc')
    if (!start || !end) throw new Error('Missing turn reports')
    expect(play(entries).at(-1)?.workingMsTotal).toBe(end.at - start.at)
  })

  it('uses the supplied times and waits for OSC even four seconds after a parent Stop', () => {
    const reducer = createClaudeStatusReducer()
    const start = '2026-01-01T00:00:00.000Z'
    const end = '2026-01-01T00:00:05.000Z'
    expect(reducer.status(root, start)).toEqual({ ...working, since: start, turnStartedAt: start })
    expect(reducer.hook(hook('Stop'), '2026-01-01T00:00:01.000Z')).toBeUndefined()
    expect(reducer.status({ id: '', state: 'done' }, end)).toEqual({
      ...done,
      since: end,
      turnStartedAt: start,
      turnFinishedAt: end,
      workingMsTotal: 5000,
    })
  })

  it('continues the working total from a restored seed across a repeated working report', () => {
    const since = '2026-01-01T00:00:00.000Z'
    const reducer = createClaudeStatusReducer({
      ...working,
      since,
      turnStartedAt: since,
      workingMsTotal: 750,
    })
    expect(reducer.status(root, '2026-01-01T00:00:01.000Z')).toBeUndefined()
    const idle = reducer.status({ id: '', state: 'done' }, '2026-01-01T00:00:02.500Z')
    expect(idle?.workingMsTotal).toBe(3250)
  })

  it('changes nothing for hooks alone, automatic compaction or equal reports', () => {
    const reducer = createClaudeStatusReducer()
    for (const event of ['PreCompact', 'PostCompact', 'UserPromptSubmit']) {
      expect(reducer.hook(hook(event, { trigger: 'manual' }), '0')).toBeUndefined()
    }
    expect(reducer.reported).toBe(false)
    expect(reading(reducer.status(root, '1'))).toEqual(working)
    expect(reducer.reported).toBe(true)
    for (const event of ['PreCompact', 'PostCompact']) {
      expect(reducer.hook(hook(event, { trigger: 'auto' }), '2')).toBeUndefined()
    }
    expect(reducer.status({ ...root }, '3')).toBeUndefined()
    expect(reducer.status({ ...root, msg: 'more detail' }, '4')).toBeUndefined()
    const end = { id: '', state: 'done' } as const
    expect(reducer.status(end, '5')).toMatchObject({ ...done, turnFinishedAt: '5' })
    expect(reducer.status({ ...end }, '6')).toBeUndefined()
  })

  it('keeps the previous finish through manual compaction, even with either hook missing', () => {
    for (const missing of [undefined, 'PreCompact', 'PostCompact']) {
      const events = recording('compaction').filter(
        (e) => e.from !== 'hook' || e.payload.hook_event_name !== missing,
      )
      const [, first, , last] = play(events)
      expect(first?.turnFinishedAt).toBeTruthy()
      expect(last?.turnFinishedAt).toBe(first?.turnFinishedAt)
      expect(last?.outcome).toBeUndefined()
    }
  })

  it('keeps the seed turn and previous finish across an interrupt', () => {
    const changes = play(recording('escape'), {
      state: 'working',
      since: 'started',
      turnStartedAt: 'started',
      turnFinishedAt: 'prior',
    })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      state: 'idle',
      outcome: 'interrupted',
      turnStartedAt: 'started',
      turnFinishedAt: 'prior',
    })
  })
})
