import { describe, expect, it } from 'vitest'
import { agentStateFromRuntime } from '../predicates/agent-state-from-runtime'
import { AgentState, agentStateAtStop, stillAtWork, turnOpen, withTurnTimes } from './agent-state'
import { AgentPhase, type AgentRuntimeState, IdleVerdict } from './session'

const start = '2026-12-01T10:00:00.000Z'
const since = '2026-12-01T10:01:00.000Z'
const later = '2026-12-01T10:02:00.000Z'
const need = {
  kind: 'permission',
  summary: 'Read file',
  ask: { toolName: 'Read', detail: 'notes.txt' },
} as const
const error = { class: 'rate_limit', retryable: true, detail: 'Try again later' }
const waitingOn = { agents: 2, commands: 0, timers: 0 }

describe('agentStateAtStop', () => {
  it('takes a stopped session from its final values, whatever its status', () => {
    const finalState = { state: 'blocked', since, need } as const
    for (const status of ['exited', 'hibernated', undefined])
      expect(agentStateAtStop({ status, finalState, finalTurnFinishedAt: start })).toEqual({
        ...finalState,
        turnFinishedAt: start,
      })
    expect(
      agentStateAtStop({ status: 'exited', finalState: { state: 'error', since, error } }),
    ).toEqual({ state: 'error', since, error })
  })
  it('reads a finished turn as Idle after it, and nothing else as nothing known', () => {
    expect(agentStateAtStop({ status: 'hibernated', finalTurnFinishedAt: since })).toEqual({
      state: 'idle',
      since,
      outcome: 'done',
      turnFinishedAt: since,
    })
    expect(agentStateAtStop({ status: 'exited' })).toBeUndefined()
  })
  it('says nothing of a running session: its final values are of the run before', () => {
    for (const status of ['live', 'starting'])
      expect(
        agentStateAtStop({
          status,
          finalState: { state: 'error', since },
          finalTurnFinishedAt: since,
        }),
      ).toBeUndefined()
  })
})

describe('AgentState', () => {
  it('keeps the complete state, request content and turn times, dropping runtime fields', () => {
    const timing = { since, turnStartedAt: start, turnFinishedAt: since, workingMsTotal: 0 }
    const interview = { questions: [{ question: 'Which?', options: [{ label: 'Red' }] }] }
    for (const value of [
      { state: 'working', since },
      { state: 'unknown', since },
      {
        state: 'idle',
        ...timing,
        outcome: 'done',
        waitingOn: { agents: 1, commands: 2, timers: 3 },
      },
      { state: 'idle', since, outcome: 'interrupted' },
      { state: 'error', since, error },
      { state: 'blocked', since, need },
      { state: 'blocked', since, need: { kind: 'question', interview } },
      { state: 'blocked', since, need: { kind: 'plan' } },
      { state: 'blocked', since, need: { kind: 'auth' } },
    ]) {
      expect(AgentState.parse({ ...value, phase: 'idle', nativeSubagentCount: 2 })).toStrictEqual(
        value,
      )
    }
  })

  it('refuses unknown states, request kinds, outcomes and invalid counts', () => {
    for (const value of [
      { state: 'compacting' },
      { state: 'blocked', need: { kind: 'approval' } },
      { state: 'idle', outcome: 'question' },
      { state: 'idle', waitingOn: { ...waitingOn, agents: -1 } },
      { state: 'idle', waitingOn: { ...waitingOn, commands: 0.5 } },
    ]) {
      expect(AgentState.safeParse({ ...value, since }).success).toBe(false)
    }
    expect(AgentState.safeParse({ state: 'idle' }).success).toBe(false)
  })
})

const runtime = { since, nativeSubagentCount: 0 }
const working: AgentState = { state: 'working', since: start, turnStartedAt: start }

