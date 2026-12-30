/**
 * READY TO PARK and the activity clocks it reads (POD-7681; design D5, D6). Every condition of
 * `readiness.ts` is taken away once, and the activity clocks are read as the decider reads them.
 */
import { type AgentState, asSessionId, type SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { createSessionActivityKeeper } from '../session-activity'
import { SessionActivity } from './activity'
import { ParkReadiness } from './readiness'

const S = asSessionId('ready-agent')

function checkpoint(
  overrides: {
    fence?: SessionObservationCheckpointV1['terminalFence']
    turnState?: Partial<SessionObservationCheckpointV1['turnState']>
  } = {},
): SessionObservationCheckpointV1 {
  const cursor = { segmentId: 'segment-1', offset: 10 } as never
  return {
    schemaVersion: 1,
    podiumSessionId: S,
    provider: 'claude-code',
    providerSessionId: 'provider-1',
    bindingVersion: 1,
    lifecycleObservationGeneration: 1,
    providerCursor: cursor,
    bootstrapCursor: null,
    lastAcceptedLiveCursor: cursor,
    turnEpoch: 1,
    providerTurnId: null,
    providerPromptId: null,
    turnState: {
      phase: 'idle',
      since: '2026-07-17T11:00:00.000Z',
      nativeSubagentCount: 0,
      ...overrides.turnState,
    } as SessionObservationCheckpointV1['turnState'],
    terminalFence:
      overrides.fence === undefined
        ? { turnEpoch: 1, providerCursor: cursor, verdict: 'done', transitionId: 't-1' }
        : overrides.fence,
    providerAt: null,
    acceptedAt: '2026-07-17T11:00:00.000Z',
    lastLiveReceiptAt: null,
    lastTransitionId: 't-1',
  }
}

function world(
  opts: {
    agentKind?: string | undefined
    checkpoint?: SessionObservationCheckpointV1 | null
    inFlight?: Set<string>
    /** The rows of the live delivery queue; absent: the session has no driver here. */
    held?: string[]
    protocol?: boolean
    reported?: Partial<AgentState>
  } = {},
) {
  let now = 1_000_000
  const keeper = createSessionActivityKeeper({ now: () => now })
  const activity = new SessionActivity(
    (id) => keeper.times(id),
    () => now,
  )
  const readiness = new ParkReadiness({
    agentKindOf: () => ('agentKind' in opts ? opts.agentKind : 'claude-code'),
    checkpointOf: () => ('checkpoint' in opts ? opts.checkpoint : checkpoint()),
    deliveriesInFlight: () => opts.inFlight ?? new Set(),
    heldDeliveries: () => opts.held,
    protocolDriven: () => opts.protocol ?? false,
    agentStateOf: () => ({ state: 'idle', since: '2026-07-17T11:00:00.000Z', ...opts.reported }),
    lastActivityAt: (id: SessionId) => activity.lastActivityAt(id, 0),
    now: () => now,
  })
  return {
    activity,
    keeper,
    readiness,
    tick: (ms = 1000) => {
      now += ms
    },
    /** Two looks with the same signature, a tick apart. */
    lookTwice: (signature = 'sig-1') => {
      readiness.look(S, signature)
      now += 1000
      readiness.look(S, signature)
      now += 1000
    },
    ready: (backstop = false) => readiness.ready([S], backstop).has(S),
  }
}

type World = ReturnType<typeof world>

describe('ready to park', () => {
  it('is ready once the observer looked twice at an idle fenced turn with nothing in between', () => {
    const w = world()
    expect(w.ready()).toBe(false)
    w.readiness.look(S, 'sig-1')
    expect(w.ready()).toBe(false)
    w.tick()
    w.readiness.look(S, 'sig-1')
    expect(w.ready()).toBe(true)
  })

  it('a different signature (a rebind, a new generation, a moved transcript) starts over', () => {
    const w = world()
    w.readiness.look(S, 'sig-1')
    w.tick()
    w.readiness.look(S, 'sig-2')
    expect(w.ready()).toBe(false)
    w.tick()
    w.readiness.look(S, 'sig-2')
    expect(w.ready()).toBe(true)
  })

  it.each([
    ['input', (w: World) => w.keeper.input(S, 'human')],
    ['output', (w: World) => w.keeper.output(S)],
    ['a start or wake', (w: World) => w.activity.started(S)],
    ['a state change', (w: World) => w.activity.stateChanged(S)],
  ])('%s after the first look starts over', (_name, act) => {
    const w = world()
    w.readiness.look(S, 'sig-1')
    w.tick()
    act(w)
    w.tick()
    w.readiness.look(S, 'sig-1')
    expect(w.ready()).toBe(false)
    w.tick()
    w.readiness.look(S, 'sig-1')
    expect(w.ready()).toBe(true)
  })

  it('activity after the second look takes readiness away', () => {
    const w = world()
    w.lookTwice()
    expect(w.ready()).toBe(true)
    w.keeper.input(S, 'human')
    expect(w.ready()).toBe(false)
  })

  it('a stored delivery without an outcome holds no session whose live queue is empty (POD-9322)', () => {
    const stale = world({ inFlight: new Set([S]), held: [] })
    stale.lookTwice()
    expect(stale.ready()).toBe(true)
    const waiting = world({ held: ['row-1'] })
    waiting.lookTwice()
    expect(waiting.ready()).toBe(false)
    const undriven = world({ inFlight: new Set([S]) })
    undriven.lookTwice()
    expect(undriven.ready()).toBe(false)
  })

  it('behind a protocol driver, the state it reports stands in for the observer (POD-9322)', () => {
    const none = { protocol: true, checkpoint: null, held: [] }
    expect(world({ ...none, reported: { state: 'idle' } }).ready()).toBe(true)
    for (const state of ['working', 'blocked', 'error', 'unknown'] as const) {
      expect(world({ ...none, reported: { state } }).ready()).toBe(false)
    }
    expect(world({ ...none, held: ['row-1'], reported: {} }).ready()).toBe(false)
  })

  it('is never ready for a shell or a harness with no observation provider', () => {
    for (const agentKind of ['shell', undefined]) {
      const w = world({ agentKind })
      w.lookTwice()
      expect(w.ready()).toBe(false)
    }
  })

  it('needs a stored checkpoint with a terminal fence that is not closing', () => {
    const noCheckpoint = world({ checkpoint: null })
    noCheckpoint.lookTwice()
    expect(noCheckpoint.ready()).toBe(false)

    const unfenced = world({ checkpoint: checkpoint({ fence: null }) })
    unfenced.lookTwice()
    expect(unfenced.ready()).toBe(false)

    const closing = world({
      checkpoint: checkpoint({
        fence: {
          turnEpoch: 1,
          providerCursor: { segmentId: 'segment-1', components: {} },
          verdict: 'done',
          transitionId: 't-1',
          closing: true,
        },
      }),
    })
    closing.lookTwice()
    expect(closing.ready()).toBe(false)
  })

  it.each([
    'working',
    'blocked',
    'error',
    'unknown',
  ] as const)('an idle checkpoint cannot authorize parking a %s agent, even at the backstop', (state) => {
    const w = world({ reported: { state } })
    w.lookTwice()
    expect(w.ready()).toBe(false)
    expect(w.ready(true)).toBe(false)
  })

  it('takes the work left from the owner, even when the checkpoint still names a subagent', () => {
    const w = world({
      checkpoint: checkpoint({
        turnState: { nativeSubagentCount: 1, awaitingSubagents: true },
      }),
      reported: { waitingOn: { commands: 0, agents: 0, timers: 0 } },
    })
    w.lookTwice()
    expect(w.ready()).toBe(true)
  })

  it.each([
    'agents',
    'commands',
    'timers',
  ] as const)('only the backstop can park a turn waiting on %s, for terminal and protocol drivers', (kind) => {
    const reported = { waitingOn: { commands: 0, agents: 0, timers: 0, [kind]: 1 } }
    for (const protocol of [false, true]) {
      const w = world({ protocol, reported })
      w.lookTwice()
      expect(w.ready()).toBe(false)
      expect(w.ready(true)).toBe(true)
      const delivering = world({ protocol, reported, held: ['queued'] })
      delivering.lookTwice()
      expect(delivering.ready(true)).toBe(false)
    }
  })

  it('a waiting parent still needs two stable looks at the backstop, even with an open fence', () => {
    const reported = { waitingOn: { commands: 0, agents: 1, timers: 0 } }
    const closed = checkpoint().terminalFence
    if (!closed) throw new Error('expected a fenced checkpoint')
    for (const fence of [null, { ...closed, closing: true }]) {
      const w = world({ reported, checkpoint: checkpoint({ fence }) })
      expect(w.ready(true)).toBe(false)
      w.lookTwice()
      expect(w.ready()).toBe(false)
      expect(w.ready(true)).toBe(true)
      w.keeper.input(S, 'human')
      expect(w.ready(true)).toBe(false)
    }
  })

  it('is not ready while a delivery waits to be typed or is being typed', () => {
    const w = world({ inFlight: new Set([S]) })
    w.lookTwice()
    expect(w.ready()).toBe(false)
  })

  it('forgets the looks of a session it no longer holds', () => {
    const w = world()
    w.lookTwice()
    w.readiness.retain(new Set())
    expect(w.ready()).toBe(false)
  })
})

describe('the activity clocks', () => {
  it('start at the held row after a restart, and move with what the daemon sees', () => {
    let now = 5_000
    const keeper = createSessionActivityKeeper({ now: () => now })
    const activity = new SessionActivity(
      (id) => keeper.times(id),
      () => now,
    )
    // Nothing seen yet: every clock is the held row's lastActiveAt.
    expect(activity.facts(S, 1_000)).toMatchObject({
      lastInputAtMs: 1_000,
      lastOutputAtMs: 1_000,
      lastResumedAtMs: 1_000,
      lastActiveAtMs: 1_000,
    })
    // The input and output clocks are the activity keeper's (POD-7679).
    keeper.input(S, 'human')
    now = 6_000
    activity.stateChanged(S)
    expect(activity.facts(S, 1_000)).toMatchObject({
      lastInputAtMs: 5_000,
      lastOutputAtMs: 1_000,
      lastActiveAtMs: 6_000,
    })
    expect(activity.lastActivityAt(S, 0)).toBe(6_000)
  })

  it('a warm window starts when native view goes away and ends when it comes back', () => {
    let now = 1_000
    const activity = new SessionActivity(undefined, () => now)
    activity.nativeView(S, true)
    expect(activity.facts(S, 0)).toMatchObject({ watched: true, lastUnwatchedAtMs: undefined })
    now = 2_000
    activity.nativeView(S, false)
    expect(activity.facts(S, 0)).toMatchObject({ watched: false, lastUnwatchedAtMs: 2_000 })
    activity.nativeView(S, true)
    expect(activity.facts(S, 0).lastUnwatchedAtMs).toBeUndefined()
  })

  it('the unheld clock starts only when the daemon saw a device let go', () => {
    let now = 1_000
    const activity = new SessionActivity(undefined, () => now)
    // Never seen held: absent, which disables the unheld grace.
    activity.held(S, false)
    expect(activity.facts(S, 0).lastHeldAtMs).toBeUndefined()
    activity.held(S, true)
    now = 3_000
    expect(activity.facts(S, 0).lastHeldAtMs).toBe(3_000)
    activity.held(S, false)
    now = 9_000
    expect(activity.facts(S, 0).lastHeldAtMs).toBe(3_000)
  })
})
