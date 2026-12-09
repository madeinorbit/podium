/**
 * THE PRODUCTION WIRING OF BOTH OUTBOUND TAPS (POD-2489).
 *
 * WHY THIS FILE EXISTS. POD-2489's adversarial review deleted the native-attach
 * tap from the daemon's outbound sink and watched all eight tests of
 * `control/session-native-client.test.ts` stay green — those tests call
 * `nativeClientStateObserved` directly, and nothing else reached the call site.
 * The same held for passing a wrong phase through it. The fix could have been
 * dead in the shipped daemon and no gate would have said so.
 *
 * So these tests drive REAL `DaemonMessage` frames through the real sink, with no
 * daemon boot: the sink's ports are thunks, and a fake context is all the second
 * tap needs.
 */

import { asSessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { memoryAgentStateOwner } from './agent-state/testing'
import { memoryMarkers, SessionAccessStore } from './control/access'
import type { DaemonContext } from './control/context'
import { createFrameSink } from './frame-sink'
import { testSessions } from './session/testing.js'

const SESSION = asSessionId('22222222-2222-4222-8222-222222222222')

let stateSeq = 0
const agentState = (phase: 'idle' | 'working', generation = 1): DaemonMessage =>
  ({
    type: 'runtimeEvent',
    sessionId: SESSION,
    event: {
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: { phase, since: '2026-08-20T00:00:00.000Z', nativeSubagentCount: 0 },
      },
      at: '2026-08-20T00:00:00.000Z',
      provenance: 'live',
      cursor: { segmentId: 'state', components: { seq: ++stateSeq } },
      observerGeneration: generation,
      turnEpoch: 0,
    },
  }) as DaemonMessage