describe('agentStateFromRuntime', () => {
  const phases = {
    working: { state: 'working', turnStartedAt: since },
    compacting: { state: 'working', turnStartedAt: since },
    needs_user: { state: 'blocked', turnStartedAt: since },
    idle: { state: 'idle', outcome: 'done' },
    errored: { state: 'error' },
    ended: { state: 'idle' },
    unknown: { state: 'unknown' },
  } satisfies Record<AgentPhase, Omit<AgentState, 'since'>>

  it.each(AgentPhase.options)('converts phase %s', (phase) => {
    expect(agentStateFromRuntime({ ...runtime, phase })).toStrictEqual({ ...phases[phase], since })
  })

  const verdicts = {
    approval: { state: 'blocked', need: { kind: 'plan', summary: 'Review' }, turnStartedAt: since },
    interrupted: { state: 'idle', outcome: 'interrupted' },
    question: { state: 'idle', outcome: 'done' },
    open_todos: { state: 'idle', outcome: 'done' },
    done: { state: 'idle', outcome: 'done' },
  } satisfies Record<IdleVerdict['kind'], Omit<AgentState, 'since'>>

  it('covers every runtime phase and idle verdict', () => {
    expect(Object.keys(phases).sort()).toEqual([...AgentPhase.options].sort())
    expect(Object.keys(verdicts).sort()).toEqual([...IdleVerdict.shape.kind.options].sort())
  })

  it.each(IdleVerdict.shape.kind.options)('converts idle verdict %s', (kind) => {
    const idle = { kind, summary: 'Review' }
    expect(agentStateFromRuntime({ ...runtime, phase: 'idle', idle })).toStrictEqual({
      ...verdicts[kind],
      since,
    })
  })

  it('keeps a named working turn and total without reporting its live subagents or source', () => {
    const state: AgentRuntimeState = {
      ...runtime,
      phase: 'working',
      turnStartedAt: start,
      workingMsTotal: 0,
      nativeSubagentCount: 1,
      nativeSubagents: [{ id: 'child' }],
      stateSource: 'hook',
    }
    expect(agentStateFromRuntime(state)).toStrictEqual({ ...working, since, workingMsTotal: 0 })
  })

  it.each([0, 1234])('preserves a supplied total of %i ms', (workingMsTotal) => {
    const idle = agentStateFromRuntime(
      { ...runtime, phase: 'idle', workingMsTotal },
      { ...working, workingMsTotal: 5000 },
    )
    expect(idle.workingMsTotal).toBe(workingMsTotal)
  })

  it('keeps the active turn working through compaction', () => {
    expect(
      agentStateFromRuntime(
        {
          ...runtime,
          phase: 'compacting',
          compactingFrom: { phase: 'working' },
        },
        working,
      ),
    ).toStrictEqual({ ...working, since })
  })

  it('keeps idle compaction idle without opening a turn', () => {
    expect(
      agentStateFromRuntime({
        ...runtime,
        phase: 'compacting',
        compactingFrom: { phase: 'idle' },
      }),
    ).toStrictEqual({ state: 'idle', since })
  })

  it('keeps a failure visible through compaction outside a turn', () => {
    expect(
      agentStateFromRuntime({
        ...runtime,
        phase: 'compacting',
        compactingFrom: { phase: 'errored', error },
      }),
    ).toStrictEqual({ state: 'error', since, error })
  })

  it('finishes the parent while subagents remain and keeps its finish when they settle', () => {
    const waiting = agentStateFromRuntime(
      {
        ...runtime,
        phase: 'working',
        awaitingSubagents: true,
        nativeSubagentCount: 2,
      },
      working,
    )
    expect(waiting).toStrictEqual({
      state: 'idle',
      since,
      outcome: 'done',
      waitingOn,
      turnStartedAt: start,
      turnFinishedAt: since,
      workingMsTotal: 60_000,
    })
    const settled = agentStateFromRuntime({ ...runtime, phase: 'idle', since: later }, waiting)
    expect(settled.turnFinishedAt).toBe(since)
    expect(settled.waitingOn).toBeUndefined()
    expect(settled.workingMsTotal).toBe(60_000)
  })

  it('preserves the subagent wait held in a compaction resume point', () => {
    const state = agentStateFromRuntime({
      ...runtime,
      phase: 'compacting',
      nativeSubagentCount: 2,
      compactingFrom: { phase: 'working', awaitingSubagents: true },
    })
    expect(state).toMatchObject({ state: 'idle', waitingOn })
  })

  it('keeps the request on needs_user and the error on a failed turn', () => {
    const blocked = agentStateFromRuntime({ ...runtime, phase: 'needs_user', need }, working)
    expect(blocked).toStrictEqual({
      state: 'blocked',
      since,
      need,
      turnStartedAt: start,
      workingMsTotal: 60_000,
    })
    expect(
      agentStateFromRuntime({ ...runtime, phase: 'errored', since: later, error }, blocked),
    ).toStrictEqual({
      state: 'error',
      since: later,
      error,
      turnStartedAt: start,
      turnFinishedAt: later,
      workingMsTotal: 60_000,
    })
  })
})

