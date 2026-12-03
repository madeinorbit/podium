/**
 * THE CAUSAL OBSERVERS WITH THE LINK DOWN, ON A REAL DAEMON DATABASE (POD-7682).
 *
 * The daemon runs the acceptance check itself against the checkpoint it stores, so an observer
 * never waits for the server. Here the link is down throughout: nothing is sent, and every report
 * waits in the daemon database. What must hold, for each causal provider whose observer reports
 * through the generic host (Codex, Grok, Antigravity; Claude's own hook path is covered in
 * session-observers.test.ts):
 * - a run of observations is handled to the end, each one checked and its checkpoint stored
 *   before the next, and exactly one checkpoint report waits: the last;
 * - after a daemon restart in the middle of a turn, the observer starts from the daemon's own
 *   checkpoint even when the server's copy is behind, and an observation accepted before the
 *   restart is not applied again;
 * - a replaced provider session is observed at once, and one `sessionProviderRebound` waits.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentStateProviderFor,
  type HarnessObserveInput,
  type HarnessObserverHost,
  harnessAdapterFor,
  supported,
} from '@podium/harness'
import { asSessionId, type SessionId } from '@podium/model'
import type { AgentObservation, AgentObservationAck, ObservationProvider } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  openObservationCheckpointStore,
  type ReportStore,
  SESSION_OBSERVER_IDENTITY,
  SESSION_PROVIDER_REBOUND,
} from './db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import { createSessionObservers, type ObserverReport } from './session-observers'

const G = { cols: 80, rows: 24 }
const SESSION = asSessionId('podium-offline')

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Let the daemon's own verdicts, handed back by microtask, reach the observer. */
async function flushVerdicts(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}

const providers = ['codex', 'grok', 'antigravity'] as const satisfies readonly ObservationProvider[]

/**
 * A daemon's observers over the database in `dir`, with the link down: nothing is sent, and the
 * stored reports wait. A second call on `dir` is a daemon restart. The provider's observer is the
 * test's: it hands the daemon whatever observations the test makes.
 */
function daemonAt(dir: string, provider: (typeof providers)[number]) {
  const reports: ReportStore = testReportStore(dir)
  const checkpoints = openObservationCheckpointStore(reports.db, reports)
  const sent: DaemonMessage[] = []
  const driver: AgentObservation[] = []
  const acks: AgentObservationAck[] = []
  /** Each report the observers stored, in order: what the daemon's sender would send. */
  const stored: ObserverReport[] = []
  let input: HarnessObserveInput | undefined
  let host: HarnessObserverHost | undefined
  const adapter = harnessAdapterFor(provider)
  if (!adapter) throw new Error(`${provider} adapter missing`)
  const observers = createSessionObservers({
    send: (message) => sent.push(message),
    reportStored: (report) => stored.push(report),
    onObservation: (observation) => driver.push(observation),
    onState: () => {},
    checkpoints,
    onTranscriptDirty: vi.fn(),
    cwdTracker: { onHookCwd: vi.fn(async () => {}) },
    harnessAdapterFor: (kind) =>
      kind === provider
        ? {
            ...adapter,
            observer: supported((nextInput, nextHost) => {
              input = nextInput
              host = nextHost
              return {
                stop: vi.fn(),
                onObservationAck: (ack: AgentObservationAck) => acks.push(ack),
                onProviderRebindAck: vi.fn(),
              }
            }),
          }
        : harnessAdapterFor(kind),
  })
  return {
    reports,
    checkpoints,
    sent,
    stored,
    driver,
    acks,
    observers,
    input: () => input,
    host: () => {
      if (!host) throw new Error('no observer host')
      return host
    },
    reattach(generation: number) {
      observers.initSessionObservers(
        {
          type: 'reattach',
          sessionId: SESSION,
          durableLabel: `podium-${SESSION}`,
          agentKind: provider,
          cwd: '/repo',
          lastKnownGeometry: G,
          resume: { kind: resumeKind(provider), value: 'native-1' },
          observationGeneration: generation,
          observationBindingVersion: 2,
          observationProviderSessionId: 'native-1',
        } as never,
        { onFrame: () => () => {} } as never,
        agentStateProviderFor(provider),
        { seedOnFrame: false },
      )
    },
    waiting(type: string) {
      return reports.listOf([type]).map((report) => JSON.parse(report.body) as DaemonMessage)
    },
    close() {
      observers.clearSession(SESSION)
      closeTestReportStore(reports)
    },
  }
}

function resumeKind(provider: (typeof providers)[number]): string {
  return provider === 'codex' ? 'codex-thread' : `${provider}-session`
}

