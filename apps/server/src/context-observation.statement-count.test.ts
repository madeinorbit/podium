import { asSessionId, type SessionId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SESSION_ACCESS,
  MACHINE_QUERY_KINDS as K,
} from '@podium/protocol'
import {
  CAP_CONTEXT_OBSERVATION_V1,
  CAP_MACHINE_COMMANDS_V1,
  type ContextObservation,
  type ControlMessage,
  type RuntimeEventMessage,
  type SessionSnapshot,
} from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { attachHostDaemon } from './test-support/host-daemon'
import { TEST_DAEMON_DATABASE_ID } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { completeRun, nextRunCommand } from './test-support/session-run'
import {
  expectArmed,
  expectConstantStatements,
  quietBackgroundWork,
  type StatementPin,
  settledCommand,
  settledOperation,
} from './test-support/statement-count'

type SnapshotRequest = { id: string; sessionId: SessionId }

interface Fixture {
  reg: SessionRegistry
  store: SessionStore
  ids: SessionId[]
  frame: RuntimeEventMessage
  stored: unknown
  snapshot: SessionSnapshot
  acknowledgements: Map<string, string>
  replay(snapshot?: SessionSnapshot): Promise<void>
  holdSnapshots(snapshot?: SessionSnapshot): void
  requestSnapshot(): Promise<void>
  replyPendingSnapshot(snapshot: SessionSnapshot, newest?: boolean): Promise<void>
  release(): void
}
const contextPin = (agentKind: 'codex' | 'opencode', bootstrap = true): StatementPin<Fixture> => ({
  name: `normalized context live admission (${agentKind})`,
  sizes: [3, 24],
  async setup(size) {
    const store = await openTestStore(':memory:')
    const machineId = store.hostMachine?.id
    if (!machineId) throw new Error('No invented host machine')
    const reg = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      rehearseBoot: true,
    })
    const at = '2026-11-21T12:00:00.000Z'
    const snapshots = new Map<SessionId, SessionSnapshot>()
    const requests = new Map<string, SnapshotRequest>()
    const commands: ControlMessage[] = []
    let replyEnabled = bootstrap
    let completedSnapshots = 0
    const acknowledgements = new Map<string, string>()
    const snapshotReleases: (() => void)[] = []
    const snapshotOf = (sessionId: SessionId): SessionSnapshot =>
      snapshots.get(sessionId) ?? {
        binding: {
          sessionId,
          driver: 'generic-pty',
          family: 'terminal',
          harness: agentKind,
          workdir: '/tmp/invented-context',
          resume: null,
          process: { key: 'invented-process' },
          bindingVersion: 1,
        },
        state: { phase: 'idle', since: at, nativeSubagentCount: 0 },
        cursor: { segmentId: 'invented-context-source', components: { seq: 0 } },
        observerGeneration: 1,
        turnEpoch: 0,
        interactions: [],
        at,
      }
    const reply = async (request: SnapshotRequest, snapshot = snapshotOf(request.sessionId)) => {
      requests.delete(request.id)
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'machineQueryAnswer',
        id: request.id,
        ok: true,
        answer: { sessionId: request.sessionId, result: { snapshot } },
      })
    }
    await settledCommand(() =>
      attachHostDaemon(
        reg,
        (message) => {
          commands.push(message)
          if (message.type === 'runtimeEventAck')
            acknowledgements.set(message.deliveryId, message.outcome)
          if (message.type !== 'machineQuery' || message.kind !== K.sessionSnapshot.kind) return
          const request = { id: message.id, ...K.sessionSnapshot.request.parse(message.request) }
          requests.set(request.id, request)
          if (replyEnabled) void reply(request)
        },
        {
          caps: [
            CAP_SESSION_ACCESS,
            CAP_CONTEXT_OBSERVATION_V1,
            CAP_MACHINE_COMMANDS_V1,
            CAP_MACHINE_QUERIES_V1,
          ],
          runSessionRuns: false,
        },
      ),
    )
    await quietBackgroundWork(reg)
    const bind = async (sessionId: SessionId) => {
      await settledOperation(() =>
        reg.gateway.routeDaemonFrame(machineId, {
          type: 'bind',
          sessionId,
          cmd: 'invented context provider',
          cwd: '/tmp/invented-context',
          agentKind,
          driverId: 'generic-pty',
          geometry: { cols: 80, rows: 24 },
        }),
      )
    }
    const ids: SessionId[] = []
    for (let i = 0; i < size; i++) {
      const { sessionId } = await settledCommand(() =>
        reg.modules.sessions.createSession({ agentKind, cwd: '/tmp/invented-context' }),
      )
      // Since POD-7758 (2195f57c6c), the first-start hand-over creates the lease.
      // Run it before the invented bind, without a fixture daemon's background polling.
      // Rehearsal boot starts no command-nudge listener, so restate the daemon's mark.
      await settledOperation(() =>
        reg.machineCommands.onCommandsReceived(machineId, {
          type: 'machineCommandsReceived',
          databaseId: TEST_DAEMON_DATABASE_ID,
          epoch: 0,
          mark: 0,
        }),
      )
      const command = await nextRunCommand(commands, sessionId)
      await settledOperation(() => completeRun(reg, machineId, commands, command, { bind: false }))
      const session = reg.modules.sessions.sessions.get(sessionId)
      if (!session) throw new Error('No live invented session')
      // Confirmation precedes the metadata fold; wait for its full completion.
      const finish = session.finishContextBootstrap.bind(session)
      const spy = vi.spyOn(session, 'finishContextBootstrap').mockImplementation((...args) => {
        finish(...args)
        completedSnapshots++
      })
      snapshotReleases.push(() => spy.mockRestore())
      await bind(sessionId)
      ids.push(sessionId)
    }
    // POD-7681 (9cebd713b6) added parking-facts refreshes to session creation/bind.
    // Finish their queued work before measuring telemetry, which changes no parking fact.
    await reg.parkingFacts.refresh(ids)
    await settledOperation(() => reg.modules.sessions.flushBroadcasts())
    await reg.changeLedger.authority.settled()
    const sessionId = ids[0] ?? asSessionId('missing-test-session')
    if (bootstrap) await vi.waitFor(() => expect(completedSnapshots).toBe(size))
    const lease = await store.observationCheckpoints.get(sessionId)
    if (agentKind === 'codex' && !lease)
      throw new Error('Causal session creation did not issue an observation lease')
    const generation = lease?.observationGeneration ?? 1
    const frame: RuntimeEventMessage = {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'invented-context-delivery',
      event: {
        t: 'metadata',
        change: {
          kind: 'context-observation',
          context: {
            version: 1,
            status: 'available',
            sample: {
              id: 'invented-context-sample',
              at,
              bindingVersion: lease?.bindingVersion ?? 1,
              observerGeneration: generation,
              turnEpoch: 0,
              contextRevision: 1,
            },
            occupancy: {
              basis: 'current-context',
              percent: { value: 42, accuracy: 'reported', source: 'invented provider' },
            },
          },
        },
        at,
        provenance: 'live',
        cursor: { segmentId: 'invented-context-source', components: { seq: 1 } },
        observerGeneration: generation,
        turnEpoch: 0,
      },
    }
    return {
      reg,
      store,
      ids,
      frame,
      acknowledgements,
      snapshot: snapshotOf(sessionId),
      stored: await store.sessions.getSession(sessionId),
      release: () => {
        for (const release of snapshotReleases) release()
      },
      holdSnapshots: (snapshot) => {
        replyEnabled = false
        if (snapshot) snapshots.set(sessionId, snapshot)
      },
      requestSnapshot: () => bind(sessionId),
      replyPendingSnapshot: async (snapshot, newest = false) => {
        const pending = [...requests.values()].filter((request) => request.sessionId === sessionId)
        const request = newest ? pending.at(-1) : pending[0]
        if (!request) throw new Error('No held invented snapshot request')
        const before = completedSnapshots
        await reply(request, snapshot)
        await vi.waitFor(() => expect(completedSnapshots).toBeGreaterThan(before))
      },
      replay: async (snapshot) => {
        if (snapshot) snapshots.set(sessionId, snapshot)
        const before = completedSnapshots
        replyEnabled = true
        const pending = [...requests.values()].filter((request) => request.sessionId === sessionId)
        if (pending.length) {
          for (const request of pending) await reply(request)
        } else await bind(sessionId)
        await vi.waitFor(() =>
          expect(completedSnapshots).toBeGreaterThanOrEqual(before + (pending.length || 1)),
        )
      },
    }
  },
  target: (f) => f.store,
  run: async (f) => {
    await settledOperation(() => f.reg.gateway.routeDaemonFrame(f.store.hostMachine!.id, f.frame))
    await settledOperation(() => f.reg.modules.sessions.flushBroadcasts())
  },
  check: async (_, f) => {
    const sessionId = f.frame.sessionId
    const condition = await f.reg.modules.sessions.liveTopics.snapshot(
      'session.condition',
      sessionId,
    )
    expect(condition).toMatchObject({
      context: { status: 'available', sample: { id: 'invented-context-sample' } },
      contextUsagePercent: 42,
    })
    expect(await f.store.sessions.getSession(sessionId)).toEqual(f.stored)
    expect(await f.store.events.listRuntimeEvents(sessionId)).toEqual([])
    expect(await f.store.events.runtimeEventCheckpoint(sessionId)).toBeNull()
  },
  teardown: async (f) => {
    f.release()
    await f.reg.dispose()
    await f.store.close()
  },
})
const pin = contextPin('codex')