describe('withTurnTimes', () => {
  it('adds a completed working stretch once on becoming idle', () => {
    const idle = withTurnTimes(working, { state: 'idle', since, outcome: 'done' })
    expect(idle.workingMsTotal).toBe(60_000)
    expect(withTurnTimes(idle, { state: 'idle', since: later }).workingMsTotal).toBe(60_000)
  })

  it('adds both working stretches and excludes the blocked interval', () => {
    const blocked = withTurnTimes(working, { state: 'blocked', since, need })
    const resumed = withTurnTimes(blocked, { state: 'working', since: later })
    const idle = withTurnTimes(resumed, { state: 'idle', since: '2026-12-01T10:02:01.234Z' })
    expect(blocked.workingMsTotal).toBe(60_000)
    expect(resumed.workingMsTotal).toBe(60_000)
    expect(idle.workingMsTotal).toBe(61_234)
  })

  it('keeps the total unchanged while waiting for background work', () => {
    const waiting = withTurnTimes(working, {
      state: 'idle',
      since,
      waitingOn: { agents: 1, commands: 1, timers: 1 },
    })
    const resumed = withTurnTimes(waiting, { state: 'working', since: later })
    expect(resumed.workingMsTotal).toBe(60_000)
  })

  it('leaves the total absent while work is still in progress', () => {
    expect(withTurnTimes(undefined, working)).not.toHaveProperty('workingMsTotal')
    expect(withTurnTimes(working, { state: 'working', since })).not.toHaveProperty('workingMsTotal')
  })

  it.each([
    [start, start],
    [since, start],
    ['unreadable', since],
    [start, 'unreadable'],
  ])('adds nothing for an empty, reversed or unreadable stretch from %s to %s', (from, to) => {
    const prev = { ...working, since: from }
    const next = { state: 'idle', since: to } as const
    expect(withTurnTimes(prev, next)).not.toHaveProperty('workingMsTotal')
    expect(withTurnTimes({ ...prev, workingMsTotal: 250 }, next).workingMsTotal).toBe(250)
  })

  it.each(['working', 'blocked'] as const)('records completion or failure after %s', (state) => {
    const previous = { ...working, state }
    expect(withTurnTimes(previous, { state: 'idle', since, outcome: 'done' }).turnFinishedAt).toBe(
      since,
    )
    expect(withTurnTimes(previous, { state: 'error', since }).turnFinishedAt).toBe(since)
  })

  it('does not count an interruption, a process exit or a lost observation as a finish', () => {
    const interrupted: AgentState = { state: 'idle', since, outcome: 'interrupted' }
    expect(withTurnTimes(working, interrupted).turnFinishedAt).toBeUndefined()
    expect(withTurnTimes({ ...working, turnFinishedAt: start }, interrupted).turnFinishedAt).toBe(
      start,
    )
    expect(
      agentStateFromRuntime({ ...runtime, phase: 'ended' }, working).turnFinishedAt,
    ).toBeUndefined()
    expect(
      withTurnTimes({ state: 'unknown', since: start }, { state: 'error', since }).turnFinishedAt,
    ).toBeUndefined()
  })

  it('keeps the finish across repeated idle and the opening of the next turn', () => {
    const idle = withTurnTimes(working, { state: 'idle', since, outcome: 'done' })
    const repeated = withTurnTimes(idle, { state: 'idle', since: later, outcome: 'done' })
    expect(repeated.turnFinishedAt).toBe(since)
    expect(withTurnTimes(repeated, { state: 'working', since: later })).toMatchObject({
      turnStartedAt: later,
      turnFinishedAt: since,
    })
  })

  it('replaces the old turn name when work resumes during a subagent wait', () => {
    const waiting: AgentState = { state: 'idle', since, waitingOn, turnStartedAt: start }
    const resumed = agentStateFromRuntime(
      { ...runtime, phase: 'working', since: later, turnStartedAt: start },
      waiting,
    )
    expect(resumed.turnStartedAt).toBe(later)
    const blocked = agentStateFromRuntime(
      { ...runtime, phase: 'needs_user', since: later, turnStartedAt: start },
      resumed,
    )
    expect(blocked.turnStartedAt).toBe(later)
  })

  it('holds a turn name through a gap but names the first observed turn after initial unknown', () => {
    const gap = withTurnTimes(working, { state: 'unknown', since })
    const next: AgentState = { state: 'blocked', since: later }
    expect(withTurnTimes(gap, next).turnStartedAt).toBe(start)
    expect(withTurnTimes({ state: 'unknown', since }, next).turnStartedAt).toBe(later)
  })
})