let position = 0
function observation(
  provider: ObservationProvider,
  generation: number,
  partial: Partial<AgentObservation> &
    Pick<AgentObservation, 'transitionKind' | 'provenance' | 'turnEpoch'>,
): AgentObservation {
  position += 1
  const working = partial.transitionKind !== 'turn_terminal' && partial.turnEpoch > 0
  return {
    podiumSessionId: SESSION as SessionId,
    provider,
    providerSessionId: 'native-1',
    bindingVersion: 2,
    providerTurnId: null,
    providerPromptId: null,
    observerGeneration: generation,
    providerCursor: { segmentId: 'segment-1', components: { file: position } },
    providerAt: null,
    receivedAt: new Date(Date.UTC(2026, 11, 1, 10, 0, position)).toISOString(),
    sourceEventKind: 'test',
    inputOrigin: 'human',
    priorPhase:
      partial.transitionKind === 'snapshot'
        ? 'unknown'
        : partial.transitionKind === 'turn_opened'
          ? 'idle'
          : 'working',
    nextPhase: working ? 'working' : 'idle',
    transitionId: `${provider}-${position}`,
    state: working
      ? {
          phase: 'working',
          since: new Date(Date.UTC(2026, 11, 1, 10, 0, position)).toISOString(),
          nativeSubagentCount: 0,
        }
      : {
          phase: 'idle',
          since: new Date(Date.UTC(2026, 11, 1, 10, 0, position)).toISOString(),
          nativeSubagentCount: 0,
          ...(partial.turnEpoch > 0 ? { idle: { kind: 'done' as const } } : {}),
        },
    ...partial,
  }
}

