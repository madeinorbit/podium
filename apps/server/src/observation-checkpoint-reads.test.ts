/**
 * OBSERVATION CHECKPOINTS ARE READ FROM THE DATABASE [POD-6159].
 *
 * The server used to keep every lease in an in-memory book, loaded at boot and
 * never shrunk. Before it was deleted, this file compared the book with the
 * database over the same fixtures (the parent commit, "Compare the observation
 * checkpoint map with the database"): they agreed for new, resumed, torn-down,
 * killed and rebooted sessions, and disagreed only after a write outside this
 * process or a hard purge, where the book was stale. The fixtures stay here as
 * a regression test of what the readers now see.
 */
import type { AgentRuntimeState, SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { AutoContinueController } from './auto-continue'
import { SessionRegistry } from './live/relay'
import { agentStateNow } from './test-support/agent-state-body'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { runStarted } from './test-support/session-run'

const at = (second: number) => `2026-07-18T12:00:${String(second).padStart(2, '0')}.000Z`
const idle: AgentRuntimeState = {
  phase: 'idle',
  since: at(10),
  workingMsTotal: 0,
  nativeSubagentCount: 0,
}

/** The daemon's report of the observer identity it holds (POD-7757). */
const identity = (sessionId: SessionId, generation: number, providerSessionId: string) => ({
  sessionId,
  provider: 'codex' as const,
  providerSessionId,
  bindingVersion: 1,
  observerGeneration: generation,
})

async function boundSession(reg: SessionRegistry, cwd: string): Promise<SessionId> {
  const { sessionId } = await reg.live.sessions.createSession({ agentKind: 'codex', cwd })
  await runStarted(reg, sessionId)
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'codex',
    cwd,
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
  } as never)
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'codex-thread', value: 'thread-1' },
    confidence: 'exact',
  })
  return sessionId
}

const sessionOf = async (reg: SessionRegistry, sessionId: SessionId) =>
  (await reg.live.sessions.listSessions(undefined, 'rpc')).find((s) => s.sessionId === sessionId)

describe('observation checkpoint reads', () => {
  it('follows a session through new, resumed, torn-down and rebooted', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)

    // New: the spawn fence, then the daemon's identity once its observer learns the thread.
    const sessionId = await boundSession(reg, '/proj')
    expect(await store.observationCheckpoints.get(sessionId)).toMatchObject({
      observationGeneration: 1,
      bindingVersion: 1,
    })
    await reportToServer(
      reg,
      reg.sessionStore.hostMachine!.id,
      'sessionObserverIdentity',
      identity(sessionId, 1, 'thread-1'),
    )
    expect(await store.observationCheckpoints.get(sessionId)).toMatchObject({
      providerSessionId: 'thread-1',
    })

    // Resumed onto a new provider thread: the daemon's rebound report moves the lease copy.
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionProviderRebound', {
      sessionId,
      provider: 'codex',
      priorProviderSessionId: 'thread-1',
      nextProviderSessionId: 'thread-2',
      resumeKind: 'codex-thread',
      bindingVersion: 2,
      observerGeneration: 2,
    })
    const rebound = await store.observationCheckpoints.get(sessionId)
    expect(rebound).toMatchObject({
      providerSessionId: 'thread-2',
      observationGeneration: 2,
      bindingVersion: 2,
    })

    // Torn down: hibernation keeps the lease as it was.
    expect(await reg.live.sessions.hibernateSession({ sessionId })).toMatchObject({ ok: true })
    expect(await store.observationCheckpoints.get(sessionId)).toEqual(rebound)

    // Rebooted: the agent state the daemon reported (POD-7682) is read from its saved row.
    const sessionB = await boundSession(reg, '/other')
    await reportToServer(
      reg,
      reg.sessionStore.hostMachine!.id,
      'sessionObserverIdentity',
      identity(sessionB, 1, 'thread-1'),
    )
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId: sessionB,
      state: idle,
    })
    await reg.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect(await agentStateNow(store, sessionB)).toMatchObject({ state: 'idle', since: at(10) })

    await restarted.dispose()
    await store.close()
  })

  it('restores the retry loop of an error reported live, not of a replayed one, from saved rows (POD-9453)', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)
    const machineId = reg.sessionStore.hostMachine!.id
    const errored: AgentRuntimeState = {
      phase: 'errored',
      since: at(20),
      workingMsTotal: 0,
      nativeSubagentCount: 0,
      error: { class: 'server_error', retryable: true },
    }
    const retried = await boundSession(reg, '/live')
    const replayed = await boundSession(reg, '/replayed')
    const final = await boundSession(reg, '/final')
    const idling = await boundSession(reg, '/idle')
    await reportToServer(reg, machineId, 'sessionAgentState', {
      sessionId: retried,
      state: errored,
    })
    await reportToServer(reg, machineId, 'sessionAgentState', {
      sessionId: replayed,
      state: errored,
      replayed: true,
    })
    await reportToServer(reg, machineId, 'sessionAgentState', {
      sessionId: final,
      state: { ...errored, error: { class: 'billing_error', retryable: false } },
    })
    await reportToServer(reg, machineId, 'sessionAgentState', { sessionId: idling, state: idle })
    await reg.dispose()

    const restored = vi.spyOn(AutoContinueController.prototype, 'onSessionRestored')
    try {
      const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      // Only the one that was reported live asks for its loop.
      expect(restored.mock.calls.map(([id]) => id)).toEqual([retried])
      const controller = restored.mock.contexts[0] as AutoContinueController
      expect([retried, replayed, final, idling].map((id) => controller.isActive(id))).toEqual([
        true,
        false,
        false,
        false,
      ])
      await restarted.dispose()
    } finally {
      restored.mockRestore()
    }
    await store.close()
  })

  it('sees a fence advanced outside this process on the next frame', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)
    const sessionId = await boundSession(reg, '/foreign')
    expect((await sessionOf(reg, sessionId))?.status).toBe('live')

    // Another writer re-fences the session. The old observer's exit is no
    // longer authored by the fenced process, so it is ignored. (The deleted
    // in-memory book still held generation 1 here and accepted it.)
    await store.observationCheckpoints.advanceGeneration(sessionId, 'codex', null)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
      observerGeneration: 1,
    })
    expect((await sessionOf(reg, sessionId))?.status).toBe('live')

    await reg.dispose()
    await store.close()
  })
})
