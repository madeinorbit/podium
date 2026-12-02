import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { parseControlMessage, parseDaemonMessage } from '../daemon.js'
import {
  ACCEPTED_TRANSITION_ID_WINDOW_SIZE,
  ObservationProvider,
  SessionObservationCheckpointV1,
} from './runtime-state.js'
import {
  SessionAgentStateReport,
  SessionObservationCheckpointReport,
  SessionProviderReboundReport,
} from './session-agent-state.js'

const checkpoint = {
  schemaVersion: 1 as const,
  podiumSessionId: 'podium-1',
  provider: 'codex' as const,
  providerSessionId: 'thread-1',
  bindingVersion: 1,
  lifecycleObservationGeneration: 7,
  providerCursor: { segmentId: 'segment-1', components: { file: 20 } },
  bootstrapCursor: { segmentId: 'segment-1', components: { file: 10 } },
  lastAcceptedLiveCursor: { segmentId: 'segment-1', components: { file: 20 } },
  turnEpoch: 1,
  providerTurnId: null,
  providerPromptId: null,
  turnState: {
    phase: 'working' as const,
    since: '2026-07-18T12:00:00.000Z',
    workingMsTotal: 0,
    nativeSubagentCount: 0,
  },
  terminalFence: null,
  providerAt: '2026-07-18T12:00:00.000Z',
  acceptedAt: '2026-07-18T12:00:00.000Z',
  lastLiveReceiptAt: '2026-07-18T12:00:00.000Z',
  lastTransitionId: 'turn-1-open',
}

describe('SessionObservationCheckpointV1', () => {
  it('round-trips the bounded accepted transition history', () => {
    const value = { ...checkpoint, acceptedTransitionIds: ['turn-1-open', 'snapshot-10'] }
    expect(SessionObservationCheckpointV1.parse(JSON.parse(JSON.stringify(value)))).toEqual(value)
  })

  it('accepts legacy checkpoints without transition history', () => {
    expect(SessionObservationCheckpointV1.parse(checkpoint)).toEqual(checkpoint)
  })

  it('rejects transition histories beyond the durable bound', () => {
    expect(
      SessionObservationCheckpointV1.safeParse({
        ...checkpoint,
        acceptedTransitionIds: Array.from(
          { length: ACCEPTED_TRANSITION_ID_WINDOW_SIZE + 1 },
          (_, index) => `transition-${index}`,
        ),
      }).success,
    ).toBe(false)
  })
})

describe('causal observation wire compatibility', () => {
  it('accepts legacy spawn and reattach controls without checkpoints', () => {
    expect(
      parseControlMessage(
        JSON.stringify({
          type: 'spawn',
          sessionId: asSessionId('podium-1'),
          agentKind: 'codex',
          cwd: '/repo',
          geometry: { cols: 80, rows: 24 },
        }),
      ),
    ).not.toHaveProperty('observationCheckpoint')
    expect(
      parseControlMessage(
        JSON.stringify({
          type: 'reattach',
          sessionId: asSessionId('podium-1'),
          durableLabel: 'podium-podium-1',
          agentKind: 'codex',
          cwd: '/repo',
          lastKnownGeometry: { cols: 80, rows: 24 },
        }),
      ),
    ).not.toHaveProperty('observationCheckpoint')
  })

  it('round-trips the daemon-owned state, checkpoint and rebound reports (POD-7682)', () => {
    const state = {
      sessionId: asSessionId('podium-1'),
      state: { phase: 'working', since: '2026-05-01T00:00:00.000Z', nativeSubagentCount: 0 },
    }
    expect(SessionAgentStateReport.parse(state)).toEqual(state)
    const stored = {
      sessionId: asSessionId('podium-1'),
      provider: 'codex',
      providerSessionId: 'thread-1',
      bindingVersion: 1,
      observerGeneration: 7,
      checkpoint: SessionObservationCheckpointV1.parse(checkpoint),
      outcome: 'live_transition_accepted',
    }
    expect(SessionObservationCheckpointReport.parse(stored)).toEqual(stored)
    const rebound = {
      sessionId: asSessionId('podium-1'),
      provider: 'codex',
      priorProviderSessionId: 'thread-1',
      nextProviderSessionId: 'thread-2',
      resumeKind: 'codex-thread',
      bindingVersion: 3,
      observerGeneration: 8,
    }
    expect(SessionProviderReboundReport.parse(rebound)).toEqual(rebound)
    // They travel as machine reports (POD-7725), not as message types of their own.
    for (const type of [
      'sessionAgentState',
      'sessionObservationCheckpoint',
      'sessionProviderRebound',
    ])
      expect(() => parseDaemonMessage(JSON.stringify({ type, ...state }))).toThrow()
  })

  it('no longer carries the observation, rebind or ack messages (POD-7682)', () => {
    for (const type of ['agentObservation', 'agentObservationRebind', 'agentState']) {
      expect(() => parseDaemonMessage(JSON.stringify({ type, sessionId: 'podium-1' }))).toThrow()
    }
    for (const type of ['agentObservationAck', 'agentObservationRebindAck']) {
      expect(() => parseControlMessage(JSON.stringify({ type, sessionId: 'podium-1' }))).toThrow()
    }
  })
})

describe('ObservationProvider derivation (4.2)', () => {
  it('accepts exactly the observed harnesses, on the same wire', () => {
    expect([...ObservationProvider.options]).toEqual([
      'claude-code',
      'codex',
      'grok',
      'antigravity',
    ])
    for (const kind of ['claude-code', 'codex', 'grok', 'antigravity'] as const) {
      expect(ObservationProvider.safeParse(kind).success).toBe(true)
    }
    for (const kind of ['opencode', 'cursor', 'pi', 'shell', '']) {
      expect(ObservationProvider.safeParse(kind).success).toBe(false)
    }
  })
})