function world() {
  const attach = vi.fn(async () => ({ reason: 'busy' }) as never)
  const handle = {
    binding: { family: 'server', driver: 'codex-app-server' },
    attach,
    lease: { release: vi.fn(async () => {}) },
  }
  const sessions = testSessions()
  // A session that already asked for Native and was refused: exactly the state
  // an `agentState` frame is supposed to act on.
  sessions.ensure(SESSION).nativeRequested = true
  sessions.get(SESSION)!.nativeRetryCount = 1
  const ctx = {
    sessions,
    clientTerminals: { close: vi.fn(async () => {}), resize: vi.fn(() => false) },
    agentRuntime: { handleFor: (id: string) => (id === SESSION ? handle : undefined) },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  const upstream = vi.fn()
  const observe = vi.fn()
  const state = memoryAgentStateOwner()
  const sink = createFrameSink({
    upstream,
    runtime: () => ({ observe }),
    context: () => ctx,
    agentState: () => state.owner,
  })
  return { sink, ctx, attach, upstream, observe, state }
}

/** The sink hands the reconcile off to a promise chain; let it drain. */
const settled = (ctx: DaemonContext) =>
  vi.waitFor(() => expect(ctx.sessions.get(SESSION)?.nativeTransition).toBeUndefined())

describe('the daemon outbound frame sink', () => {
  it('re-arms a refused native attach from a runtime state snapshot', async () => {
    const { sink, ctx, attach, upstream } = world()

    sink(agentState('idle'))
    await settled(ctx)

    // THE CALL SITE ITSELF, not the observer it calls: deleting the tap from the
    // sink reddens this, which is exactly what nothing did before.
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith({
      mode: 'takeover',
      holder: `podium-native:${SESSION}`,
    })
    // The state stays on the machine (POD-7682): folded and stored by the owner, never sent.
    expect(upstream).not.toHaveBeenCalled()
  })

  it('folds a state event into the stored state and reports the whole value, not the event', () => {
    const { sink, upstream, state } = world()

    sink(agentState('working'))

    expect(upstream).not.toHaveBeenCalled()
    expect(state.rows.get(SESSION)?.phase).toBe('working')
    expect(state.reports).toMatchObject([{ sessionId: SESSION, state: { phase: 'working' } }])
  })

  it('does not re-arm from a stale generation', async () => {
    const { sink, ctx, attach } = world()
    sink({
      type: 'runtimeEvent',
      sessionId: SESSION,
      event: { t: 'process', ev: { ev: 'adopted', bindingVersion: 2 }, observerGeneration: 2 },
    } as DaemonMessage)
    sink(agentState('idle', 1))
    await settled(ctx)
    expect(attach).not.toHaveBeenCalled()
    sink(agentState('idle', 2))
    await settled(ctx)
    expect(attach).toHaveBeenCalledTimes(1)
  })

  it('forwards the phase on the frame untranslated', async () => {
    const { sink, ctx, attach } = world()

    // `working` is the refusal restated, and the reconcile drops it. A sink that
    // invented a phase — or forwarded the wrong one — would attach here.
    sink(agentState('working'))
    await settled(ctx)

    expect(attach).not.toHaveBeenCalled()
    expect(ctx.sessions.get(SESSION)?.nativeRetryCount).toBe(1)
  })

  it('ignores non-state transcript frames', async () => {
    const { sink, ctx, attach, upstream } = world()

    sink({ type: 'transcriptDelta', sessionId: SESSION, items: [] } as unknown as DaemonMessage)
    await settled(ctx)

    expect(attach).not.toHaveBeenCalled()
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('stays fail-open before the context exists', () => {
    const upstream = vi.fn()
    const sink = createFrameSink({
      upstream,
      runtime: () => undefined,
      context: () => undefined,
      agentState: () => undefined,
    })

    // The bootstrap window: `send` is built before the context and the runtime.
    // A frame crossing it is not tapped and does not throw; a state event is never sent.
    expect(() => sink(agentState('idle'))).not.toThrow()
    expect(upstream).not.toHaveBeenCalled()
    expect(() =>
      sink({ type: 'agentContext', sessionId: SESSION, percent: 42 } as DaemonMessage),
    ).not.toThrow()
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('re-arms a needs_user refusal when the ask is answered', async () => {
    const { sink, ctx, attach } = world()

    // The natural move — open the TUI to answer the prompt — is the one codex
    // refuses, and no state frame ever announces the answer (POD-2494). The
    // causal stream carries it, so this is where that arm comes back to life.
    sink({
      type: 'runtimeEvent',
      sessionId: SESSION,
      event: { t: 'interaction', ev: { ev: 'answered', id: 'ask-1', answeredBy: 'human' } },
    } as unknown as DaemonMessage)
    await settled(ctx)

    expect(attach).toHaveBeenCalledTimes(1)
  })

  it('ignores an ask that only just opened', async () => {
    const { sink, ctx, attach } = world()

    // `asked` is the reason the attach was refused, not the reason to retry it.
    sink({
      type: 'runtimeEvent',
      sessionId: SESSION,
      event: { t: 'interaction', ev: { ev: 'asked', interaction: { id: 'ask-1' } } },
    } as unknown as DaemonMessage)
    await settled(ctx)

    expect(attach).not.toHaveBeenCalled()
  })

  /**
   * THE PROPERTY THE WHOLE SEAM RESTS ON, and the mutant that proves it needed a
   * test: hoisting `ports.context()` to a single read at build time leaves every
   * other test in this file green — while in the daemon it is fatal, because the
   * context is assigned hundreds of lines after the sink is built, so the read
   * would be `undefined` forever and the native tap dead in production. The
   * fail-open test above cannot catch it: it never lets a context appear.
   */
  it('reads its ports per frame, not once at build time', async () => {
    const { ctx, attach, state } = world()
    let context: DaemonContext | undefined
    const sink = createFrameSink({
      upstream: vi.fn(),
      runtime: () => undefined,
      context: () => context,
      agentState: () => state.owner,
    })

    sink(agentState('working'))
    await settled(ctx)
    expect(attach).not.toHaveBeenCalled()

    // The bootstrap closes its wiring cycle. A sink that captured `undefined`
    // stays deaf from here on.
    context = ctx
    sink(agentState('idle'))
    await settled(ctx)
    expect(attach).toHaveBeenCalledTimes(1)
  })

  it('re-arms off the coarse stream only', async () => {
    const { sink, ctx, attach } = world()

    // The fine stream is token deltas. Nothing carries an interaction there
    // today, and the re-arm should not start reading it if something ever does.
    sink({
      type: 'runtimeFineEvent',
      sessionId: SESSION,
      event: { t: 'interaction', ev: { ev: 'answered', id: 'ask-1', answeredBy: 'human' } },
    } as unknown as DaemonMessage)
    await settled(ctx)

    expect(attach).not.toHaveBeenCalled()
  })

  it('never feeds the driver its own output', () => {
    const { sink, observe, upstream } = world()

    sink({ type: 'runtimeEvent', sessionId: SESSION, event: {} } as unknown as DaemonMessage)
    sink({ type: 'runtimeFineEvent', sessionId: SESSION, event: {} } as unknown as DaemonMessage)
    const context = { type: 'agentContext', sessionId: SESSION, percent: 42 } as DaemonMessage
    sink(context)

    // The driver emits its own `runtimeEvent` frames THROUGH this sink, so
    // observing them here would be a loop. Everything else is fair game.
    expect(observe).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledWith(context)
    expect(upstream).toHaveBeenCalledTimes(3)
  })
})

it('publishes contract-owned identity only through the driver while leaving legacy receipts available', () => {
  const upstream = vi.fn()
  const observe = vi.fn(() => true)
  const sink = createFrameSink({
    upstream,
    runtime: () => ({ observe }),
    context: () => undefined,
    agentState: () => undefined,
  })
  const receipt: DaemonMessage = {
    type: 'sessionResumeRef',
    sessionId: SESSION,
    resume: { kind: 'codex-thread', value: 'exact-native' },
    confidence: 'exact',
    ackRequested: true,
  }
  sink(receipt)
  expect(observe).toHaveBeenCalledWith(receipt)
  expect(upstream).not.toHaveBeenCalled()
  observe.mockReturnValue(false)
  sink(receipt)
  expect(upstream).toHaveBeenCalledWith(receipt)
})

describe('proof-only transcript items (POD-4905)', () => {
  const item = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    role: 'user' as const,
    text: id,
    cursor: `cursor-${id}`,
    ...extra,
  })
  const queued = item('enqueue', { role: 'system', promptEntry: false, queued: true })
  function sink() {
    const upstream: DaemonMessage[] = []
    const observed: DaemonMessage[] = []
    const send = createFrameSink({
      upstream: (message) => upstream.push(message),
      runtime: () => ({ observe: (message) => void observed.push(message) }),
      context: () => undefined,
      agentState: () => undefined,
    })
    return { send, upstream, observed }
  }

  it('the terminal driver sees a queue record; the server never does', () => {
    const { send, upstream, observed } = sink()
    const delta = {
      type: 'transcriptDelta',
      sessionId: SESSION,
      items: [item('before'), queued, item('after')],
      tail: 'cursor-after',
    } as DaemonMessage
    send(delta)
    expect(observed).toEqual([delta])
    expect(upstream).toEqual([
      {
        type: 'transcriptDelta',
        sessionId: SESSION,
        items: [item('before'), item('after')],
        tail: 'cursor-after',
      },
    ])
  })

  it('a delta holding only queue records is not sent, and its tail never names one', () => {
    const { send, upstream } = sink()
    send({
      type: 'transcriptDelta',
      sessionId: SESSION,
      items: [queued],
      tail: 'cursor-enqueue',
    } as DaemonMessage)
    expect(upstream).toEqual([])
    send({
      type: 'transcriptDelta',
      sessionId: SESSION,
      items: [item('shown'), queued],
      tail: 'cursor-enqueue',
    } as DaemonMessage)
    expect(upstream).toEqual([
      { type: 'transcriptDelta', sessionId: SESSION, items: [item('shown')], tail: 'cursor-shown' },
    ])
  })

  it('a reset left empty by the strip is still sent: the store was replaced', () => {
    const { send, upstream } = sink()
    send({
      type: 'transcriptDelta',
      sessionId: SESSION,
      items: [queued],
      reset: true,
    } as DaemonMessage)
    expect(upstream).toEqual([
      { type: 'transcriptDelta', sessionId: SESSION, items: [], reset: true },
    ])
  })

  it('a delta with no queue record passes through untouched', () => {
    const { send, upstream } = sink()
    const delta = {
      type: 'transcriptDelta',
      sessionId: SESSION,
      items: [item('a')],
      tail: 'cursor-a',
    } as DaemonMessage
    send(delta)
    expect(upstream[0]).toBe(delta)
  })
})
