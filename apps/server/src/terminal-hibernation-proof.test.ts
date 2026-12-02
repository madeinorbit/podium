import type { AgentRuntimeState, SessionId } from '@podium/model'
import { asThreadId, firstAdminMemberId } from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from './modules/sessions/session'
import type { SessionTerminalProof } from './modules/sessions/terminal-proof'
import { SessionRegistry } from './relay'
import type { TerminalCandidateFacts } from './store/types'
import { daemonObserver } from './test-support/daemon-observer'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { seedMessage } from './test-support/seed-message'

const registries: SessionRegistry[] = []
const at = (second: number) => `2026-07-19T12:00:${String(second).padStart(2, '0')}.000Z`

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

/**
 * The single-session proof answer, held to the batched one the host sample
 * reads (POD-7036): for every scenario below the set read gives the same
 * reason, and the same "missing", as the one-session reads.
 */
async function provenBoth(registry: SessionRegistry, sessionId: SessionId): Promise<boolean> {
  const single = await registry.modules.sessions.hasValidTerminalProof(sessionId)
  const status = await registry.modules.sessions.terminalProofStatus(sessionId)
  const batched = (await registry.modules.sessions.terminalProofStatuses([sessionId])).get(
    sessionId,
  )
  expect(batched).toMatchObject(status)
  expect(batched?.missing).toBe(await registry.modules.sessions.terminalProofMissing(sessionId))
  return single
}

function runtime(
  phase: AgentRuntimeState['phase'],
  second: number,
  extra: Partial<AgentRuntimeState> = {},
): AgentRuntimeState {
  return {
    phase,
    since: at(second),
    workingMsTotal: 0,
    nativeSubagentCount: 0,
    ...extra,
  }
}

async function assignedStore() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'Host',
    hostname: 'test',
    tokenHash: 'token',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: true, agentExecution: true },
  })
  await store.machines.setServiceAssignment(store.hostMachine!.id, {
    server: true,
    agentExecution: true,
  })
  return store
}

async function harness({
  terminalProvenance = 'live',
  resumable = true,
  terminalTransitionKind = 'turn_terminal',
  terminalPhase = 'idle',
  closing = false,
  terminalRetryable = false,
  instanceId = 'default',
  terminalProviderAt,
}: {
  instanceId?: string
  /** Provider time of the terminal observation. Defaults to the fixture's
   *  2026-07-19 clock, which is BEHIND a freshly created row's `lastActiveAt`
   *  and therefore never advances it — pass a later one to exercise the arm
   *  where the checkpoint moves the session's recency [POD-3330]. */
  terminalProviderAt?: string
  terminalProvenance?: 'live' | 'bootstrap'
  resumable?: boolean
  terminalTransitionKind?: AgentObservation['transitionKind']
  terminalPhase?: AgentRuntimeState['phase']
  closing?: boolean
  terminalRetryable?: boolean
} = {}) {
  const store = await assignedStore()
  const daemon: ControlMessage[] = []
  const registry = await SessionRegistry.create(store, undefined, { instanceId })
  registries.push(registry)
  await attachHostDaemon(registry, (message) => daemon.push(message))
  const { sessionId } = await registry.modules.sessions.createSession({
    agentKind: 'codex',
    cwd: '/proj',
  })
  await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'codex',
    cwd: '/proj',
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
  })
  if (resumable) {
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'thread-1' },
      confidence: 'exact',
    })
  }
  const base: AgentObservation = {
    podiumSessionId: sessionId,
    provider: 'codex',
    providerSessionId: 'thread-1',
    bindingVersion: 1,
    providerTurnId: 'turn-1',
    providerPromptId: 'prompt-1',
    observerGeneration: 1,
    providerCursor: { segmentId: 'rollout-1', components: { file: 10 } },
    providerAt: at(10),
    receivedAt: at(11),
    sourceEventKind: 'rollout_fold',
    transitionKind: 'snapshot',
    provenance: 'bootstrap',
    inputOrigin: 'provider',
    turnEpoch: 1,
    priorPhase: 'working',
    nextPhase: 'working',
    transitionId: 'bootstrap-working',
    state: runtime('working', 10),
  }
  // The daemon decides each observation and reports the state and the checkpoint (POD-7682).
  // `via` is the registry its reports reach; a test that restarts the server points it at the
  // new one.
  const via = { registry }
  const observer = daemonObserver(
    (machineId, message) => via.registry.gateway.routeDaemonFrame(machineId, message),
    registry.sessionStore.hostMachine!.id,
    {
      sessionId,
      provider: 'codex',
      providerSessionId: null,
      bindingVersion: 1,
      observerGeneration: 1,
    },
  )
  const observe = async (observation: AgentObservation) => await observer.observe(observation)
  await observe(base)
  const terminal: AgentObservation = {
    ...base,
    providerCursor: { segmentId: 'rollout-1', components: { file: 20 } },
    providerAt: terminalProviderAt ?? at(20),
    receivedAt: terminalProviderAt ?? at(21),
    sourceEventKind: 'task_complete',
    transitionKind: terminalTransitionKind,
    provenance: terminalProvenance,
    priorPhase: 'working',
    nextPhase: terminalPhase,
    transitionId: 'terminal-1',
    state:
      terminalPhase === 'idle'
        ? runtime(
            'idle',
            20,
            closing
              ? {
                  idle: { kind: 'done' },
                  nativeSubagentCount: 1,
                  awaitingSubagents: true,
                  nativeSubagents: [{ id: 'child-1' }],
                }
              : { idle: { kind: 'done' } },
          )
        : runtime(
            terminalPhase,
            20,
            terminalPhase === 'errored' && terminalRetryable
              ? { error: { class: 'server_error', retryable: true } }
              : {},
          ),
  }
  await observe(terminal)
  const confirm = async (generation: number) =>
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'agentObserverLiveConfirmation',
      sessionId,
      provider: 'codex',
      providerSessionId: 'thread-1',
      bindingVersion: 1,
      observerGeneration: 1,
      providerCursor: terminal.providerCursor,
      livePollSequence: generation,
      confirmedAt: at(21 + generation),
    })
  return { registry, store, daemon, sessionId, base, terminal, observe, observer, via, confirm }
}

