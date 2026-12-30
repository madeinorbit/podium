/**
 * OBSERVING IS NOT CHANGING (POD-8052), on the run's store engine. How sure the machine is of an
 * agent's state and when it last observed it stay on the machine:
 * - (4) the daemon (its real owner, `test-support/daemon-agent-state.ts`) reports no observation
 *   of the same state by another channel;
 * - (9) a second delivery of the same agent state changes nothing.
 * Numbers in parentheses are the points of the POD-8052 acceptance list.
 */
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../live/relay'
import type { SessionStore } from '../store'
import { agentStateNow } from '../test-support/agent-state-body'
import { daemonAgentState } from '../test-support/daemon-agent-state'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'

const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const atMs = (ms: number) => new Date(T0 + ms).toISOString()

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0)) await store.close()
})

async function serverWithSession(store?: SessionStore) {
  const opened = store ?? (await openTestStore(':memory:'))
  if (!store) stores.push(opened)
  const reg = await SessionRegistry.create(opened, undefined, { instanceId: 'default' })
  registries.push(reg)
  const machineId = opened.hostMachine!.id
  await attachHostDaemon(reg, () => {})
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/agent-state-observation',
  })
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/agent-state-observation',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  return { store: opened, reg, machineId, sessionId: sessionId as SessionId }
}

let cursor = 0
/** A state change event of the terminal driver, as the daemon's owner takes it. */
const stateEvent = (change: Record<string, unknown>, ms: number): RuntimeEvent =>
  ({
    t: 'state',
    change,
    at: atMs(ms),
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 0,
    cursor: { segmentId: 'segment', components: { seq: ++cursor } },
  }) as unknown as RuntimeEvent

describe('another channel seeing the same state again is no change (POD-8052, 4)', () => {
  for (const [made, observed] of [
    ['hook', 'poll'],
    ['poll', 'hook'],
  ] as const) {
    it(`a ${made}-made need followed by ${observed} observations of it is saved once`, async () => {
      const s = await serverWithSession()
      const daemon = daemonAgentState(s.reg, s.machineId)
      const confidence = { hook: 1, poll: 0.7 }
      const need = { kind: 'needs_user', need: 'permission', summary: 'Run the tests?' }
      await daemon.take(
        s.sessionId,
        stateEvent({ ...need, source: made, confidence: confidence[made], observedAt: atMs(0) }, 0),
      )
      const told = await agentStateNow(s.store, s.sessionId)
      expect(told).toMatchObject({ state: 'blocked', need: { summary: 'Run the tests?' } })
      const saves = vi.spyOn(s.store.savedReadings, 'saveSessionAgentState')
      // The other channel sees the same need again and again: as the terminal driver's reading
      // of the screen (a snapshot) and as a restatement on its own channel. The daemon stores
      // what changed its observation and reports none of it.
      for (let i = 1; i <= 20; i += 1) {
        const ms = i * 5_000
        const reading = { ...daemon.current(s.sessionId)!, stateSource: observed }
        await daemon.take(s.sessionId, stateEvent({ kind: 'state_snapshot', state: reading }, ms))
        await daemon.take(
          s.sessionId,
          stateEvent(
            { ...need, source: observed, confidence: confidence[observed], observedAt: atMs(ms) },
            ms,
          ),
        )
      }
      expect(daemon.current(s.sessionId)?.stateSource).toBe(observed)
      expect(saves).not.toHaveBeenCalled()
      expect(await agentStateNow(s.store, s.sessionId)).toEqual(told)
    })
  }
})

describe('a second delivery of the same agent state (POD-8052, 9)', () => {
  it('changes nothing and is no news', async () => {
    const s = await serverWithSession()
    const body = {
      sessionId: s.sessionId,
      state: {
        phase: 'working',
        since: atMs(0),
        nativeSubagentCount: 0,
        stateSource: 'hook',
      } satisfies AgentRuntimeState,
    }
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', body)
    const before = await agentStateNow(s.store, s.sessionId)
    expect(before).toMatchObject({ state: 'working', since: atMs(0) })
    const changed = vi.fn()
    s.reg.bus.on('session.agentStateSaved', changed)
    const head = await s.store.sync.maxChangeSeq()
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', body)
    expect(await agentStateNow(s.store, s.sessionId)).toEqual(before)
    expect(changed).not.toHaveBeenCalled()
    expect(await s.store.sync.maxChangeSeq()).toBe(head)
  })
})
