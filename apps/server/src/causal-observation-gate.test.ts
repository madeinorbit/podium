/**
 * THE SERVER STORES WHAT THE DAEMON REPORTS (POD-7682). The daemon works out each session's
 * agent state, runs the observers' acceptance check and moves a replaced provider session
 * itself; the server only stores the reports and runs the people-side reactions once.
 *
 * - `sessionAgentState`: a new state is stored and each reaction runs once; an equal one, or
 *   one for a session no longer running, changes nothing and is saved. Since POD-7725 one for a
 *   session on another machine is refused as not-yours.
 * - A backlog after time offline: the final state and every turn event, and no late
 *   notification for a "needs you" the final state no longer shows.
 * - `sessionObserverIdentity` (POD-7757): the lease learns the provider session of the current
 *   observer only; a report of an older generation, or of one not yet fenced, changes nothing.
 *   The server keeps no checkpoint and no terminal proof.
 * - `sessionProviderRebound`: applied in one transaction, refused without a change when
 *   another session owns the target, and rolled back when linking the conversation fails.
 *
 * These replace the cases of the server's former observation gate (`agentObservation`,
 * `agentObservationRebind` and their acks), whose acceptance check now runs on the daemon.
 */
import type { AgentRuntimeState, MachineId, SessionId } from '@podium/model'
import { agentStateOfSaved, asMachineId, savedOfAgentState } from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import type { ControlMessage, RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { agentStateNow, newForm } from './test-support/agent-state-body'
import { daemonObserver } from './test-support/daemon-observer'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportAnyToServer, reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { runStarted } from './test-support/session-run'

const at = (second: number) => `2026-07-18T12:00:${String(second).padStart(2, '0')}.000Z`
const runtime = (
  phase: AgentRuntimeState['phase'],
  second: number,
  extra: Partial<AgentRuntimeState> = {},
): AgentRuntimeState => ({
  phase,
  since: at(second),
  workingMsTotal: second * 1000,
  nativeSubagentCount: 0,
  ...extra,
})
const needsYou = (second: number) =>
  runtime('needs_user', second, { need: { kind: 'question', summary: 'Which file?' } })

/** The state the server saves of a report, as it reads it back. */
const stated = (old: AgentRuntimeState) => agentStateOfSaved(savedOfAgentState(newForm(old), at(0)))

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function harness() {
  const store: SessionStore = await openTestStore(':memory:')
  const ntfy = vi.fn()
  const reg = await SessionRegistry.create(store, { ntfy }, { instanceId: 'default' })
  registries.push(reg)
  const sent: ControlMessage[] = []
  await attachHostDaemon(reg, (msg) => sent.push(msg))
  const machineId = store.hostMachine!.id as MachineId
  const route = (message: unknown, from: MachineId = machineId) =>
    reg.gateway.routeDaemonFrame(from, message as never)
  const live = async (resume?: string) => {
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await route({
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    if (resume) {
      await route({
        type: 'sessionResumeRef',
        sessionId,
        resume: { kind: 'codex-thread', value: resume },
        confidence: 'exact',
      })
    }
    return sessionId
  }
  // POD-7725: a report is saved (resolves undefined) or refused (resolves the reason).
  const report = (sessionId: SessionId, state: AgentRuntimeState, from: MachineId = machineId) =>
    reportToServer(reg, from, 'sessionAgentState', { sessionId, state })
  const stored = async (sessionId: SessionId) => await agentStateNow(store, sessionId)
  const stateChanges: Array<{ sessionId: SessionId; prev?: string; next: string }> = []
  reg.bus.on('session.agentStateChanged', ({ sessionId, prev, next }) => {
    stateChanges.push({ sessionId, ...(prev ? { prev: prev.state } : {}), next: next.state })
  })
  const activity: SessionId[] = []
  reg.bus.on('issue.sessionDerived', (event) => {
    if (event.kind === 'activity') activity.push(event.sessionId)
  })
  return {
    reg,
    store,
    sent,
    machineId,
    route,
    live,
    report,
    stored,
    stateChanges,
    activity,
  }
}

describe('sessionAgentState: the server stores the value it is told', () => {
  it('stores a new state, runs each reaction once, and saves the report', async () => {
    const h = await harness()
    const sessionId = await h.live()
    const working = await h.report(sessionId, runtime('working', 1))
    expect(working).toBeUndefined()
    expect(await h.stored(sessionId)).toEqual(stated(runtime('working', 1)))

    const asked = await h.report(sessionId, needsYou(2))
    expect(asked).toBeUndefined()
    // The daemon's working time total is stored as told.
    expect(await h.stored(sessionId)).toEqual(stated(needsYou(2)))
    expect((await h.stored(sessionId))?.workingMsTotal).toBe(2000)
    // One bus event and one issue activity per change. Notices are the notify service's, which
    // reads this one bus event (its own tests cover the routes).
    expect(h.stateChanges.filter((c) => c.sessionId === sessionId)).toEqual([
      { sessionId, prev: 'unknown', next: 'working' },
      { sessionId, prev: 'working', next: 'blocked' },
    ])
    expect(h.activity.filter((id) => id === sessionId)).toHaveLength(2)
  })

  it('saves an equal state and changes nothing', async () => {
    const h = await harness()
    const sessionId = await h.live()
    await h.report(sessionId, needsYou(2))
    const before = h.stateChanges.length
    const again = await h.report(sessionId, needsYou(2))
    expect(again).toBeUndefined()
    expect(h.stateChanges).toHaveLength(before)
    expect(h.activity.filter((id) => id === sessionId)).toHaveLength(1)
  })

  it('refuses a report from another machine; one for a hibernated or exited session is what it did last, and starts nothing', async () => {
    const h = await harness()
    // Another machine reports a session that runs here: refused as not its own.
    const here = await h.live()
    await h.report(here, runtime('working', 1))
    expect(await h.report(here, needsYou(2), asMachineId('another-machine'))).toBe('not-yours')
    expect(await h.stored(here)).toEqual(stated(runtime('working', 1)))

    const parked = await h.live('thread-parked')
    await h.report(parked, runtime('idle', 1, { idle: { kind: 'done' } }))
    expect(await h.reg.live.sessions.hibernateSession({ sessionId: parked })).toEqual({
      ok: true,
    })
    const late = await h.report(parked, needsYou(3))
    expect(late).toBeUndefined()
    // It stopped asking: its record says so from now on (POD-9451), as every client reads it.
    expect((await h.stored(parked))?.state).toBe('blocked')
    expect((await h.store.sessions.getSession(parked))?.finalState?.state).toBe('blocked')

    const gone = await h.live()
    await h.report(gone, runtime('working', 1))
    await h.route({ type: 'agentExit', sessionId: gone, code: 0 })
    const afterExit = await h.report(gone, needsYou(4))
    expect(afterExit).toBeUndefined()
    expect((await h.stored(gone))?.state).toBe('blocked')
    expect(h.stateChanges.filter((c) => c.next === 'blocked')).toEqual([])
  })

  it('after a backlog holds the final state and every turn event, with no late "needs you"', async () => {
    const h = await harness()
    const sessionId = await h.live()
    await h.report(sessionId, runtime('working', 1))
    // Three turns made while the link was down. While offline the daemon kept only the newest
    // state (each turn's "needs you" was answered before the next); every turn event waited.
    let seq = 0
    const turn = (ev: Record<string, unknown>, second: number): RuntimeEvent =>
      ({
        t: 'turn',
        ev,
        at: at(second),
        provenance: 'live',
        cursor: { segmentId: 'backlog', components: { seq: ++seq } },
        observerGeneration: 1,
        turnEpoch: ev['turnEpoch'] as number,
      }) as unknown as RuntimeEvent
    for (const epoch of [1, 2, 3]) {
      await h.route({
        type: 'runtimeEvent',
        deliveryId: `turn-${epoch}-started`,
        sessionId,
        event: turn({ ev: 'started', turnEpoch: epoch, origin: 'human' }, 10 * epoch),
      })
      await h.route({
        type: 'runtimeEvent',
        deliveryId: `turn-${epoch}-completed`,
        sessionId,
        event: turn({ ev: 'completed', turnEpoch: epoch, verdict: 'done' }, 10 * epoch + 5),
      })
    }
    const final = runtime('idle', 35, { idle: { kind: 'done' } })
    await h.report(sessionId, final)

    expect(await h.stored(sessionId)).toEqual(stated(final))
    const turns = (await h.store.events.listRuntimeEvents(sessionId)).filter((e) => e.t === 'turn')
    expect(turns.map((e) => (e as { ev: { ev: string; turnEpoch: number } }).ev)).toEqual([
      expect.objectContaining({ ev: 'started', turnEpoch: 1 }),
      expect.objectContaining({ ev: 'completed', turnEpoch: 1 }),
      expect.objectContaining({ ev: 'started', turnEpoch: 2 }),
      expect.objectContaining({ ev: 'completed', turnEpoch: 2 }),
      expect.objectContaining({ ev: 'started', turnEpoch: 3 }),
      expect.objectContaining({ ev: 'completed', turnEpoch: 3 }),
    ])
    // No "needs you" reached the bus, so no notice can follow.
    expect(h.stateChanges.filter((c) => c.next === 'blocked')).toEqual([])
  })
})

describe("sessionObserverIdentity: the lease's provider session (POD-7757)", () => {
  const identity = (sessionId: SessionId, generation: number, providerSessionId: string) => ({
    sessionId,
    provider: 'codex' as const,
    providerSessionId,
    bindingVersion: 1,
    observerGeneration: generation,
  })
  const neverBound = async (h: Awaited<ReturnType<typeof harness>>, sessionId: SessionId) =>
    (await h.reg.live.sessions.sessionById(sessionId))?.neverBound === true

  it("binds the current observer's provider session, on the lease and on the session", async () => {
    const h = await harness()
    const sessionId = await h.live()
    expect((await h.store.observationCheckpoints.get(sessionId))?.providerSessionId).toBeNull()
    expect(await neverBound(h, sessionId)).toBe(true)
    expect(await h.store.observationCheckpoints.boundOf([sessionId])).toEqual(new Set())

    expect(
      await reportToServer(h.reg, h.machineId, 'sessionObserverIdentity', {
        ...identity(sessionId, 1, 'thread-1'),
      }),
    ).toBeUndefined()
    expect((await h.store.observationCheckpoints.get(sessionId))?.providerSessionId).toBe(
      'thread-1',
    )
    expect(await neverBound(h, sessionId)).toBe(false)
    expect(await h.store.observationCheckpoints.boundOf([sessionId])).toEqual(new Set([sessionId]))
  })

  it("drops an older generation's identity, and one the server has not fenced yet", async () => {
    const h = await harness()
    const sessionId = await h.live()
    // A reattach moves the lease to generation 2 before the first observer named its thread.
    await h.store.observationCheckpoints.advanceGeneration(sessionId, 'codex', null)
    const before = await h.store.observationCheckpoints.get(sessionId)
    expect(before?.observationGeneration).toBe(2)
    // The older observer's report is saved (the machine sent it) and changes nothing.
    for (const late of [identity(sessionId, 1, 'thread-old'), identity(sessionId, 3, 'thread-x')])
      expect(await reportToServer(h.reg, h.machineId, 'sessionObserverIdentity', late)).toBe(
        undefined,
      )
    expect(await h.store.observationCheckpoints.get(sessionId)).toEqual(before)
    expect(await neverBound(h, sessionId)).toBe(true)
    // The current one binds it.
    await reportToServer(
      h.reg,
      h.machineId,
      'sessionObserverIdentity',
      identity(sessionId, 2, 'thread-new'),
    )
    expect((await h.store.observationCheckpoints.get(sessionId))?.providerSessionId).toBe(
      'thread-new',
    )
  })
})

describe('sessionProviderRebound: a replaced provider session', () => {
  const rebound = (h: Awaited<ReturnType<typeof harness>>, sessionId: SessionId, next: string) =>
    reportToServer(h.reg, h.machineId, 'sessionProviderRebound', {
      sessionId,
      provider: 'codex',
      priorProviderSessionId: 'thread-1',
      nextProviderSessionId: next,
      resumeKind: 'codex-thread',
      bindingVersion: 2,
      observerGeneration: 2,
    })

  async function bound(h: Awaited<ReturnType<typeof harness>>) {
    const sessionId = await h.live('thread-1')
    const observer = daemonObserver(
      (machineId, kind, body) => reportAnyToServer(h.reg, machineId, kind, body),
      h.machineId,
      {
        sessionId,
        provider: 'codex',
        providerSessionId: null,
        bindingVersion: 1,
        observerGeneration: 1,
      },
    )
    await observer.observe({
      podiumSessionId: sessionId,
      provider: 'codex',
      providerSessionId: 'thread-1',
      bindingVersion: 1,
      providerTurnId: null,
      providerPromptId: null,
      observerGeneration: 1,
      providerCursor: { segmentId: 'rollout-1', components: { file: 1 } },
      providerAt: at(1),
      receivedAt: at(1),
      sourceEventKind: 'rollout_fold',
      transitionKind: 'snapshot',
      provenance: 'bootstrap',
      inputOrigin: 'provider',
      turnEpoch: 0,
      priorPhase: 'unknown',
      nextPhase: 'idle',
      transitionId: 'snapshot-1',
      state: runtime('idle', 1),
    })
    return sessionId
  }

  it('sets the resume reference, links the conversation and moves the lease in one write', async () => {
    const h = await harness()
    const sessionId = await bound(h)
    const changesBefore = h.stateChanges.length
    expect(await rebound(h, sessionId, 'thread-2')).toBeUndefined()
    const session = h.reg.live.sessions.sessions.get(sessionId)
    expect(session?.resume).toEqual({ kind: 'codex-thread', value: 'thread-2' })
    const lease = await h.store.observationCheckpoints.get(sessionId)
    expect(lease).toMatchObject({
      providerSessionId: 'thread-2',
      bindingVersion: 2,
      observationGeneration: 2,
    })
    // A rebind is no state change: no reaction runs.
    expect(h.stateChanges).toHaveLength(changesBefore)
  })

  it('refuses a target another session owns, changing nothing, and saves the report', async () => {
    const h = await harness()
    const owner = await h.live('thread-owned')
    const sessionId = await bound(h)
    const leaseBefore = await h.store.observationCheckpoints.get(sessionId)
    expect(await rebound(h, sessionId, 'thread-owned')).toBeUndefined()
    expect(h.reg.live.sessions.sessions.get(sessionId)?.resume).toEqual({
      kind: 'codex-thread',
      value: 'thread-1',
    })
    expect(h.reg.live.sessions.sessions.get(owner)?.resume?.value).toBe('thread-owned')
    expect(await h.store.observationCheckpoints.get(sessionId)).toEqual(leaseBefore)
  })

  it('rolls back the resume and the lease and parks the report when linking the conversation throws', async () => {
    const h = await harness()
    const sessionId = await bound(h)
    const leaseBefore = await h.store.observationCheckpoints.get(sessionId)
    const link = vi
      .spyOn(h.store.conversations.registry, 'linkSegment')
      .mockImplementation(async () => {
        throw new Error('link failed')
      })
    // POD-7725: the apply throws, so its write is rolled back and the report is parked; the
    // numbers move past it, and the daemon deletes it.
    expect(await rebound(h, sessionId, 'thread-2')).toBeUndefined()
    // Once in the batch transaction, once on its own before it is parked.
    expect(link).toHaveBeenCalledTimes(2)
    expect(h.reg.machineReports.counters().kinds['sessionProviderRebound']?.parked).toBe(1)
    expect(await h.store.machineReports.parkedOfKind('sessionProviderRebound', 10)).toHaveLength(1)
    expect(h.reg.live.sessions.sessions.get(sessionId)?.resume?.value).toBe('thread-1')
    expect(await h.store.observationCheckpoints.get(sessionId)).toEqual(leaseBefore)
  })
})