describe('durable terminal hibernation proof', () => {
  it('keeps explicit legacy hibernation proof-free', async () => {
    const registry = await SessionRegistry.create(await assignedStore(), undefined, {
      instanceId: 'default',
    })
    registries.push(registry)
    await attachHostDaemon(registry, () => {})
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/repo',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'legacy-session' },
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId,
      state: runtime('idle', 1, { idle: { kind: 'done' } }),
    })

    expect(await provenBoth(registry, sessionId)).toBe(false)
    expect(await registry.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
  })

  it('records the candidate against the recency the same write persists [POD-3330]', async () => {
    // `facts()` copies the session's own `lastActiveAt`, and the checkpoint being
    // recorded is what advances it — so the two have to be one write's answer.
    // The hibernate path re-derives these facts and compares them byte-for-byte
    // against the stored candidate, so a candidate recorded against the PREVIOUS
    // recency refuses a reap nothing is wrong with.
    //
    // ONLY A PROVIDER TIME AHEAD OF THE ROW'S RECENCY SEPARATES THE TWO, which
    // is why this observation is dated in the future: a fresh row's
    // `lastActiveAt` is the moment it was created, so the fixture's own 2026
    // stamps never advance it and the difference is invisible on every other
    // test in this file.
    const ahead = '2099-01-01T00:00:00.000Z'
    const h = await harness({ terminalProviderAt: ahead })

    const candidate = await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)
    expect(candidate?.facts.lastActiveAt).toBe(ahead)
    expect(
      (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === h.sessionId,
      )?.lastActiveAt,
      'and the session the row describes says the same thing',
    ).toBe(ahead)
  })

  it('qualifies one unchanged live terminal exactly once', async () => {
    const { registry, store, daemon, sessionId, confirm } = await harness()
    expect(await provenBoth(registry, sessionId)).toBe(false)
    await confirm(1)
    expect(await provenBoth(registry, sessionId)).toBe(true)

    expect(
      await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }),
    ).toEqual({ ok: true })
    expect(await provenBoth(registry, sessionId)).toBe(false)
    expect(
      (await store.observationCheckpoints.getTerminalCandidate(sessionId))?.consumedAt,
    ).toBeTruthy()
    expect(daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toHaveLength(1)
    expect(
      (await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }))
        .ok,
    ).toBe(false)
    expect(daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toHaveLength(1)
  })

  it.each([
    'input',
    'output',
    'queue',
  ] as const)('cancels a confirmed proof after newer %s', async (kind) => {
    const { registry, sessionId, confirm } = await harness()
    await confirm(1)
    expect(await provenBoth(registry, sessionId)).toBe(true)
    if (kind === 'input')
      await registry.modules.sessions.sendText({
        writer: registry.modules.sessions.serverWriter,
        sessionId,
        text: 'new turn',
      })
    if (kind === 'queue')
      await registry.modules.sessions.queueText({
        writer: registry.modules.sessions.serverWriter,
        sessionId,
        text: 'queued turn',
      })
    if (kind === 'output')
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'agentFrame',
        sessionId,
        seq: 1,
        data: Buffer.from('late output').toString('base64'),
      })
    expect(await provenBoth(registry, sessionId)).toBe(false)
    expect(
      (await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }))
        .ok,
    ).toBe(false)
  })

  it.each([
    'daemon',
    'server',
  ] as const)('renews an exact terminal proof after %s reattachment and replay output', async (restartKind) => {
    const h = await harness()
    await h.confirm(1)
    expect(await provenBoth(h.registry, h.sessionId)).toBe(true)

    let registry = h.registry
    const controls: ControlMessage[] = []
    if (restartKind === 'daemon') {
      registry.gateway.detachDaemon(registry.sessionStore.hostMachine!.id)
    } else {
      await registry.dispose()
      registry = await SessionRegistry.create(h.store, undefined, { instanceId: 'default' })
      registries.push(registry)
      h.via.registry = registry
    }
    await attachHostDaemon(registry, (message) => controls.push(message))
    // This fake daemon keeps no record of what it runs: it answers the server's list request
    // with the session's label as running but not held, and the server orders it picked up
    // again (POD-7684).
    const request = controls.findLast((m) => m.type === 'machineSessionsHeldRequest')
    if (request?.type !== 'machineSessionsHeldRequest') throw new Error('no held request')
    const row = await h.store.sessions.loadSession(h.sessionId)
    if (!row) throw new Error('no session row')
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId: request.requestId,
      sessions: [],
      otherDurableLabels: [row.durableLabel],
    })
    const reattach = controls.find(
      (message): message is Extract<ControlMessage, { type: 'reattach' }> =>
        message.type === 'reattach' && message.sessionId === h.sessionId,
    )
    expect(reattach?.observationGeneration).toBe(2)

    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId: h.sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'agentFrameBatch',
      sessionId: h.sessionId,
      frames: [
        Buffer.from('reattach shrink repaint').toString('base64'),
        Buffer.from('reattach restore repaint').toString('base64'),
      ],
    })
    expect(await provenBoth(registry, h.sessionId)).toBe(false)

    // A state report alone cannot renew the fenced proof.
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: h.sessionId,
      state: runtime('working', 50),
    })
    expect(await provenBoth(registry, h.sessionId)).toBe(false)

    // The replacement observer replays the stored checkpoint exactly under generation 2.
    h.observer.advance(2)
    await h.observer.replayCheckpoint()
    const renewed = await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)
    expect(renewed?.facts).toMatchObject({ observerGeneration: 2, outputCount: 2 })
    expect(renewed?.confirmedAt).toBeTruthy()
    expect(await provenBoth(registry, h.sessionId)).toBe(true)

    // Renewal is one generation transition, not an output amnesty. Any later
    // terminal activity invalidates the translated proof again.
    await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId: h.sessionId,
      seq: 3,
      data: Buffer.from('real later output').toString('base64'),
    })
    expect(await provenBoth(registry, h.sessionId)).toBe(false)
  })

  it('cannot use a stale proof after a real new prompt', async () => {
    const { registry, sessionId, base, observe, confirm } = await harness()
    await confirm(1)
    await observe({
      ...base,
      providerCursor: { segmentId: 'rollout-1', components: { file: 30 } },
      providerAt: at(30),
      receivedAt: at(31),
      sourceEventKind: 'task_started',
      transitionKind: 'turn_opened',
      provenance: 'live',
      turnEpoch: 2,
      providerTurnId: 'turn-2',
      providerPromptId: 'prompt-2',
      priorPhase: 'idle',
      nextPhase: 'working',
      transitionId: 'turn-2-open',
      state: runtime('working', 30),
    })
    expect(await provenBoth(registry, sessionId)).toBe(false)
    expect(
      (await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }))
        .ok,
    ).toBe(false)
  })

  it('requires two completed live confirmations for a bootstrap-only terminal', async () => {
    const { registry, store, sessionId, terminal } = await harness({
      terminalProvenance: 'bootstrap',
    })
    expect(await store.observationCheckpoints.getTerminalCandidate(sessionId)).toBeNull()
    expect(
      (await store.sessions.loadSessions()).find((session) => session.id === sessionId)
        ?.activityCount ?? 0,
    ).toBe(0)
    // A legacy/bootstrap-reconciled terminal has no live edge to arm pass one.
    const lease = await store.observationCheckpoints.get(sessionId)
    expect(lease?.checkpoint?.terminalFence?.transitionId).toBe(terminal.transitionId)
    const message = async (generation: number) =>
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'agentObserverLiveConfirmation',
        sessionId,
        provider: 'codex',
        providerSessionId: 'thread-1',
        bindingVersion: 1,
        observerGeneration: 1,
        providerCursor: terminal.providerCursor,
        livePollSequence: generation,
        confirmedAt: at(40 + generation),
      })
    await message(1)
    expect(await provenBoth(registry, sessionId)).toBe(false)
    await message(1)
    expect(await provenBoth(registry, sessionId)).toBe(false)
    await message(2)
    expect(await provenBoth(registry, sessionId)).toBe(true)
  })

  it('leaves lifecycle and kill side effects untouched when atomic consume loses a race', async () => {
    const { registry, store, daemon, sessionId, confirm } = await harness()
    await confirm(1)
    const proofBefore = await store.observationCheckpoints.getTerminalCandidate(sessionId)
    const autoContinue = (
      registry.modules.sessions as unknown as {
        autoContinue: { onSessionGone(sessionId: SessionId): void }
      }
    ).autoContinue
    const gone = vi.spyOn(autoContinue, 'onSessionGone')
    vi.spyOn(store.observationCheckpoints, 'consumeTerminalCandidate').mockResolvedValue(false)
    const beforeKills = daemon.filter(
      (message) => message.type === 'runtimeLifecycleRequest',
    ).length

    expect(
      await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }),
    ).toEqual({ ok: false, reason: 'terminal proof changed before hibernation' })
    expect(
      (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (session) => session.sessionId === sessionId,
      )?.status,
    ).toBe('live')
    expect(await store.observationCheckpoints.getTerminalCandidate(sessionId)).toEqual(proofBefore)
    expect(gone).not.toHaveBeenCalled()
    expect(daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toHaveLength(
      beforeKills,
    )
  })

  it.each([
    'generation',
    'input',
    'output',
  ] as const)('refuses %s arriving between the initial proof check and transaction', async (change) => {
    const h = await harness()
    await h.confirm(1)
    const session = (
      h.registry.modules.sessions as unknown as {
        sessions: Map<SessionId, Session>
      }
    ).sessions.get(h.sessionId)!
    const read = h.store.observationCheckpoints.getTerminalCandidate.bind(
      h.store.observationCheckpoints,
    )
    vi.spyOn(h.store.observationCheckpoints, 'getTerminalCandidate').mockImplementationOnce(
      async (id) => {
        const proof = await read(id)
        if (change === 'generation') {
          await h.store.observationCheckpoints.advanceGeneration(id, 'codex', 'thread-1')
        } else if (change === 'input') {
          session.terminal.recordInputActivity()
        } else {
          session.terminal.acceptOutput(Buffer.from('late output'), 1)
        }
        return proof
      },
    )
    expect(
      await h.registry.modules.sessions.hibernateSession({
        sessionId: h.sessionId,
        requireTerminalProof: true,
      }),
    ).toEqual({ ok: false, reason: 'terminal proof changed before hibernation' })
    expect(session.status).toBe('live')
    expect(
      (await h.store.sessions.loadSessions()).find((row) => row.id === h.sessionId)?.status,
    ).toBe('live')
    expect(h.daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toEqual([])
    expect((await read(h.sessionId))?.consumedAt).toBeNull()
  })

  it.each([
    [
      'queued input',
      (f: TerminalCandidateFacts) => {
        f.queuedInputCount = 1
      },
    ],
    [
      'mail',
      (f: TerminalCandidateFacts) => {
        f.pendingMessages = [
          {
            id: 'mail',
            deliveryStatus: 'stored',
            deliveredAt: null,
            injectedAt: null,
            ackedBy: null,
          },
        ]
      },
    ],
    [
      'auto continue',
      (f: TerminalCandidateFacts) => {
        f.autoContinueActive = true
      },
    ],
    [
      'subagent count',
      (f: TerminalCandidateFacts) => {
        f.activeWork.nativeSubagentCount = 1
      },
    ],
    [
      'subagent identity with zero count',
      (f: TerminalCandidateFacts) => {
        f.activeWork.nativeSubagentIds = ['child']
      },
    ],
    [
      'awaiting subagents',
      (f: TerminalCandidateFacts) => {
        f.activeWork.awaitingSubagents = true
      },
    ],
    [
      'child session',
      (f: TerminalCandidateFacts) => {
        f.activeWork.childSessions = [{ sessionId: f.sessionId, status: 'live', activityCount: 1 }]
      },
    ],
    [
      'queue drain',
      (f: TerminalCandidateFacts) => {
        f.activeWork.queueDrainActive = true
      },
    ],
    [
      'missing resume',
      (f: TerminalCandidateFacts) => {
        f.resumable = false
      },
    ],
  ] as const)('refuses a confirmed matching proof containing %s', async (_name, mutate) => {
    const h = await harness()
    await h.confirm(1)
    const proof = (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))!
    const facts = structuredClone(proof.facts)
    mutate(facts)
    // Inject at the evidence port: even a matching, confirmed durable record
    // cannot authorize retirement when any one no-work fact is false.
    const owner = (
      h.registry.modules.sessions as unknown as {
        terminalProof: SessionTerminalProof
      }
    ).terminalProof
    vi.spyOn(owner, 'facts').mockResolvedValue(facts)
    await h.store.observationCheckpoints.recordTerminalCandidate(facts, at(30))
    await h.store.observationCheckpoints.confirmTerminalCandidate(facts, 2, at(31))
    expect(
      (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))?.confirmedAt,
    ).toBeTruthy()
    expect(await h.registry.modules.sessions.hasValidTerminalProof(h.sessionId)).toBe(false)
    expect(
      await h.registry.modules.sessions.hibernateSession({
        sessionId: h.sessionId,
        requireTerminalProof: true,
      }),
    ).toEqual({ ok: false, reason: 'terminal state is not safely reapable' })
    expect(h.daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toEqual([])
    expect(
      (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))?.consumedAt,
    ).toBeNull()
  })

  it('rolls back proof consumption and in-memory hibernation when the row transaction fails', async () => {
    const { registry, store, daemon, sessionId, confirm } = await harness()
    await confirm(1)
    const proofBefore = await store.observationCheckpoints.getTerminalCandidate(sessionId)
    const upsert = vi.spyOn(store.sessions, 'upsertSession').mockImplementationOnce(async () => {
      throw new Error('session row write failed')
    })

    await expect(
      registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }),
    ).rejects.toThrow('session row write failed')
    upsert.mockRestore()
    expect(
      (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (session) => session.sessionId === sessionId,
      )?.status,
    ).toBe('live')
    expect(
      (await store.sessions.loadSessions()).find((session) => session.id === sessionId)?.status,
    ).toBe('live')
    expect(await store.observationCheckpoints.getTerminalCandidate(sessionId)).toEqual(proofBefore)
    expect(daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toHaveLength(0)
  })

  it('re-arms one accepted-live retryable error on the first post-restart bind only', async () => {
    const h = await harness({ terminalPhase: 'errored', terminalRetryable: true })
    await h.registry.dispose()
    await h.store.settings.setSettings({
      ...(await h.store.settings.getSettings()),
      autoContinue: { enabled: true, promptDismissed: true },
    })

    const controls: ControlMessage[] = []
    const restarted = await SessionRegistry.create(h.store, undefined, { instanceId: 'default' })
    registries.push(restarted)
    await attachHostDaemon(restarted, (message) => controls.push(message))
    const continues = () =>
      controls.filter(
        (message) =>
          message.type === 'runtimeDurableSendRequest' &&
          message.sessionId === h.sessionId &&
          message.origin === 'auto_continue',
      )
    expect(continues()).toHaveLength(0)

    const bind = {
      type: 'bind' as const,
      sessionId: h.sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex' as const,
      geometry: { cols: 80, rows: 24 },
    }
    await restarted.gateway.routeDaemonFrame(restarted.sessionStore.hostMachine!.id, bind)
    await restarted.gateway.routeDaemonFrame(restarted.sessionStore.hostMachine!.id, bind)
    await vi.waitFor(() => expect(continues()).toHaveLength(1))
    expect(continues()[0]).toMatchObject({
      delivery: 'when-ready',
      text: expect.stringContaining('\ncontinue\n'),
    })
    expect(controls.some((message) => message.type === 'input')).toBe(false)
  })

  it('does not re-arm a bootstrap-only retryable error after restart', async () => {
    const h = await harness({
      terminalProvenance: 'bootstrap',
      terminalPhase: 'errored',
      terminalRetryable: true,
    })
    await h.registry.dispose()
    await h.store.settings.setSettings({
      ...(await h.store.settings.getSettings()),
      autoContinue: { enabled: true, promptDismissed: true },
    })

    const controls: ControlMessage[] = []
    const restarted = await SessionRegistry.create(h.store, undefined, { instanceId: 'default' })
    registries.push(restarted)
    await attachHostDaemon(restarted, (message) => controls.push(message))
    await restarted.gateway.routeDaemonFrame(restarted.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId: h.sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })

    expect(
      controls.filter(
        (message) =>
          message.type === 'runtimeDurableSendRequest' &&
          message.sessionId === h.sessionId &&
          message.origin === 'auto_continue',
      ),
    ).toEqual([])
  })

  it('invalidates terminal-fence exit suppression after newer causal input', async () => {
    const fenced = await harness()
    await fenced.registry.gateway.routeDaemonFrame(fenced.registry.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId: fenced.sessionId,
      code: 1,
    })
    // Exit notification persists independently of the daemon frame handler.
    await expect
      .poll(
        async () =>
          (await fenced.store.events.listEventsSince(0, { kinds: ['session.exited'] })).at(-1)
            ?.payload,
      )
      .toMatchObject({ terminalFenceReported: true })

    const stale = await harness()
    expect(
      (
        await stale.registry.modules.sessions.sendText({
          writer: stale.registry.modules.sessions.serverWriter,
          sessionId: stale.sessionId,
          text: 'again',
        })
      ).ok,
    ).toBe(true)
    await stale.registry.gateway.routeDaemonFrame(stale.registry.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId: stale.sessionId,
      code: 1,
    })
    await expect
      .poll(
        async () =>
          (await stale.store.events.listEventsSince(0, { kinds: ['session.exited'] })).at(-1)
            ?.payload,
      )
      .toMatchObject({ code: 1 })
    expect(
      (await stale.store.events.listEventsSince(0, { kinds: ['session.exited'] })).at(-1)?.payload,
    ).not.toHaveProperty('terminalFenceReported')
  })

  it('manual stop cancels the proof and auto-reap cannot double-act', async () => {
    const { registry, daemon, sessionId, confirm } = await harness()
    await confirm(1)
    expect((await registry.modules.issueSessionLifecycle.stopSession({ sessionId })).ok).toBe(true)
    const kills = daemon.filter((message) => message.type === 'runtimeLifecycleRequest').length
    expect(
      (await registry.modules.sessions.hibernateSession({ sessionId, requireTerminalProof: true }))
        .ok,
    ).toBe(false)
    expect(daemon.filter((message) => message.type === 'runtimeLifecycleRequest')).toHaveLength(
      kills,
    )
  })

  it('cancels pass one on exact rebind and requires two polls after a new generation', async () => {
    const rebound = await harness()
    await rebound.registry.gateway.routeDaemonFrame(rebound.registry.sessionStore.hostMachine!.id, {
      type: 'sessionProviderRebound',
      deliveryId: 'proof-rebind',
      sessionId: rebound.sessionId,
      provider: 'codex',
      priorProviderSessionId: 'thread-1',
      nextProviderSessionId: 'thread-2',
      resumeKind: 'codex-thread',
      bindingVersion: 2,
      observerGeneration: 2,
    })
    expect(
      await rebound.store.observationCheckpoints.getTerminalCandidate(rebound.sessionId),
    ).toBeNull()

    const restarted = await harness()
    await restarted.store.observationCheckpoints.advanceGeneration(
      restarted.sessionId,
      'codex',
      'thread-1',
    )
    const confirm = async (livePollSequence: number) =>
      await restarted.registry.gateway.routeDaemonFrame(
        restarted.registry.sessionStore.hostMachine!.id,
        {
          type: 'agentObserverLiveConfirmation',
          sessionId: restarted.sessionId,
          provider: 'codex',
          providerSessionId: 'thread-1',
          bindingVersion: 1,
          observerGeneration: 2,
          providerCursor: restarted.terminal.providerCursor,
          livePollSequence,
          confirmedAt: at(50 + livePollSequence),
        },
      )
    await confirm(1)
    expect(await provenBoth(restarted.registry, restarted.sessionId)).toBe(false)
    await confirm(2)
    expect(await provenBoth(restarted.registry, restarted.sessionId)).toBe(true)
  })

  it('fails closed for non-resumable terminals and accepts session-terminal edges', async () => {
    const nonresumable = await harness({ resumable: false })
    await nonresumable.confirm(1)
    expect(await provenBoth(nonresumable.registry, nonresumable.sessionId)).toBe(false)
    const ended = await harness({
      terminalTransitionKind: 'session_terminal',
      terminalPhase: 'ended',
    })
    expect(
      await ended.store.observationCheckpoints.getTerminalCandidate(ended.sessionId),
    ).not.toBeNull()
  })

  it('arms pass one when last-subagent bookkeeping stabilizes a terminal fence', async () => {
    const h = await harness({ closing: true })
    expect(await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)).toBeNull()
    await h.observe({
      ...h.terminal,
      providerCursor: { segmentId: 'rollout-1', components: { file: 25 } },
      receivedAt: at(25),
      sourceEventKind: 'subagent_bookkeeping',
      transitionKind: 'subagent_bookkeeping',
      priorPhase: 'idle',
      nextPhase: 'idle',
      transitionId: 'last-child-stopped',
      state: runtime('idle', 20, { idle: { kind: 'done' }, nativeSubagentCount: 0 }),
    })
    expect(await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)).not.toBeNull()
  })

  it('sees pending mail older than 500 newer ledger rows', async () => {
    const h = await harness()
    for (let index = 0; index <= 500; index += 1) {
      const id = `mail-${String(index).padStart(3, '0')}`
      await seedMessage(h.store.messages, {
        id,
        threadId: asThreadId(id),
        inReplyTo: null,
        fromKind: 'system',
        fromSession: null,
        fromIssue: null,
        toKind: 'session',
        toId: h.sessionId,
        kind: 'message',
        urgency: 'fyi',
        lifecycle: 'wait',
        body: 'mail',
        expiresAt: null,
        createdAt: new Date(Date.UTC(2026, 6, 19, 12, 0, 0, index)).toISOString(),
        deliveryStatus: index === 0 ? 'stored' : 'confirmed',
        deliveredAt: null,
        deliveredTo: null,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
      })
    }
    await h.confirm(1)
    await h.confirm(2)
    expect(await provenBoth(h.registry, h.sessionId)).toBe(false)
  })

  it('uses delivery semantics for pending response proof', async () => {
    const h = await harness()
    const add = async (
      id: string,
      status: 'delivered' | 'read',
      expectsResponse: boolean,
      expiresAt: string | null,
    ) =>
      await seedMessage(h.store.messages, {
        id,
        threadId: asThreadId(id),
        inReplyTo: null,
        fromKind: 'system',
        fromSession: null,
        fromIssue: null,
        toKind: 'session',
        toId: h.sessionId,
        kind: 'message',
        urgency: 'fyi',
        lifecycle: 'wait',
        body: id,
        expiresAt,
        createdAt: at(1),
        deliveryStatus: 'confirmed',
        ...(status === 'read' ? { readAt: at(3) } : {}),
        deliveredAt: at(2),
        deliveredTo: h.sessionId,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
        expectsResponse,
      })
    await add('ordinary-fyi', 'delivered', false, null)
    await add('expired-request', 'delivered', true, at(1))
    expect(await h.store.messages.pendingForSessionProof(h.sessionId, at(30))).toEqual([])
    await add('read-request', 'read', true, null)
    expect(
      (await h.store.messages.pendingForSessionProof(h.sessionId, at(30))).map((row) => row.id),
    ).toEqual(['read-request'])
  })

  it('parks a session holding a draft and a posted offer', async () => {
    const h = await harness()
    const session = (
      h.registry.modules.sessions as unknown as {
        sessions: Map<SessionId, { draftUpdatedAt: string | undefined }>
      }
    ).sessions.get(h.sessionId)
    expect(session).toBeDefined()
    if (session) session.draftUpdatedAt = at(15)
    await h.registry.modules.sessions.setOffer(h.registry.modules.sessions.serverWriter, {
      sessionId: h.sessionId,
      message: 'Ready to merge',
      actions: [{ label: 'Merge', prompt: 'merge it' }],
    })
    await h.confirm(1)

    // Neither a draft nor an offer is work that hibernation would lose, so
    // neither invalidates the proof nor blocks the reap (POD-1879).
    expect(await h.registry.modules.sessions.terminalProofStatus(h.sessionId)).toEqual({
      reason: 'ok',
    })
    expect(
      await h.registry.modules.sessions.hibernateSession({
        sessionId: h.sessionId,
        requireTerminalProof: true,
      }),
    ).toEqual({ ok: true })
  })

  it('reports one reason per unusable proof', async () => {
    const missing = await harness({ terminalProvenance: 'bootstrap' })
    expect(await missing.registry.modules.sessions.terminalProofStatus(missing.sessionId)).toEqual({
      reason: 'proof_missing',
    })

    const unconfirmed = await harness()
    expect(
      await unconfirmed.registry.modules.sessions.terminalProofStatus(unconfirmed.sessionId),
    ).toEqual({ reason: 'proof_unconfirmed' })

    const stale = await harness()
    await stale.confirm(1)
    await stale.store.observationCheckpoints.advanceGeneration(stale.sessionId, 'codex', 'thread-1')
    expect(await stale.registry.modules.sessions.terminalProofStatus(stale.sessionId)).toEqual({
      reason: 'proof_stale_generation',
    })

    const changed = await harness()
    await changed.confirm(1)
    await changed.registry.gateway.routeDaemonFrame(changed.registry.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId: changed.sessionId,
      seq: 1,
      data: Buffer.from('late output').toString('base64'),
    })
    expect(await changed.registry.modules.sessions.terminalProofStatus(changed.sessionId)).toEqual({
      reason: 'proof_facts_changed',
    })

    const working = await harness({ closing: true })
    expect(await working.registry.modules.sessions.terminalProofStatus(working.sessionId)).toEqual({
      reason: 'no_terminal_fence',
    })

    const unresumable = await harness({ resumable: false })
    await unresumable.confirm(1)
    expect(
      await unresumable.registry.modules.sessions.terminalProofStatus(unresumable.sessionId),
    ).toEqual({ reason: 'active_work', blocker: 'not_resumable' })
  })

  it('rehabilitates a consumed proof after revival without a new user turn', async () => {
    const h = await harness()
    await h.confirm(1)
    expect(
      await h.registry.modules.sessions.hibernateSession({
        sessionId: h.sessionId,
        requireTerminalProof: true,
      }),
    ).toEqual({ ok: true })
    expect(
      (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))?.consumedAt,
    ).toBeTruthy()

    await h.registry.modules.sessions.resurrectSession({ sessionId: h.sessionId }, {
      onSessionResurrected: () => {},
    } as never)
    // The spent proof does not survive the new fence — otherwise every later
    // receipt is inert and the session can never be parked again.
    expect(await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)).toBeNull()

    // The relaunched process binds; from here nothing but observer receipts
    // touch the session — no user turn is available to re-arm the proof.
    await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId: h.sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    const generation =
      (await h.store.observationCheckpoints.get(h.sessionId))?.observationGeneration ?? 0
    expect(generation).toBe(2)
    const confirmAt = async (livePollSequence: number) =>
      await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
        type: 'agentObserverLiveConfirmation',
        sessionId: h.sessionId,
        provider: 'codex',
        providerSessionId: 'thread-1',
        bindingVersion: 1,
        observerGeneration: generation,
        providerCursor: h.terminal.providerCursor,
        livePollSequence,
        confirmedAt: at(40 + livePollSequence),
      })
    await confirmAt(1)
    expect(await provenBoth(h.registry, h.sessionId)).toBe(false)
    await confirmAt(2)
    expect(await provenBoth(h.registry, h.sessionId)).toBe(true)
  })

  it('re-arms pass one when the observer poll counter restarts', async () => {
    const h = await harness({ terminalProvenance: 'bootstrap' })
    await h.confirm(3)
    expect(
      (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))
        ?.lastLivePollSequence,
    ).toBe(3)
    // A restarted observer counts from one again; the stored high-water mark
    // would otherwise make every one of its receipts inert forever.
    await h.confirm(1)
    const rearmed = await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)
    expect(rearmed).toMatchObject({ firstLivePollSequence: 1, lastLivePollSequence: 1 })
    expect(rearmed?.confirmedAt).toBeNull()
    expect(await provenBoth(h.registry, h.sessionId)).toBe(false)
    await h.confirm(2)
    expect(await provenBoth(h.registry, h.sessionId)).toBe(true)
  })

  it('refuses to rehabilitate a proof consumed under the current generation', async () => {
    const h = await harness()
    await h.confirm(1)
    await h.registry.modules.sessions.hibernateSession({
      sessionId: h.sessionId,
      requireTerminalProof: true,
    })
    const facts = (await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId))?.facts
    expect(facts).toBeDefined()
    if (!facts) return
    expect(await h.store.observationCheckpoints.confirmTerminalCandidate(facts, 9, at(50))).toBe(
      'unchanged',
    )
    expect(
      await h.store.observationCheckpoints.confirmTerminalCandidate(
        { ...facts, observerGeneration: facts.observerGeneration + 1 },
        9,
        at(51),
      ),
    ).toBe('rehabilitated')
    expect(await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)).toMatchObject({
      confirmedAt: null,
      consumedAt: null,
    })
  })

  it('rehabilitates each runtime against its own state root', async () => {
    const blue = await harness({ instanceId: 'blue' })
    const green = await harness({ instanceId: 'green' })
    await blue.confirm(1)
    await blue.registry.modules.sessions.hibernateSession({
      sessionId: blue.sessionId,
      requireTerminalProof: true,
    })

    // Separate instances are separate state roots (docs/agents/multi-instance.md): a
    // consumed-and-rehabilitated proof in one never touches the other's row.
    expect(await green.store.observationCheckpoints.getTerminalCandidate(blue.sessionId)).toBeNull()
    expect(await green.registry.modules.sessions.terminalProofStatus(green.sessionId)).toEqual({
      reason: 'proof_unconfirmed',
    })
    await green.confirm(1)
    expect(await provenBoth(green.registry, green.sessionId)).toBe(true)
    expect(await blue.registry.modules.sessions.terminalProofStatus(blue.sessionId)).toEqual({
      reason: 'not_running',
    })
  })

  it('keeps consumed proof inert under late causal, confirmation, and legacy frames', async () => {
    const h = await harness()
    await h.confirm(1)
    expect(
      await h.registry.modules.sessions.hibernateSession({
        sessionId: h.sessionId,
        requireTerminalProof: true,
      }),
    ).toEqual({ ok: true })
    const checkpoint = await h.store.observationCheckpoints.get(h.sessionId)
    const proof = await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)
    const effects: unknown[] = []
    h.registry.bus.on('session.stateChanged', (event) => effects.push(event))
    await h.observe({
      ...h.base,
      providerCursor: { segmentId: 'rollout-1', components: { file: 30 } },
      provenance: 'live',
      transitionKind: 'turn_opened',
      turnEpoch: 2,
      priorPhase: 'idle',
      nextPhase: 'working',
      transitionId: 'late-working',
      state: runtime('working', 30),
    })
    await h.confirm(2)
    await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: h.sessionId,
      state: runtime('working', 31),
    })
    expect(
      (await h.registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (row) => row.sessionId === h.sessionId,
      )?.status,
    ).toBe('hibernated')
    expect(await h.store.observationCheckpoints.get(h.sessionId)).toEqual(checkpoint)
    expect(await h.store.observationCheckpoints.getTerminalCandidate(h.sessionId)).toEqual(proof)
    expect(effects).toEqual([])
  })
})