function measurement(
  f: Fixture,
  generation: number,
  bindingVersion: number,
  id: string,
): RuntimeEventMessage {
  const event = f.frame.event
  if (
    event.t !== 'metadata' ||
    event.change.kind !== 'context-observation' ||
    event.change.context.status !== 'available'
  )
    throw new Error('No invented measurement')
  return {
    ...f.frame,
    deliveryId: `invented-${id}`,
    event: {
      ...event,
      observerGeneration: generation,
      change: {
        kind: 'context-observation',
        context: {
          ...event.change.context,
          sample: {
            ...event.change.context.sample,
            id,
            bindingVersion,
            observerGeneration: generation,
          },
        },
      },
    },
  }
}

/**
 * A new observer generation, opened by its first event. Since POD-7682 a state snapshot no
 * longer reaches the server (the daemon owns the agent state); the first event of the next
 * generation opens it, here an empty transcript bootstrap.
 */
async function admitGeneration(f: Fixture, generation: number): Promise<void> {
  await settledOperation(() =>
    f.reg.gateway.routeDaemonFrame(f.store.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId: f.frame.sessionId,
      deliveryId: `invented-lifecycle-${generation}`,
      event: {
        t: 'transcript-reset',
        items: [],
        at: f.snapshot.at,
        provenance: 'bootstrap',
        observerGeneration: generation,
        turnEpoch: 0,
        cursor: { segmentId: 'invented-current-runtime', components: { seq: 1 } },
      },
    }),
  )
}

