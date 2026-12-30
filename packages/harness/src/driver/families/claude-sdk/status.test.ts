import { readdirSync, readFileSync } from 'node:fs'
import type { AgentState } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { type ClaudeSdkStatusMemory, createClaudeSdkStatusReducer } from './status.js'

type Line = Record<string, unknown>
const fixtures = new URL('../../../adapters/claude-code/__fixtures__/status/', import.meta.url)

/** What Claude said, with the time it said it. The driver names the request a person answers. */
function recording(name: string): { at: string; line: Line }[] {
  const { entries } = JSON.parse(readFileSync(new URL(`${name}.json`, fixtures), 'utf8')) as {
    entries: { at: number; from: string; line: Line }[]
  }
  return entries
    .filter((entry) => entry.from === 'stream')
    .map(({ at, line: { written_at: _, ...line } }) => ({ at: time(at), line }))
}
const time = (ms: number) => new Date(ms).toISOString()

const working = { state: 'working' } as const
const done = { state: 'idle', outcome: 'done' } as const
const command = { agents: 0, commands: 1, timers: 0 }
const ask = {
  kind: 'permission',
  summary: 'Bash',
  ask: { toolName: 'Bash', detail: 'touch made.txt' },
} as const

function reading(state?: AgentState) {
  if (!state) return
  const { since: _, turnStartedAt, turnFinishedAt, workingMsTotal, ...value } = state
  return value
}

function play(lines: { at: string; line: Line }[], seed?: AgentState) {
  const reducer = createClaudeSdkStatusReducer(seed)
  const states: AgentState[] = []
  for (const { at, line } of lines) {
    const changed = [reducer.line(line, at)]
    if (line.type === 'control_request') changed.push(reducer.request(ask, at))
    states.push(...changed.filter((state) => state !== undefined))
  }
  return { reducer, states, readings: states.map(reading) }
}

const says = (state: string, at: number): Line => ({
  type: 'system',
  subtype: 'session_state_changed',
  state,
  written_at: time(at),
})
const lists = (at: number, ...tasks: Line[]): Line => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks,
  written_at: time(at),
})
const bash: Line = { task_id: 'b1', task_type: 'local_bash' }
const ends = (over: Line = {}): Line => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  terminal_reason: 'completed',
  result: 'ok',
  ...over,
})
const run = (...lines: Line[]) => play(lines.map((line) => ({ at: time(9_999), line })))

describe('the recordings', () => {
  const expected: Record<string, ReturnType<typeof reading>[]> = {
    'sdk-plain-turn': [working, done],
    // The empty list comes 7 ms before Claude goes on by itself. The send gate holds that idle.
    'sdk-background-command': [working, { ...done, waitingOn: command }, done, working, done],
    'sdk-background-subagent': [working, done],
    'sdk-interrupt': [working, { state: 'idle', outcome: 'interrupted' }],
    'sdk-permission': [
      working,
      { state: 'blocked', need: { kind: 'permission' } },
      { state: 'blocked', need: ask },
      working,
      done,
    ],
  }

  it('are all covered', () => {
    const names = readdirSync(fixtures).filter((name) => name.startsWith('sdk-'))
    expect(names.map((name) => name.slice(0, -5)).sort()).toEqual(Object.keys(expected).sort())
  })

  for (const [name, states] of Object.entries(expected)) {
    it(`${name} gives the states Claude was in`, () => {
      expect(play(recording(name)).readings).toEqual(states)
    })
  }

  it('name each turn and when it finished, also the one Claude starts itself', () => {
    const { states } = play(recording('sdk-background-command'))
    expect(states.map((state) => state.turnStartedAt)).toEqual(
      [449, 449, 449, 9367, 9367].map(time),
    )
    expect(states.map((state) => state.turnFinishedAt)).toEqual([
      undefined,
      time(4119),
      time(4119),
      time(4119),
      time(16466),
    ])
    expect(states.at(-1)?.workingMsTotal).toBe(4119 - 449 + 16466 - 9367)
  })

  it('an interrupted turn is not a finished one', () => {
    const { states } = play(recording('sdk-interrupt'))
    expect(states.at(-1)?.turnFinishedAt).toBeUndefined()
  })
})

