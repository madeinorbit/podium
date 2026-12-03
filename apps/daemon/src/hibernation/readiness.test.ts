/**
 * READY TO PARK and the activity clocks it reads (POD-7681; design D5, D6). Every condition of
 * `readiness.ts` is taken away once, and the activity clocks are read as the decider reads them.
 */
import { asSessionId, type SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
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
  } = {},
) {
  let now = 1_000_000
  const activity = new SessionActivity(() => now)
  const readiness = new ParkReadiness({
    agentKindOf: () => ('agentKind' in opts ? opts.agentKind : 'claude-code'),
    checkpointOf: () => ('checkpoint' in opts ? opts.checkpoint : checkpoint()),
    deliveriesInFlight: () => opts.inFlight ?? new Set(),
    lastActivityAt: (id: SessionId) => activity.lastActivityAt(id, 0),
    now: () => now,
  })
  return {
    activity,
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
    ready: () => readiness.ready([S]).has(S),
  }
}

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
    ['input', (a: SessionActivity) => a.input(S)],
    ['output', (a: SessionActivity) => a.output(S)],
    ['a start or wake', (a: SessionActivity) => a.started(S)],
    ['a state change', (a: SessionActivity) => a.stateChanged(S)],
  ])('%s after the first look starts over', (_name, act) => {
    const w = world()
    w.readiness.look(S, 'sig-1')
    w.tick()
    act(w.activity)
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
    w.activity.input(S)
    expect(w.ready()).toBe(false)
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
    ['idle', true],
    ['errored', true],
    ['ended', true],
    ['working', false],
    ['needs_user', false],
    ['unknown', false],
  ] as const)('phase %s: ready %s', (phase, expected) => {
    const w = world({ checkpoint: checkpoint({ turnState: { phase } }) })
    w.lookTwice()
    expect(w.ready()).toBe(expected)
  })

  it('is not ready while a subagent runs or the turn waits for one', () => {
    for (const turnState of [
      { nativeSubagentCount: 1 },
      { nativeSubagents: [{ id: 'sub-1' }] as never },
      { awaitingSubagents: true },
    ]) {
      const w = world({ checkpoint: checkpoint({ turnState }) })
      w.lookTwice()
      expect(w.ready()).toBe(false)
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
    const activity = new SessionActivity(() => now)
    // Nothing seen yet: every clock is the held row's lastActiveAt.
    expect(activity.facts(S, 1_000)).toMatchObject({
      lastInputAtMs: 1_000,
      lastOutputAtMs: 1_000,
      lastResumedAtMs: 1_000,
      lastActiveAtMs: 1_000,
    })
    activity.input(S)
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
    const activity = new SessionActivity(() => now)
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
    const activity = new SessionActivity(() => now)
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