describe.each(providers)('%s observer with the link down', (provider) => {
  it('handles a run of hooks to the end, stores each checkpoint, and keeps one identity report waiting', async () => {
    const d = daemonAt(mkdtempSync(join(tmpdir(), 'podium-offline-observer-')), provider)
    try {
      d.reattach(7)
      const made: AgentObservation[] = [
        observation(provider, 7, {
          transitionKind: 'snapshot',
          provenance: 'bootstrap',
          turnEpoch: 0,
        }),
      ]
      for (const epoch of [1, 2, 3]) {
        made.push(
          observation(provider, 7, {
            transitionKind: 'turn_opened',
            provenance: 'live',
            turnEpoch: epoch,
          }),
        )
        made.push(
          observation(provider, 7, {
            transitionKind: 'activity',
            provenance: 'live',
            turnEpoch: epoch,
          }),
        )
        made.push(
          observation(provider, 7, {
            transitionKind: 'turn_terminal',
            provenance: 'live',
            turnEpoch: epoch,
          }),
        )
      }
      // No observation waits for the one before it: each is checked and stored as it comes.
      for (const obs of made) {
        d.host().onObservation(obs)
        expect(d.checkpoints.read(SESSION)?.checkpoint?.lastTransitionId).toBe(obs.transitionId)
      }
      await flushVerdicts()

      expect(d.driver.map((o) => o.transitionId)).toEqual(made.map((o) => o.transitionId))
      expect(d.acks).toHaveLength(made.length)
      expect(d.acks.every((ack) => ack.result !== 'rejected')).toBe(true)
      // Nothing was sent; the checkpoint stays here (POD-7757). One identity report waits, the
      // lease's, written at the reattach's fence.
      expect(d.sent).toEqual([])
      expect(d.waiting(SESSION_OBSERVER_IDENTITY)).toEqual([
        {
          sessionId: SESSION,
          provider,
          providerSessionId: 'native-1',
          bindingVersion: 2,
          observerGeneration: 7,
        },
      ])
    } finally {
      d.close()
    }
  })

  it('reports the identity once: 100 accepted observations of one turn add no identity report (POD-7757)', async () => {
    const d = daemonAt(mkdtempSync(join(tmpdir(), 'podium-offline-identity-')), provider)
    try {
      d.reattach(7)
      d.host().onObservation(
        observation(provider, 7, {
          transitionKind: 'snapshot',
          provenance: 'bootstrap',
          turnEpoch: 0,
        }),
      )
      d.host().onObservation(
        observation(provider, 7, {
          transitionKind: 'turn_opened',
          provenance: 'live',
          turnEpoch: 1,
        }),
      )
      await flushVerdicts()
      const identities = () => d.stored.filter((r) => r.type === 'sessionObserverIdentity')
      expect(identities()).toHaveLength(1)
      const issued = d.reports.issued()
      for (let n = 0; n < 100; n += 1)
        d.host().onObservation(
          observation(provider, 7, {
            transitionKind: 'activity',
            provenance: 'live',
            turnEpoch: 1,
          }),
        )
      await flushVerdicts()
      expect(d.acks).toHaveLength(102)
      expect(d.acks.every((ack) => ack.result !== 'rejected')).toBe(true)
      expect(d.checkpoints.read(SESSION)?.checkpoint?.lastTransitionId).toBe(
        d.driver.at(-1)?.transitionId,
      )
      // No identity report after the first, and no report row written at all.
      expect(identities()).toHaveLength(1)
      expect(d.stored).toHaveLength(1)
      expect(d.reports.issued()).toBe(issued)
    } finally {
      d.close()
    }
  })

  it('continues from its own checkpoint after a restart mid-turn, and applies no accepted hook twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-offline-restart-'))
    dirs.push(dir)
    const first = daemonAt(dir, provider)
    const boot = observation(provider, 7, {
      transitionKind: 'snapshot',
      provenance: 'bootstrap',
      turnEpoch: 0,
    })
    const opened = observation(provider, 7, {
      transitionKind: 'turn_opened',
      provenance: 'live',
      turnEpoch: 1,
    })
    const busy = observation(provider, 7, {
      transitionKind: 'activity',
      provenance: 'live',
      turnEpoch: 1,
    })
    first.reattach(7)
    first.host().onObservation(boot)
    await flushVerdicts()
    first.host().onObservation(opened)
    first.host().onObservation(busy)
    await flushVerdicts()
    const own = first.checkpoints.read(SESSION)?.checkpoint
    expect(own?.lastTransitionId).toBe(busy.transitionId)
    first.close()

    // The daemon restarts with the link still down; the reattach carries no checkpoint (POD-7757).
    const second = daemonAt(dir, provider)
    try {
      second.reattach(8)
      // The daemon's own position wins; the generation is the message's.
      expect(second.input()?.observationLease).toMatchObject({
        observerGeneration: 8,
        bindingVersion: 2,
        acceptedCheckpoint: own,
      })

      // The new generation bootstraps where it stands, mid-turn.
      second.host().onObservation(
        observation(provider, 8, {
          transitionKind: 'snapshot',
          provenance: 'bootstrap',
          turnEpoch: 1,
          providerCursor: busy.providerCursor,
        }),
      )
      // A hook accepted before the restart, made again: refused, and never handed to the driver.
      second
        .host()
        .onObservation({ ...opened, observerGeneration: 8, transitionId: 'replayed-open' })
      await flushVerdicts()
      expect(second.acks.at(-1)).toMatchObject({
        transitionId: 'replayed-open',
        result: 'rejected',
      })
      expect(second.driver.map((o) => o.transitionId)).not.toContain('replayed-open')

      // The turn goes on and ends under the new generation.
      const ended = observation(provider, 8, {
        transitionKind: 'turn_terminal',
        provenance: 'live',
        turnEpoch: 1,
      })
      second.host().onObservation(ended)
      await flushVerdicts()
      expect(second.acks.at(-1)).toMatchObject({
        transitionId: ended.transitionId,
        result: 'live_transition_accepted',
      })
      expect(second.driver.map((o) => o.transitionId).at(-1)).toBe(ended.transitionId)
      expect(second.checkpoints.read(SESSION)?.checkpoint?.terminalFence).not.toBeNull()
      expect(second.sent).toEqual([])
      expect(second.waiting(SESSION_OBSERVER_IDENTITY)).toEqual([
        expect.objectContaining({ observerGeneration: 8, providerSessionId: 'native-1' }),
      ])
    } finally {
      second.close()
    }
  })

  it('observes a replaced provider session at once and keeps one rebound waiting', async () => {
    const d = daemonAt(mkdtempSync(join(tmpdir(), 'podium-offline-rebind-')), provider)
    try {
      d.reattach(7)
      d.host().onObservation(
        observation(provider, 7, {
          transitionKind: 'snapshot',
          provenance: 'bootstrap',
          turnEpoch: 0,
        }),
      )
      await flushVerdicts()
      d.host().onExactProviderRebind({
        nextProviderSessionId: 'native-2',
        resumeKind: resumeKind(provider),
        rebindId: 'rebind-1',
      })
      await flushVerdicts()
      // The new provider session's first observation is taken at once under the new binding.
      const next = observation(provider, 8, {
        transitionKind: 'snapshot',
        provenance: 'bootstrap',
        turnEpoch: 0,
        providerSessionId: 'native-2',
        bindingVersion: 3,
        providerCursor: { segmentId: 'segment-2', components: { file: 1 } },
      })
      d.host().onObservation(next)
      await flushVerdicts()
      expect(d.driver.at(-1)?.transitionId).toBe(next.transitionId)
      expect(d.acks.at(-1)).toMatchObject({
        transitionId: next.transitionId,
        result: 'snapshot_applied',
      })
      expect(d.checkpoints.read(SESSION)).toMatchObject({
        providerSessionId: 'native-2',
        bindingVersion: 3,
        observerGeneration: 8,
      })
      expect(d.sent).toEqual([])
      expect(d.waiting(SESSION_PROVIDER_REBOUND)).toEqual([
        // The report's body as stored: the kind is the report's, not the body's.
        expect.objectContaining({
          sessionId: SESSION,
          provider,
          priorProviderSessionId: 'native-1',
          nextProviderSessionId: 'native-2',
          resumeKind: resumeKind(provider),
          bindingVersion: 3,
          observerGeneration: 8,
        }),
      ])
    } finally {
      d.close()
    }
  })
})