describe('context telemetry stays live and uses a constant lease read', () => {
  it('folds the original context envelope when transport replay has a newer cursor', async () => {
    await expectConstantStatements(
      {
        ...pin,
        run: async (f) => {
          const event = f.frame.event
          if (event.t !== 'metadata' || event.change.kind !== 'context-observation')
            throw new Error('Expected invented context metadata')
          const { t, change, ...source } = event
          f.frame = {
            ...f.frame,
            event: {
              ...f.frame.event,
              cursor: { segmentId: 'invented-runtime-stream', components: { seq: 100 } },
              t,
              change: { ...change, source },
            },
          }
          await pin.run(f, 0)
        },
        check: async (_, f) => {
          await pin.check?.(undefined, f, 0)
          const event = f.frame.event
          if (event.t !== 'metadata' || event.change.kind !== 'context-observation')
            throw new Error('Expected invented context metadata')
          const observation = f.reg.modules.sessions.sessions.get(
            f.frame.sessionId,
          )?.contextObservation
          expect(observation).toEqual({ ...event.change.source, context: event.change.context })
          expect(observation?.cursor).not.toEqual(event.cursor)
        },
      },
      1,
    )
  })
  it('rejects another source generation without granting it the transport lease', async () => {
    await expectConstantStatements(
      {
        ...pin,
        run: async (f) => {
          const event = f.frame.event
          if (
            event.t !== 'metadata' ||
            event.change.kind !== 'context-observation' ||
            event.change.context.status !== 'available'
          )
            throw new Error('Expected invented context measurement')
          const generation = event.observerGeneration + 1
          f.frame = {
            ...f.frame,
            event: {
              ...event,
              change: {
                ...event.change,
                context: {
                  ...event.change.context,
                  sample: { ...event.change.context.sample, observerGeneration: generation },
                },
                source: {
                  at: event.at,
                  provenance: event.provenance,
                  cursor: event.cursor,
                  observerGeneration: generation,
                  turnEpoch: event.turnEpoch,
                },
              },
            },
          }
          await pin.run(f, 0)
        },
        check: async (_, f) => {
          expect(f.acknowledgements.get(f.frame.deliveryId ?? '')).toBe('rejected')
          expect(
            f.reg.modules.sessions.sessions.get(f.frame.sessionId)?.contextObservation?.context
              .status,
          ).toBe('unavailable')
          expect(await f.store.sessions.getSession(f.frame.sessionId)).toEqual(f.stored)
        },
      },
      1,
    )
  })
  it('reads exactly one lease at small and larger working sets without saving telemetry', async () => {
    await expectConstantStatements(pin, 1)
  })
  it('admits a non-causal harness only within its verified snapshot scope, with one keyed lease read', async () => {
    await expectConstantStatements(contextPin('opencode'), 1)
  })
  it('cannot establish non-causal binding authority from an early telemetry payload', async () => {
    const base = contextPin('opencode', false)
    await expectConstantStatements(
      {
        ...base,
        check: async (_, f) => {
          const condition = await f.reg.modules.sessions.liveTopics.snapshot(
            'session.condition',
            f.frame.sessionId,
          )
          expect(condition?.context).toBeUndefined()
          expect(f.acknowledgements.has(f.frame.deliveryId ?? '')).toBe(false)
          expect(await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)).toBeNull()
          await f.replay()
          await base.run(f, 0)
          expect(f.acknowledgements.get(f.frame.deliveryId ?? '')).toBe('committed')
          await base.check?.(undefined, f, 0)
        },
      },
      1,
    )
  })
  it('bootstraps non-causal scope through RPC with one keyed lease read including live publication', async () => {
    const base = contextPin('opencode', false)
    // POD-7843 (1a0b8c7419, 85feb230b4) moved the two mail-eligibility reads to
    // the local refresh, stopped by quietBackgroundWork. Only the lease belongs
    // to this RPC replay; context publication itself reads and writes no rows.
    await expectConstantStatements(
      {
        ...base,
        run: (f) =>
          settledOperation(async () => {
            await f.replay()
            await f.reg.modules.sessions.flushBroadcasts()
          }),
        check: async (_, f) => {
          const condition = await f.reg.modules.sessions.liveTopics.snapshot(
            'session.condition',
            f.frame.sessionId,
          )
          expect(condition?.context).toMatchObject({
            status: 'unavailable',
            revision: { bindingVersion: 1, observerGeneration: 1 },
          })
          expect(await f.store.sessions.getSession(f.frame.sessionId)).toEqual(f.stored)
          expect(await f.store.events.listRuntimeEvents(f.frame.sessionId)).toEqual([])
          expect(await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)).toBeNull()
        },
      },
      1,
    )
  })
  it('uses the one live context scope after non-causal bootstrap, with one keyed lease lookup', async () => {
    const base = contextPin('opencode')
    await expectConstantStatements(
      {
        ...base,
        setup: async (size) => {
          const f = await base.setup(size)
          await base.run(f, size)
          const event = f.frame.event
          if (
            event.t !== 'metadata' ||
            event.change.kind !== 'context-observation' ||
            event.change.context.status !== 'available'
          )
            throw new Error('No invented context fixture')
          f.frame = {
            ...f.frame,
            deliveryId: 'invented-context-update',
            event: {
              ...event,
              change: {
                kind: 'context-observation',
                context: {
                  ...event.change.context,
                  sample: { ...event.change.context.sample, contextRevision: 2 },
                },
              },
            },
          }
          return f
        },
      },
      1,
    )
  })
  it('recovers an unchanged idle sample on RPC replay and rejects telemetry from an old binding', async () => {
    const base = contextPin('opencode')
    const f = await base.setup(1)
    try {
      await base.run(f, 1)
      const event = f.frame.event
      if (
        event.t !== 'metadata' ||
        event.change.kind !== 'context-observation' ||
        event.change.context.status !== 'available'
      )
        throw new Error('No invented context event')
      const { t: _type, change, ...causal } = event
      const observation = { ...causal, context: change.context }
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      expect(session?.markContextOffline()).toBe(true)
      await f.replay({ ...f.snapshot, context: observation })
      expect(session?.contextObservation).toEqual(observation)

      const replacement = {
        ...f.snapshot,
        binding: { ...f.snapshot.binding, bindingVersion: 2 },
      }
      f.holdSnapshots()
      await f.requestSnapshot()
      await f.requestSnapshot()
      await f.replyPendingSnapshot(replacement, true)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'unavailable',
        revision: { bindingVersion: 2, observerGeneration: 1 },
      })
      await base.run(f, 1)
      expect(session?.contextObservation?.context.status).toBe('unavailable')
      f.frame = {
        ...f.frame,
        deliveryId: 'invented-new-binding',
        event: {
          ...event,
          change: {
            kind: 'context-observation',
            context: {
              ...event.change.context,
              sample: { ...event.change.context.sample, bindingVersion: 2, id: 'new-binding' },
            },
          },
        },
      }
      await base.run(f, 1)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { bindingVersion: 2, id: 'new-binding' },
      })
      await f.replyPendingSnapshot(f.snapshot)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { bindingVersion: 2, id: 'new-binding' },
      })
    } finally {
      await base.teardown?.(f)
    }
  })
  it.each([
    false,
    true,
  ])('retires non-causal scope on admitted generation change and recovers through verified replay (prior head=%s)', async (priorHead) => {
    const base = contextPin('opencode')
    const f = await base.setup(1)
    try {
      await base.run(f, 1)
      const event = f.frame.event
      if (
        event.t !== 'metadata' ||
        event.change.kind !== 'context-observation' ||
        event.change.context.status !== 'available'
      )
        throw new Error('No invented context event')
      const originalContext = event.change.context
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      const original = session?.contextObservation
      if (priorHead) await admitGeneration(f, 1)
      f.holdSnapshots({ ...f.snapshot, observerGeneration: 2 })
      await admitGeneration(f, 2)
      const checkpoint = await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)
      expect(checkpoint?.observerGeneration).toBe(2)
      const rows = await f.store.events.listRuntimeEvents(f.frame.sessionId)
      const stored = await f.store.sessions.getSession(f.frame.sessionId)
      f.frame = {
        ...f.frame,
        deliveryId: 'invented-obsolete-context',
        event: {
          ...event,
          change: {
            kind: 'context-observation',
            context: {
              ...originalContext,
              sample: { ...originalContext.sample, id: 'obsolete-observer', contextRevision: 2 },
            },
          },
        },
      }
      await base.run(f, 1)
      expect(session?.contextObservation).toMatchObject({
        at: original?.at,
        cursor: original?.cursor,
        context: { status: 'stale', sample: { id: 'invented-context-sample' } },
      })
      expect(await f.store.sessions.getSession(f.frame.sessionId)).toEqual(stored)
      for (const generation of [2, 3]) {
        await f.replay({ ...f.snapshot, observerGeneration: generation })
        f.frame = {
          ...f.frame,
          deliveryId: `invented-context-generation-${generation}`,
          event: {
            ...event,
            observerGeneration: generation,
            change: {
              kind: 'context-observation',
              context: {
                ...originalContext,
                sample: {
                  ...originalContext.sample,
                  id: `current-${generation}`,
                  observerGeneration: generation,
                },
              },
            },
          },
        }
        await base.run(f, 1)
        expect(session?.contextObservation?.context).toMatchObject({
          status: 'available',
          sample: { id: `current-${generation}`, observerGeneration: generation },
        })
      }
      expect(await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)).toEqual(checkpoint)
      expect(await f.store.events.listRuntimeEvents(f.frame.sessionId)).toEqual(rows)
    } finally {
      await base.teardown?.(f)
    }
  })
  it('ignores a snapshot reply started before an admitted lifecycle transition', async () => {
    const base = contextPin('opencode', false)
    const f = await base.setup(1)
    try {
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      f.holdSnapshots({ ...f.snapshot, observerGeneration: 2 })
      await admitGeneration(f, 2)
      const event = f.frame.event
      if (event.t !== 'metadata' || event.change.kind !== 'context-observation')
        throw new Error('No fixture')
      const { t: _type, change, ...causal } = event
      await f.replyPendingSnapshot({
        ...f.snapshot,
        context: { ...causal, context: change.context },
      })
      await base.run(f, 1)
      expect(session?.contextObservation).toBeUndefined()
      await f.replyPendingSnapshot({ ...f.snapshot, observerGeneration: 2 })
      f.frame = measurement(f, 2, 1, 'after-lifecycle')
      await base.run(f, 1)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { id: 'after-lifecycle', observerGeneration: 2 },
      })
    } finally {
      await base.teardown?.(f)
    }
  })
  it('keeps link loss stale despite a held old snapshot, then restores the exact idle sample on reconnect', async () => {
    const base = contextPin('opencode')
    const f = await base.setup(1)
    try {
      await base.run(f, 1)
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      const original = session?.contextObservation
      if (!session || !original) throw new Error('No invented context')
      const snapshot = { ...f.snapshot, context: original }
      f.holdSnapshots()
      await f.requestSnapshot()
      session.markContextOffline()
      await f.replyPendingSnapshot(snapshot)
      await base.run(f, 1)
      expect(session.contextObservation?.context).toMatchObject({
        status: 'stale',
        sample: { id: 'invented-context-sample' },
      })
      expect(session.contextObservation?.at).toBe(original.at)
      expect(session.contextObservation?.cursor).toEqual(original.cursor)
      await f.replay(snapshot)
      expect(session.contextObservation).toEqual(original)
      expect(await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)).toBeNull()
      expect(await f.store.events.listRuntimeEvents(f.frame.sessionId)).toEqual([])
    } finally {
      await base.teardown?.(f)
    }
  })
  it('admits a newer verified binding with reset counters despite an older ordinary head', async () => {
    const base = contextPin('opencode')
    const f = await base.setup(1)
    try {
      await f.replay({ ...f.snapshot, observerGeneration: 9 })
      f.frame = measurement(f, 9, 1, 'old-binding-native')
      await base.run(f, 1)
      await admitGeneration(f, 9)
      const head = await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)
      expect(head?.observerGeneration).toBe(9)
      f.holdSnapshots()
      await f.requestSnapshot()
      await f.requestSnapshot()
      await f.replyPendingSnapshot(
        { ...f.snapshot, binding: { ...f.snapshot.binding, bindingVersion: 2 } },
        true,
      )
      f.frame = measurement(f, 1, 2, 'new-binding-native')
      await base.run(f, 1)
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { id: 'new-binding-native', bindingVersion: 2, observerGeneration: 1 },
      })
      await f.replyPendingSnapshot({ ...f.snapshot, observerGeneration: 9 })
      f.frame = measurement(f, 9, 1, 'late-old-binding')
      await base.run(f, 1)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { id: 'new-binding-native' },
      })
      expect(await f.store.events.runtimeEventCheckpoint(f.frame.sessionId)).toEqual(head)
    } finally {
      await base.teardown?.(f)
    }
  })
  it('replaces old occupancy with a verified lower-generation unsupported binding without inventing a sample', async () => {
    const base = contextPin('opencode')
    const f = await base.setup(1)
    try {
      await f.replay({ ...f.snapshot, observerGeneration: 9 })
      f.frame = measurement(f, 9, 1, 'old-occupancy')
      await base.run(f, 1)
      const unsupported: ContextObservation = {
        at: f.snapshot.at,
        provenance: 'bootstrap',
        cursor: { segmentId: 'invented-declaration', components: { seq: 1 } },
        observerGeneration: 1,
        turnEpoch: 0,
        context: {
          version: 1,
          status: 'unsupported',
          reason: { code: 'no-channel', message: 'Invented harness has no context channel' },
        },
      }
      await f.replay({
        ...f.snapshot,
        binding: { ...f.snapshot.binding, bindingVersion: 2 },
        context: unsupported,
      })
      const session = f.reg.modules.sessions.sessions.get(f.frame.sessionId)
      expect(session?.contextObservation).toEqual(unsupported)
      expect(session?.contextObservation?.context).not.toHaveProperty('sample')
      expect(session?.contextObservation?.context).not.toHaveProperty('revision')
      expect(session?.contextUsagePercent).toBeUndefined()
      await base.run(f, 1)
      expect(session?.contextObservation).toEqual(unsupported)
      f.frame = measurement(f, 1, 2, 'supported-native-current')
      await base.run(f, 1)
      expect(session?.contextObservation?.context).toMatchObject({
        status: 'available',
        sample: { id: 'supported-native-current', bindingVersion: 2, observerGeneration: 1 },
      })
    } finally {
      await base.teardown?.(f)
    }
  })
  it('detects a planted per-session read on the admitted frame path', async () => {
    await expectArmed(pin, 1, (f) => {
      const original = f.reg.gateway.routeDaemonFrame.bind(f.reg.gateway)
      const spy = vi
        .spyOn(f.reg.gateway, 'routeDaemonFrame')
        .mockImplementation(async (...args) => {
          for (const id of f.ids) await f.store.sessions.getSession(id)
          return original(...args)
        })
      return () => spy.mockRestore()
    })
  })
})