describe('what is left when a turn ends', () => {
  it('counts subagents and the rest apart, without what Claude runs for itself', () => {
    const { readings } = run(
      says('running', 1),
      lists(
        2,
        bash,
        { task_type: 'local_agent' },
        { task_type: 'remote_agent' },
        { task_type: 'monitor' },
        { task_type: 'local_agent', ambient: true },
      ),
      ends(),
      says('idle', 3),
      lists(4, { task_type: 'local_bash', ambient: true }),
    )
    expect(readings).toEqual([
      working,
      { ...done, waitingOn: { agents: 2, commands: 2, timers: 0 } },
      done,
    ])
  })

  it('is still there after another turn, for which Claude does not repeat the list', () => {
    const { readings } = run(
      says('running', 1),
      lists(2, bash),
      ends(),
      says('idle', 3),
      says('running', 4),
      ends(),
      says('idle', 5),
    )
    const waiting = { ...done, waitingOn: command }
    expect(readings).toEqual([working, waiting, working, waiting])
  })
})

describe('how a turn ends', () => {
  it('is told by a result before or after the idle, and is over at the idle', () => {
    const before = run(says('running', 1_000), ends(), says('idle', 3_000))
    const after = run(says('running', 1_000), says('idle', 3_000), ends(), ends())
    expect(after.readings).toEqual([working, { state: 'idle' }, done])
    expect(after.states.at(-1)).toEqual(before.states.at(-1))
    expect(after.states.at(-1)).toMatchObject({
      since: time(3_000),
      turnFinishedAt: time(3_000),
      workingMsTotal: 2_000,
    })
  })

  it.each([
    [
      ends({ is_error: true, result: "You've hit your weekly limit" }),
      { class: 'usage_limit', retryable: false, detail: "You've hit your weekly limit" },
    ],
    [
      ends({ is_error: true, result: 'API Error: Overloaded', api_error_status: 529 }),
      { class: 'provider-error', retryable: true, detail: 'API Error: Overloaded' },
    ],
    [
      ends({ subtype: 'error_during_execution', is_error: true, errors: ['Please run /login'] }),
      {
        class: 'authentication',
        retryable: false,
        detail: 'claude turn failed: error_during_execution: ok · Please run /login',
      },
    ],
  ])('a failed result is an error with its class (%#)', (result, error) => {
    const { readings, states } = run(
      says('running', 1),
      result,
      says('idle', 2),
      says('running', 3),
    )
    expect(readings).toEqual([working, { state: 'error', error }, working])
    expect(states[1]?.turnFinishedAt).toBe(time(2))
  })

  it.each(['aborted_tools', 'aborted_streaming'])('%s is a stop, not an error', (reason) => {
    const { readings } = run(
      says('running', 1),
      ends({ subtype: 'error_during_execution', is_error: true, terminal_reason: reason }),
      says('idle', 2),
    )
    expect(readings).toEqual([working, { state: 'idle', outcome: 'interrupted' }])
  })

  // Recorded with 2.1.358: /compact and /context end with a result that counts no turn.
  it('a local command is no finished turn', () => {
    const { readings, states } = run(
      says('running', 1),
      ends(),
      says('idle', 2),
      says('running', 3),
      ends({ terminal_reason: undefined, num_turns: 0, result: '' }),
      says('idle', 4),
    )
    expect(readings).toEqual([working, done, working, { state: 'idle' }])
    expect(states.at(-1)?.turnFinishedAt).toBe(time(2))
  })
})

describe('lines that are not the session’s', () => {
  it('a subagent changes nothing', () => {
    const { reducer, readings } = run(says('running', 1), ends(), says('idle', 2))
    const own = { parent_tool_use_id: 'tool-1' }
    for (const line of [
      { ...ends(), ...own },
      { ...says('running', 3), ...own },
    ]) {
      expect(reducer.line(line, time(4))).toBeUndefined()
    }
    expect(readings).toEqual([working, done])
  })

  it('nothing is said before Claude says something', () => {
    expect(run(lists(1, bash), ends(), { type: 'system', subtype: 'init' }).states).toEqual([])
  })
})

describe('a request', () => {
  it('stays until Claude goes on, and is not taken into the next one', () => {
    const { reducer } = run(says('running', 1), says('requires_action', 2))
    expect(reading(reducer.request(ask, time(3)))).toEqual({ state: 'blocked', need: ask })
    expect(reducer.request(undefined, time(4))).toBeUndefined()
    expect(reading(reducer.line(says('running', 5), time(5)))).toEqual(working)
    expect(reading(reducer.line(says('requires_action', 6), time(6)))).toEqual({
      state: 'blocked',
      need: { kind: 'permission' },
    })
  })

  it('can be named before Claude says that it waits', () => {
    const { reducer } = run(says('running', 1))
    expect(reducer.request({ kind: 'plan', summary: 'ExitPlanMode' }, time(2))).toBeUndefined()
    expect(reading(reducer.line(says('requires_action', 3), time(3)))).toEqual({
      state: 'blocked',
      need: { kind: 'plan', summary: 'ExitPlanMode' },
    })
  })
})