describe('the end of the process', () => {
  const ended = { ...runtime, phase: 'ended', since: '2026-12-29T12:00:00.000Z' } as const

  it.each([
    { state: 'error', since, error, turnStartedAt: start, turnFinishedAt: since },
    { state: 'blocked', since, need: { kind: 'permission' }, turnStartedAt: start },
  ] satisfies AgentState[])('keeps $state whole until the next real state', (prev) => {
    const after = agentStateFromRuntime(ended, prev)
    expect(after).toStrictEqual(prev)
    const next = agentStateFromRuntime({ ...runtime, phase: 'working', since: later }, after)
    expect(next).toMatchObject({ state: 'working', since: later })
    expect(next).not.toHaveProperty('error')
    expect(next).not.toHaveProperty('need')
  })

  it('is idle without a finished turn after any other state', () => {
    const after = agentStateFromRuntime(ended, working)
    expect(after).toMatchObject({ state: 'idle', since: ended.since })
    expect(after.turnFinishedAt).toBeUndefined()
    expect(agentStateFromRuntime(ended)).toMatchObject({ state: 'idle' })
  })
})

describe('turnOpen and stillAtWork', () => {
  const answers = {
    working: [true, true],
    blocked: [true, false],
    unknown: [true, false],
    idle: [false, false],
    error: [false, false],
  } satisfies Record<AgentState['state'], [boolean, boolean]>

  it.each(AgentState.shape.state.options)('checks both predicates for %s', (state) => {
    const value = { state, since }
    expect([turnOpen(value), stillAtWork(value)]).toEqual(answers[state])
  })

  it('has no open turn before a report', () => {
    expect(turnOpen(undefined)).toBe(false)
  })

  it.each([
    'agents',
    'commands',
    'timers',
  ])('counts waiting %s as work outside the turn', (kind) => {
    const zero = { agents: 0, commands: 0, timers: 0 }
    const idle: AgentState = { state: 'idle', since, waitingOn: zero }
    expect(stillAtWork(idle)).toBe(false)
    const waiting = { ...idle, waitingOn: { ...zero, [kind]: 1 } }
    expect(stillAtWork(waiting)).toBe(true)
    expect(turnOpen(waiting)).toBe(false)
  })
})