describe('after a restart of the daemon', () => {
  const text = (...lines: Line[]) => lines.map((line) => JSON.stringify(line))
  /** The last life's state and memory, taken over as the journal keeps them. */
  function next(...lines: Line[]) {
    const { reducer, states } = run(...lines)
    const memory = JSON.parse(JSON.stringify(reducer.memory)) as ClaudeSdkStatusMemory
    return { last: states.at(-1), reducer: createClaudeSdkStatusReducer(states.at(-1), memory) }
  }
  const waiting = [says('running', 1), lists(2, bash), ends(), says('idle', 3)]

  it('nothing was said meanwhile: the same state', () => {
    for (const lines of [
      waiting,
      waiting.slice(0, 2),
      [says('running', 1), says('requires_action', 2)],
    ]) {
      const { last, reducer } = next(...lines)
      expect(reducer.restore([], [], time(99))).toEqual(last)
    }
  })

  it('goes on from what was said meanwhile, with its times', () => {
    const { reducer } = next(...waiting)
    const meanwhile = text(lists(5_000), says('running', 5_007), ends(), says('idle', 8_000))
    expect(reducer.restore(meanwhile, meanwhile, time(60_000))).toMatchObject({
      ...done,
      turnStartedAt: time(5_007),
      turnFinishedAt: time(8_000),
      workingMsTotal: 2 + 2_993,
    })
  })

  it('does not count twice what the last daemon had handled already', () => {
    const { last, reducer } = next(...waiting)
    const again = text(...waiting)
    expect(reducer.restore(again, again, time(99))).toEqual(last)
  })

  it('a gap larger than the buffer: the last messages in it decide', () => {
    const { reducer } = next(...waiting)
    const past = ['e":"cut in half"}', ...text(lists(50, bash, bash), ends(), says('idle', 60))]
    expect(reading(reducer.restore(past, undefined, time(99)))).toEqual({
      ...done,
      waitingOn: { agents: 0, commands: 2, timers: 0 },
    })
    const busy = next(...waiting).reducer.restore(text(says('running', 70)), undefined, time(99))
    expect(reading(busy)).toEqual(working)
  })

  it('a buffer that starts after them says nothing: unknown, until the next message', () => {
    const { reducer } = next(...waiting)
    expect(reducer.restore(text({ type: 'assistant' }), undefined, time(99))).toMatchObject({
      state: 'unknown',
      since: time(99),
    })
    expect(reading(reducer.line(says('running', 100), time(100)))).toEqual(working)
  })

  it('a rest without a list of what is left is unknown, too', () => {
    const { reducer } = next(...waiting)
    expect(reducer.restore(text(says('idle', 60)), undefined, time(99))?.state).toBe('unknown')
  })

  it('a Claude that never reported a state still does not', () => {
    const reducer = createClaudeSdkStatusReducer({ state: 'idle', since: time(1) })
    expect(reducer.restore(text(lists(2, bash), ends()), undefined, time(3))).toBeUndefined()
  })
})

describe('when Claude is gone', () => {
  const exit = { failure: 'the Claude model host process exited on 9 before the turn finished' }

  it('cuts a turn off with an error, or a stop, and leaves nothing running', () => {
    const busy = () => run(says('running', 1), lists(2, bash)).reducer
    expect(reading(busy().ended(exit, time(3)))).toEqual({
      state: 'error',
      error: { class: 'host_death', retryable: true, detail: exit.failure },
    })
    const stopped = { ...exit, interrupted: true }
    expect(reading(busy().ended(stopped, time(3)))).toEqual({
      state: 'idle',
      outcome: 'interrupted',
    })
    expect(reading(busy().ended({}, time(3)))).toEqual({ state: 'idle' })
  })

  it('takes its command with it, and leaves a finished turn finished', () => {
    const { reducer } = run(says('running', 1), lists(2, bash), ends(), says('idle', 3))
    expect(reading(reducer.ended(exit, time(4)))).toEqual(done)
  })

  it('a lost connection fails the turn, and otherwise nobody knows', () => {
    const lost = 'Podium lost its connection to Claude before the turn finished: gone'
    const busy = run(says('running', 1)).reducer
    expect(busy.lost(lost, time(2))?.state).toBe('error')
    const { reducer } = run(says('running', 1), lists(2, bash), ends(), says('idle', 3))
    expect(reading(reducer.lost(lost, time(4)))).toEqual({ state: 'unknown' })
    expect(reading(reducer.ended({}, time(5)))).toEqual({ state: 'idle' })
  })
})
