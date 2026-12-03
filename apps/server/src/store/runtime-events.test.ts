import { asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import type { InteractionEvent } from '@podium/protocol'
import type { ControlMessage, RuntimeEvent } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { describe, expect, it, vi } from 'vitest'
import { EventLogRetention } from '../modules/events/retention'
import { InteractionService } from '../modules/interactions/service'
import { SYSTEM_INBOX_PRINCIPAL } from '../modules/sessions/inbox'
import type { ParkedRuntimeEvent } from '../modules/sessions/projection-failure'
import {
  PROJECTION_BATCH,
  RuntimeEventGate,
  type RuntimeEventGatePorts,
  type RuntimeEventGateResult,
} from '../modules/sessions/runtime-event-gate'
import { mergeLatestTranscriptPage, mergeTranscriptItems } from '../modules/sessions/terminal'
import { SessionRegistry } from '../relay'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { RUNTIME_EVENT_LOG_KIND, type RuntimeEventLogRecord } from './events'
import { afterCommit } from './executor/executor'

function stateEvent(input: {
  at: string
  seq: number
  observerGeneration: number
  turnEpoch?: number
  provenance?: RuntimeEvent['provenance']
  segmentId?: string
  predecessorSegmentId?: string
  change?: Record<string, unknown>
}): RuntimeEvent {
  return {
    t: 'state',
    change: input.change ?? { kind: 'activity' },
    at: input.at,
    provenance: input.provenance ?? 'live',
    cursor: {
      segmentId: input.segmentId ?? 'runtime-segment',
      ...(input.predecessorSegmentId ? { predecessorSegmentId: input.predecessorSegmentId } : {}),
      components: { seq: input.seq },
    },
    observerGeneration: input.observerGeneration,
    turnEpoch: input.turnEpoch ?? 1,
  }
}

function turnEvent(input: {
  at: string
  seq: number
  turnEpoch: number
  ev: 'started' | 'completed' | 'failed'
  provenance?: RuntimeEvent['provenance']
}): RuntimeEvent {
  const ev =
    input.ev === 'failed'
      ? ({
          ev: 'failed',
          turnEpoch: input.turnEpoch,
          reason: 'provider-error',
          disposition: 'needs-human',
        } as const)
      : input.ev === 'completed'
        ? ({ ev: 'completed', turnEpoch: input.turnEpoch, verdict: 'done' } as const)
        : ({ ev: 'started', turnEpoch: input.turnEpoch, origin: 'human' } as const)
  return {
    t: 'turn',
    ev,
    at: input.at,
    provenance: input.provenance ?? 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq: input.seq } },
    observerGeneration: 1,
    turnEpoch: input.turnEpoch,
  }
}

function terminalItemEvent(input: {
  at: string
  seq: number
  item: {
    id: string
    cursor: string
    role: 'user' | 'assistant'
    text: string
    ts: string
  }
}): RuntimeEvent {
  return {
    t: 'item',
    item: { kind: 'complete', item: input.item },
    at: input.at,
    provenance: 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq: input.seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  }
}

// `null` binds without a driver (a legacy-only daemon). Not `undefined`: an
// explicit `undefined` argument takes the default and binds the driver.
async function bindContract(
  registry: SessionRegistry,
  store: SessionStore,
  onCommand: (message: ControlMessage) => void = () => {},
  driverId: string | null = 'codex-app-server',
) {
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'Host',
    hostname: 'test',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: true, agentExecution: true },
  })
  await registry.gateway.attachDaemon(store.hostMachine!.id, onCommand)
  const { sessionId } = await registry.modules.sessions.createSession({
    agentKind: 'codex',
    cwd: '/project',
  })
  const bindCompletion: Promise<void> = registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'codex app-server',
    cwd: '/project',
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
    ...(driverId ? { driverId } : {}),
  })
  await bindCompletion
  return sessionId
}

describe('durable runtime observation gate', () => {
  it('paces and resumes an interrupted 2,000-item turn-end replay before a live turn without losing order, aliases or fences', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const acks: Extract<ControlMessage, { type: 'runtimeEventAck' }>[] = []
    const committed = new Set<number>()
    const earlyAcks: string[] = []
    let interruptReplay = false
    const save = store.events.saveRuntimeEventCheckpoint.bind(store.events)
    const checkpoint = vi
      .spyOn(store.events, 'saveRuntimeEventCheckpoint')
      .mockImplementation(async (head) => {
        if (interruptReplay) throw new Error('interrupted replay commit')
        await save(head)
      })
    // A batch writes one head per commit (POD-7429), so each event's OWN row
    // says when it committed.
    const append = store.events.appendEvent.bind(store.events)
    const runtimeCommits: number[] = []
    const appended = vi.spyOn(store.events, 'appendEvent').mockImplementation(async (e, o) => {
      const id = await append(e, o)
      const payload = e.payload as RuntimeEvent | undefined
      if (e.kind === RUNTIME_EVENT_LOG_KIND && payload?.cursor) {
        afterCommit(() => {
          committed.add(Number(payload.cursor.components.seq))
        }, 'runtime-replay-test.committed-event')
      }
      return id
    })
    const saveCount = () => checkpoint.mock.calls.length
    let savesBeforeReplay = 0
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    try {
      const sessionId = await bindContract(
        registry,
        store,
        (msg) => {
          if (msg.type !== 'runtimeEventAck') return
          acks.push(msg)
          if (msg.outcome === 'committed' && !committed.has(Number(msg.deliveryId)))
            earlyAcks.push(msg.deliveryId)
        },
        'generic-pty',
      )
      const at = '2026-08-23T00:00:00.000Z'
      const send = (event: RuntimeEvent) =>
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId: String(event.cursor.components.seq),
          event,
        })
      const items = Array.from({ length: 2_000 }, (_, n) => ({
        id: `replay-${n}`,
        cursor: `native:${n}`,
        role: 'assistant' as const,
        text: `Replay message ${n}`,
        ts: new Date(Date.parse(at) + n * 1_000).toISOString(),
      }))
      await send(stateEvent({ at, seq: 1, observerGeneration: 1, provenance: 'bootstrap' }))
      await send({
        ...stateEvent({ at, seq: 2, observerGeneration: 1 }),
        t: 'transcript-reset',
        items: items.slice(0, 207),
      })
      await send(turnEvent({ at, seq: 3, turnEpoch: 1, ev: 'completed' }))
      // The first overlap changes id under a stable cursor; the second changes
      // cursor under a stable id. Both must keep their retained aliases.
      items[0] = { ...items[0]!, id: 'provider-replay-0' }
      items[1] = { ...items[1]!, cursor: 'native:rotated-1' }
      acks.length = 0
      let acksAtHeartbeat = -1
      heartbeat = setTimeout(() => {
        acksAtHeartbeat = acks.length
      }, 0)
      const replayEvent = (n: number) =>
        terminalItemEvent({ at: items[n]!.ts, seq: n + 4, item: items[n]! })
      await Promise.all(items.slice(0, 64).map((_item, n) => send(replayEvent(n))))
      interruptReplay = true
      await send(replayEvent(64))
      expect(acks).toHaveLength(64)
      expect((await store.events.runtimeEventCheckpoint(sessionId))?.cursor.components.seq).toBe(67)
      interruptReplay = false
      savesBeforeReplay = saveCount()
      const replay = items.slice(64).map((_item, n) => send(replayEvent(n + 64)))
      const liveItem = {
        id: 'live',
        cursor: 'native:live',
        role: 'assistant' as const,
        text: 'Live reply after replay',
        ts: new Date(Date.parse(at) + 3_000_000).toISOString(),
      }
      // Queue the next live turn while replay is still pending. Ingress must
      // keep its causal position through every event-loop yield.
      const live = [
        send(turnEvent({ at: liveItem.ts, seq: 2_004, turnEpoch: 2, ev: 'started' })),
        send({
          ...terminalItemEvent({ at: liveItem.ts, seq: 2_005, item: liveItem }),
          turnEpoch: 2,
        }),
        send(turnEvent({ at: liveItem.ts, seq: 2_006, turnEpoch: 2, ev: 'completed' })),
      ]
      await Promise.all([...replay, ...live])
      expect(acksAtHeartbeat).toBeGreaterThanOrEqual(0)
      expect(acksAtHeartbeat).toBeLessThan(2_000)
      expect(earlyAcks).toEqual([])
      // 1,936 queued items commit in slices of at most 32, plus the live turn's
      // three events, rather than one transaction each (POD-7429).
      expect(saveCount() - savesBeforeReplay).toBeLessThanOrEqual(Math.ceil(1_936 / 32) + 3 + 4)
      expect(acks.map((ack) => ack.deliveryId)).toEqual(
        Array.from({ length: 2_003 }, (_, n) => String(n + 4)),
      )
      expect(acks.every((ack) => ack.outcome === 'committed')).toBe(true)
      const events = await store.events.listRuntimeEvents(sessionId, 3_000)
      expect(events.map((event) => event.cursor.components.seq)).toEqual(
        Array.from({ length: 2_006 }, (_, n) => n + 1),
      )
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        observerGeneration: 1,
        turnEpoch: 2,
        closedTurnEpoch: 2,
        cursor: { components: { seq: 2_006 } },
      })
      const terminal = registry.modules.sessions.sessions.get(sessionId)!.terminal
      for (const transcript of [terminal.transcriptItems(), terminal.runtimeTranscriptItems()]) {
        expect(transcript.map((item) => item.id)).toEqual(
          [...items, liveItem].map((item) => item.id),
        )
        expect(
          mergeTranscriptItems(transcript, [
            { ...items[0]!, id: 'replay-0', cursor: 'rotated:0' },
            { ...items[1]!, id: 'rotated-1', cursor: 'native:1' },
          ]),
        ).toHaveLength(2_001)
      }
      await send(
        stateEvent({
          at: liveItem.ts,
          seq: 1,
          observerGeneration: 2,
          turnEpoch: 2,
          provenance: 'bootstrap',
          change: {
            kind: 'state_snapshot',
            state: {
              phase: 'idle',
              since: liveItem.ts,
              nativeSubagentCount: 0,
              idle: { kind: 'done' },
            },
          },
        }),
      )
      await send(
        terminalItemEvent({ at: liveItem.ts, seq: 2_007, item: { ...liveItem, text: 'stale' } }),
      )
      expect(acks.at(-1)).toMatchObject({
        outcome: 'rejected',
        rejectionReason: 'stale-observer-generation',
      })
      expect(terminal.transcriptItems().at(-1)?.text).toBe(liveItem.text)
    } finally {
      clearTimeout(heartbeat)
      checkpoint.mockRestore()
      appended.mockRestore()
      await registry.dispose()
      await store.close()
    }
  }, 120_000)

  it('decides each queued item against the head before it and commits the slice once (POD-7429)', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const acks: Extract<ControlMessage, { type: 'runtimeEventAck' }>[] = []
    try {
      const sessionId = await bindContract(
        registry,
        store,
        (msg) => {
          if (msg.type === 'runtimeEventAck') acks.push(msg)
        },
        'generic-pty',
      )
      const at = '2026-08-23T00:00:00.000Z'
      const send = (event: RuntimeEvent, deliveryId: string) =>
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId,
          event,
        })
      await send(stateEvent({ at, seq: 1, observerGeneration: 1, provenance: 'bootstrap' }), 'boot')
      const item = (n: number) => ({
        id: `slice-${n}`,
        cursor: `native:slice-${n}`,
        role: 'assistant' as const,
        text: `Slice message ${n}`,
        ts: new Date(Date.parse(at) + n * 1_000).toISOString(),
      })
      // The first item also makes the transcript available, a write of its own.
      await send(terminalItemEvent({ at, seq: 2, item: item(2) }), 'first')
      const before = (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
      const saves = vi.spyOn(store.events, 'saveRuntimeEventCheckpoint')
      acks.length = 0
      await Promise.all([
        send(terminalItemEvent({ at, seq: 3, item: item(3) }), 'a'),
        send(terminalItemEvent({ at, seq: 4, item: item(4) }), 'b'),
        // Same cursor as the event before it: decided against that event's head.
        send(terminalItemEvent({ at, seq: 4, item: item(4) }), 'b-again'),
        send({ ...terminalItemEvent({ at, seq: 5, item: item(5) }), at: 'not a time' }, 'bad-time'),
        send(
          { ...terminalItemEvent({ at, seq: 6, item: item(6) }), observerGeneration: 0 },
          'stale',
        ),
        send(terminalItemEvent({ at, seq: 7, item: item(7) }), 'c'),
      ])
      expect(saves).toHaveBeenCalledTimes(1)
      saves.mockRestore()
      expect(acks.map((ack) => [ack.deliveryId, ack.outcome, ack.rejectionReason])).toEqual([
        ['a', 'committed', undefined],
        ['b', 'committed', undefined],
        ['b-again', 'committed', undefined],
        ['bad-time', 'rejected', 'invalid-event-time'],
        ['stale', 'rejected', 'stale-observer-generation'],
        ['c', 'committed', undefined],
      ])
      const events = await store.events.listRuntimeEvents(sessionId, 100)
      expect(events.map((event) => event.cursor.components.seq)).toEqual([1, 2, 3, 4, 7])
      expect((await store.events.runtimeEventCheckpoint(sessionId))?.cursor.components.seq).toBe(7)
      // One transaction, so change capture rebuilt the session record once.
      const sessionChanges = (await store.sync.changesSince(before, 10_000)).filter(
        (change) => change.entity === 'session' && change.entityId === sessionId,
      )
      expect(sessionChanges).toHaveLength(1)
      const terminal = registry.modules.sessions.sessions.get(sessionId)!.terminal
      expect(terminal.transcriptItems().map((value) => value.id)).toEqual([
        'slice-2',
        'slice-3',
        'slice-4',
        'slice-7',
      ])
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('restores full state after a quiet restart and accepts bookkeeping after a closed turn', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store)
      const at = '2026-08-23T00:00:00.000Z'
      const send = async (event: RuntimeEvent) =>
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId: `state-${event.observerGeneration}-${event.cursor.components.seq}`,
          event,
        })
      await send(
        stateEvent({
          at,
          seq: 20,
          observerGeneration: 1,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      )
      await send(turnEvent({ at, seq: 21, turnEpoch: 1, ev: 'completed' }))
      const state = { phase: 'idle', since: at, nativeSubagentCount: 0, idle: { kind: 'done' } }
      await send(
        stateEvent({
          at,
          seq: 1,
          observerGeneration: 2,
          provenance: 'bootstrap',
          change: { kind: 'state_snapshot', state },
        }),
      )
      expect((await registry.modules.sessions.sessionById(sessionId))?.agentState).toMatchObject(
        state,
      )
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        observerGeneration: 2,
        cursor: { components: { seq: 1 } },
      })
      for (const [index, phase] of ['needs_user', 'compacting', 'unknown', 'idle'].entries()) {
        const next = {
          ...state,
          phase,
          nativeSubagentCount: phase === 'idle' ? 0 : 1,
          ...(phase === 'idle' ? {} : { nativeSubagents: [{ id: 'child-1', type: 'Explore' }] }),
        }
        await send(
          stateEvent({
            at,
            seq: index + 2,
            observerGeneration: 2,
            change: { kind: 'state_snapshot', state: next },
          }),
        )
        expect((await registry.modules.sessions.sessionById(sessionId))?.agentState).toMatchObject(
          next,
        )
      }
      const providerPosition = stateEvent({
        at,
        seq: 6,
        observerGeneration: 2,
        change: { kind: 'state_snapshot', state },
      })
      providerPosition.cursor.components.transcript = 50
      await send(providerPosition)
      const regressed = stateEvent({
        at,
        seq: 1,
        observerGeneration: 3,
        provenance: 'bootstrap',
        change: { kind: 'state_snapshot', state: { ...state, phase: 'working' } },
      })
      regressed.cursor.components.transcript = 49
      await send(regressed)
      expect((await store.events.runtimeEventCheckpoint(sessionId))?.observerGeneration).toBe(2)
      await send(
        stateEvent({
          at,
          seq: 100,
          observerGeneration: 1,
          change: { kind: 'state_snapshot', state: { ...state, phase: 'working' } },
        }),
      )
      expect((await registry.modules.sessions.sessionById(sessionId))?.agentState?.phase).toBe(
        'idle',
      )
      await send(
        stateEvent({
          at,
          seq: 1,
          observerGeneration: 3,
          provenance: 'bootstrap',
          segmentId: 'foreign',
          change: { kind: 'state_snapshot', state: { ...state, phase: 'working' } },
        }),
      )
      expect((await registry.modules.sessions.sessionById(sessionId))?.agentState?.phase).toBe(
        'idle',
      )
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('keeps legacy-only bindings authoritative without a runtime checkpoint', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store, () => {}, null)
      const initial = await registry.modules.sessions.sessionById(sessionId)
      const at = new Date(Date.parse(initial?.lastActiveAt ?? '') + 1_000).toISOString()
      const effects: string[] = []
      registry.bus.on('issue.sessionDerived', (event) => effects.push(event.kind))
      for (const phase of ['working', 'needs_user'] as const) {
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'agentState',
          sessionId,
          state: { phase, since: at, nativeSubagentCount: 0 },
        })
      }
      expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(at)
      expect(effects).toEqual(['activity', 'activity', 'turnEnd', 'attention'])
      expect(registry.modules.sessions.runtimeGateway.ready(sessionId)).toBe(false)
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toBeNull()
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('commits causal working totals without accepting the parallel daemon counter', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store)
      const initial = await registry.modules.sessions.sessionById(sessionId)
      const start = Date.parse(initial?.lastActiveAt ?? '') + 1_000
      for (const [index, kind] of [
        'prompt_submitted',
        'turn_completed',
        'prompt_submitted',
        'turn_completed',
      ].entries()) {
        const at = new Date(start + index * 1_000).toISOString()
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'agentState',
          sessionId,
          state: { phase: 'working', since: at, nativeSubagentCount: 0, workingMsTotal: 999_999 },
        })
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId: `counter-${index}`,
          event: stateEvent({ at, seq: index + 1, observerGeneration: 1, change: { kind } }),
        })
      }
      expect((await registry.modules.sessions.sessionById(sessionId))?.agentState).toMatchObject({
        phase: 'idle',
        workingMsTotal: 2_000,
      })
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('accepts a generation-one live event after an empty bootstrap snapshot', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)

    const firstLiveAfterEmptyBootstrapCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'first-live-after-empty-bootstrap',
        sessionId,
        event: stateEvent({
          at: '2026-08-30T00:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          change: { kind: 'session_started' },
        }),
      },
    )
    await firstLiveAfterEmptyBootstrapCompletion

    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(1)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      observerGeneration: 1,
      cursor: { components: { seq: 1 } },
    })

    const replacementSessionId = await bindContract(registry, store)
    const replacementLiveWithoutBootstrapCompletion: Promise<void> =
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId: 'replacement-live-without-bootstrap',
        sessionId: replacementSessionId,
        event: stateEvent({
          at: '2026-08-30T00:00:01.000Z',
          seq: 1,
          observerGeneration: 2,
        }),
      })
    await replacementLiveWithoutBootstrapCompletion
    expect(await store.events.listRuntimeEvents(replacementSessionId)).toHaveLength(0)
    expect(await store.events.runtimeEventCheckpoint(replacementSessionId)).toBeNull()

    await registry.dispose()
    await store.close()
  })

  it('keeps live-tail and completion-reconcile overlap exact after reload', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)

    const bootstrapTerminalTranscriptCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'bootstrap-terminal-transcript',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T00:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      },
    )
    await bootstrapTerminalTranscriptCompletion
    // Shape emitted by TerminalRuntime for a native Grok transcript tail: the
    // provider item identity rides inside a complete runtime item event.
    const userItem = {
      id: 'grok-message-user-1',
      cursor: 'grok:messages.jsonl:0:91',
      role: 'user' as const,
      text: 'IDLE-DC53VW',
      ts: '2026-08-23T00:00:01.000Z',
    }
    const assistantItem = {
      id: 'grok-message-assistant-1',
      cursor: 'grok:messages.jsonl:92:207',
      role: 'assistant' as const,
      text: 'Bridge control reply',
      ts: '2026-08-23T00:00:02.000Z',
    }
    const items = [userItem, assistantItem]
    // Either alias is sufficient: provider-derived ids can drift while cursors
    // stay stable, and a rewritten record can rotate its cursor under one id.
    expect(mergeTranscriptItems([{ ...userItem, id: 'derived-user-id' }], [userItem], 50)).toEqual([
      userItem,
    ])
    expect(
      mergeTranscriptItems([{ ...userItem, cursor: 'grok:old-cursor' }], [userItem], 50),
    ).toEqual([userItem])
    // An unmatched older runtime row must not displace the true newest provider
    // row after cursor-based overlap is collapsed, and hasMore reflects the two
    // logical rows rather than the three physical inputs.
    expect(
      mergeLatestTranscriptPage(
        [{ ...assistantItem, id: 'provider-derived-assistant' }],
        [
          {
            ...userItem,
            id: 'older-runtime-only',
            cursor: 'grok:older-runtime-only',
          },
          assistantItem,
        ],
        1,
      ),
    ).toEqual({ items: [assistantItem], hasMore: true })
    // The same shared merge bounds both the visible transcript and the runtime
    // overlay; the oldest row falls away while the newest rows survive.
    expect(
      mergeTranscriptItems(
        [],
        [{ ...userItem, id: 'oldest', cursor: 'grok:0' }, userItem, assistantItem],
        2,
      ),
    ).toEqual(items)
    // The production restart bound is exercised functionally without a timing
    // threshold: one over the cap retains exactly the newest 12,000 rows.
    const bounded = mergeTranscriptItems(
      [],
      Array.from({ length: 12_001 }, (_, index) => ({
        id: `bounded-${index}`,
        cursor: `bounded-cursor-${index}`,
        role: 'assistant' as const,
        text: `bounded ${index}`,
      })),
      12_000,
    )
    expect(bounded).toHaveLength(12_000)
    expect(bounded[0]?.id).toBe('bounded-1')
    expect(bounded.at(-1)?.id).toBe('bounded-12000')

    // A bridge can join two formerly separate alias roots. Both roots' old
    // aliases survive on the winner, so a later replay through the retired id
    // is absorbed rather than reopening a duplicate row.
    const bridged = mergeTranscriptItems(
      [
        {
          id: 'chain-left',
          cursor: 'chain-cursor-left',
          role: 'assistant' as const,
          text: 'left',
        },
        {
          id: 'chain-right',
          cursor: 'chain-cursor-right',
          role: 'assistant' as const,
          text: 'right',
        },
      ],
      [
        {
          id: 'chain-left',
          cursor: 'chain-cursor-right',
          role: 'assistant' as const,
          text: 'bridge',
        },
      ],
      50,
    )
    const replay = {
      id: 'chain-right',
      cursor: 'chain-cursor-new',
      role: 'assistant' as const,
      text: 'replay through retained alias',
    }
    expect(mergeTranscriptItems(bridged, [replay], 50)).toEqual([replay])
    // The real headed sequence: the tail seeds the user first; completion
    // reconciliation then overlaps that user while adding the assistant.
    const transcriptDeltaCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'transcriptDelta',
        sessionId,
        items: [userItem],
        reset: true,
      },
    )
    await transcriptDeltaCompletion
    for (const [index, item] of items.entries()) {
      const event = terminalItemEvent({ at: item.ts, seq: index + 2, item })
      const terminalItemIndexCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
        store.hostMachine!.id,
        {
          type: 'runtimeEvent',
          deliveryId: `terminal-item-${index}`,
          sessionId,
          event,
        },
      )
      await terminalItemIndexCompletion
      // An outbox replay of the same causal event is a duplicate, not a row.
      const terminalItemReplayIndexCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
        store.hostMachine!.id,
        {
          type: 'runtimeEvent',
          deliveryId: `terminal-item-replay-${index}`,
          sessionId,
          event,
        },
      )
      await terminalItemReplayIndexCompletion
    }

    // The single Store read path serves the runtime overlay from the daemon
    // transcriptRead leg or the lake; no live runtimeHistory send remains.
    const liveTranscript = await registry.modules.rpc.readTranscript(
      { sessionId, direction: 'before', limit: 50 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(liveTranscript.items).toEqual(items)
    expect(
      (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      ),
    ).toMatchObject({ transcriptAvailable: true })
    expect(await store.events.runtimeTranscriptSessionIds()).toContain(sessionId)
    expect(await store.events.listRuntimeTranscriptEvents(sessionId)).toHaveLength(2)
    const newest = await store.events.listRuntimeTranscriptEvents(sessionId, 1)
    expect(newest).toHaveLength(1)
    expect(newest[0]).toMatchObject({
      t: 'item',
      item: { kind: 'complete', item: assistantItem },
    })

    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const rehydrated = await restarted.modules.sessions.sessionById(sessionId)
    expect(rehydrated?.transcriptAvailable).toBe(true)

    const transcript = await restarted.modules.rpc.readTranscript(
      { sessionId, direction: 'before', limit: 50 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(transcript.items).toEqual(items)

    await restarted.dispose()
    await store.close()
  })

  it('never projects a rejected complete event and preserves one interrupt across restart', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const rejectedItem = {
      id: 'rejected-before-gate',
      cursor: 'grok:rejected:1',
      role: 'assistant' as const,
      text: 'must never appear',
      ts: '2026-08-23T01:00:00.000Z',
    }
    const rejectedCompleteItemCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'rejected-complete-item',
        sessionId,
        event: {
          ...terminalItemEvent({ at: rejectedItem.ts, seq: 1, item: rejectedItem }),
          observerGeneration: 2,
        },
      },
    )
    await rejectedCompleteItemCompletion
    expect(await store.events.listRuntimeTranscriptEvents(sessionId)).toEqual([])
    expect(registry.modules.sessions.transcriptFor(sessionId)).toEqual([])

    const bootstrapBeforeInterruptCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'bootstrap-before-interrupt',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T01:00:01.000Z',
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      },
    )
    await bootstrapBeforeInterruptCompletion
    const interruptItem = {
      id: 'terminal-interrupt-1',
      cursor: 'grok:interrupt:2',
      role: 'user' as const,
      text: '[Request interrupted by user]',
      ts: '2026-08-23T01:00:02.000Z',
      event: 'interrupt' as const,
    }
    const interruptEvent = terminalItemEvent({ at: interruptItem.ts, seq: 2, item: interruptItem })
    for (const deliveryId of ['interrupt-once', 'interrupt-replay']) {
      const runtimeEventCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
        store.hostMachine!.id,
        {
          type: 'runtimeEvent',
          deliveryId,
          sessionId,
          event: interruptEvent,
        },
      )
      await runtimeEventCompletion
    }
    const live = registry.modules.sessions.transcriptFor(sessionId)
    expect(live).toEqual([interruptItem])
    expect(live.some((item) => item.id === rejectedItem.id)).toBe(false)

    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const reloaded = restarted.modules.sessions.transcriptFor(sessionId)
    expect(reloaded).toEqual([interruptItem])
    expect(reloaded.some((item) => item.id === rejectedItem.id)).toBe(false)

    await restarted.dispose()
    await store.close()
  })

  it('projects causal failure detail into SessionMeta, beside the turn event', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const detail = 'API error (status 402 Payment Required): Grok Build usage balance exhausted'

    const bootstrapStateCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'bootstrap-state',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T00:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      },
    )
    await bootstrapStateCompletion
    const failureStateCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'failure-state',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T00:00:01.000Z',
          seq: 2,
          observerGeneration: 1,
          change: {
            kind: 'turn_failed',
            errorClass: 'usage_limit',
            retryable: false,
            detail,
          },
        }),
      },
    )
    await failureStateCompletion
    const failureTurnCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'failure-turn',
        sessionId,
        event: {
          t: 'turn',
          ev: {
            ev: 'failed',
            turnEpoch: 1,
            reason: 'provider-error',
            disposition: 'needs-human',
            detail,
          },
          at: '2026-08-23T00:00:01.000Z',
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 3 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      },
    )
    await failureTurnCompletion

    expect((await registry.modules.sessions.sessionById(sessionId))?.agentState).toMatchObject({
      phase: 'errored',
      error: { class: 'usage_limit', retryable: false, detail },
    })
    expect(await store.events.listRuntimeEvents(sessionId)).toContainEqual(
      expect.objectContaining({
        t: 'turn',
        ev: expect.objectContaining({ ev: 'failed', detail }),
      }),
    )

    await registry.dispose()
    await store.close()
  })

  it('owns recency/board from contract bind and enforces restart, segment, epoch, and terminal fences', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const initial = await registry.modules.sessions.sessionById(sessionId)
    expect(initial).toBeDefined()
    const legacyAt = new Date(Date.parse(initial?.lastActiveAt ?? '') + 1_000).toISOString()
    const runtimeBoard: string[] = []
    const legacyBoard: string[] = []
    registry.bus.on('issue.runtimeDerived', (event) => runtimeBoard.push(event.kind))
    registry.bus.on('issue.sessionDerived', (event) => legacyBoard.push(event.kind))

    // Contract negotiation owns the cutover even before a durable restart head.
    // Checkpoint readiness remains false until a coarse event commits.
    const agentStateCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'agentState',
        sessionId,
        state: {
          phase: 'working',
          since: legacyAt,
          nativeSubagentCount: 0,
        },
      },
    )
    await agentStateCompletion
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(
      initial?.lastActiveAt,
    )
    expect(legacyBoard).toEqual([])

    expect(registry.modules.sessions.runtimeGateway.ready(sessionId)).toBe(false)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toBeNull()
    await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'agentState',
      sessionId,
      state: {
        phase: 'needs_user',
        since: legacyAt,
        nativeSubagentCount: 0,
        need: { kind: 'question' },
      },
    })
    expect(legacyBoard).toEqual([])
    expect((await registry.modules.sessions.sessionById(sessionId))?.agentState).toEqual(
      initial?.agentState,
    )
    // This second compatibility frame also arrived before any durable runtime head.
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toBeNull()

    const bootstrap1Completion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'bootstrap-1',
        sessionId,
        event: stateEvent({
          at: legacyAt,
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
        }),
      },
    )
    await bootstrap1Completion
    expect(runtimeBoard).toEqual([])

    const firstAt = new Date(Date.parse(legacyAt) + 1_000).toISOString()
    const event1Completion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-1',
        sessionId,
        event: stateEvent({ at: firstAt, seq: 2, observerGeneration: 1 }),
      },
    )
    await event1Completion
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(firstAt)
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { components: { seq: 2 } },
    })
    expect(runtimeBoard).toEqual([])

    // After readiness, compatibility state remains ignored; the contract
    // projection alone feeds state consumers, board and recency.
    const ignoredLegacyAt = new Date(Date.parse(firstAt) + 1_000).toISOString()
    const agentStateCompletion2: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'agentState',
        sessionId,
        state: {
          phase: 'idle',
          since: ignoredLegacyAt,
          nativeSubagentCount: 0,
          idle: { kind: 'done' },
        },
      },
    )
    await agentStateCompletion2
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(firstAt)
    expect(legacyBoard).toEqual(['activity'])

    await registry.modules.sessions.runtimeGateway.replayBoardProjection()
    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await restarted.gateway.attachDaemon(store.hostMachine!.id, () => {})
    const restartedBoard: string[] = []
    restarted.bus.on('issue.runtimeDerived', (event) => restartedBoard.push(event.kind))

    const event1ReplayCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-1-replay',
        sessionId,
        event: stateEvent({
          at: firstAt,
          seq: 2,
          observerGeneration: 2,
          provenance: 'bootstrap',
        }),
      },
    )
    await event1ReplayCompletion
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      observerGeneration: 2,
      cursor: { components: { seq: 2 } },
    })

    const secondAt = new Date(
      Math.ceil((Date.parse(ignoredLegacyAt) + 1) / 1_000) * 1_000,
    ).toISOString()
    const secondAtWire = secondAt.replace('.000Z', 'Z')
    const event2Completion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-2',
        sessionId,
        event: stateEvent({ at: secondAtWire, seq: 3, observerGeneration: 2 }),
      },
    )
    await event2Completion
    expect((await restarted.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(secondAt)
    expect(restartedBoard).toEqual([])

    const fineSeen: string[] = []
    const stopFine = restarted.modules.sessions.runtimeGateway.onEvent(async (_id, event) => {
      fineSeen.push(event.t)
    })
    const runtimeFineEventCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeFineEvent',
        sessionId,
        event: {
          t: 'item',
          item: { kind: 'delta', itemId: 'item-1', textDelta: 'token' },
          at: new Date(Date.parse(secondAt) + 1_000).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
          observerGeneration: 2,
          turnEpoch: 1,
        },
      },
    )
    await runtimeFineEventCompletion
    stopFine()
    expect(fineSeen).toEqual(['item'])
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(3)
    expect(restartedBoard).toEqual([])

    const completedAt = new Date(Date.parse(secondAt) + 2_000).toISOString()
    const event3Completion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-3',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
          at: completedAt,
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
          observerGeneration: 2,
          turnEpoch: 1,
        },
      },
    )
    await event3Completion
    await restarted.modules.sessions.runtimeGateway.replayBoardProjection()
    expect(restartedBoard).toEqual(['turnEnd'])

    // The terminal fence absorbs every later arm in the closed epoch, not just
    // a duplicate turn.started edge.
    const eventAfterTerminalCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-after-terminal',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 1_000).toISOString(),
          seq: 5,
          observerGeneration: 2,
        }),
      },
    )
    await eventAfterTerminalCompletion
    // Nor may a sender skip an epoch without its immediate turn.started edge.
    const eventEpochJumpCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-epoch-jump',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 3, origin: 'human' },
          at: new Date(Date.parse(completedAt) + 2_000).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 6 } },
          observerGeneration: 2,
          turnEpoch: 3,
        },
      },
    )
    await eventEpochJumpCompletion
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(4)

    const eventTurn2Completion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-turn-2',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 2, origin: 'human' },
          at: new Date(Date.parse(completedAt) + 3_000).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 6 } },
          observerGeneration: 2,
          turnEpoch: 2,
        },
      },
    )
    await eventTurn2Completion
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(5)

    // Envelope/body epoch disagreement is rejected before it can fence a turn.
    const eventEpochMismatchCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-epoch-mismatch',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'completed', turnEpoch: 3, verdict: 'done' },
          at: new Date(Date.parse(completedAt) + 4_000).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 7 } },
          observerGeneration: 2,
          turnEpoch: 2,
        },
      },
    )
    await eventEpochMismatchCompletion

    // A replacement observer must begin with the immediate next generation's
    // bootstrap and an ordered cursor succession.
    const eventLiveResetCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-live-reset',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 5_000).toISOString(),
          seq: 8,
          observerGeneration: 3,
          turnEpoch: 2,
        }),
      },
    )
    await eventLiveResetCompletion
    const eventUnrelatedResetCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-unrelated-reset',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 6_000).toISOString(),
          seq: 1,
          observerGeneration: 3,
          turnEpoch: 2,
          provenance: 'bootstrap',
          segmentId: 'unrelated',
        }),
      },
    )
    await eventUnrelatedResetCompletion
    const eventGenerationJumpCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-generation-jump',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 7_000).toISOString(),
          seq: 1,
          observerGeneration: 5,
          turnEpoch: 2,
          provenance: 'bootstrap',
          segmentId: 'future',
          predecessorSegmentId: 'runtime-segment',
        }),
      },
    )
    await eventGenerationJumpCompletion
    expect((await store.events.runtimeEventCheckpoint(sessionId))?.observerGeneration).toBe(2)

    const eventProvenResetCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-proven-reset',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 8_000).toISOString(),
          seq: 1,
          observerGeneration: 3,
          turnEpoch: 2,
          provenance: 'bootstrap',
          segmentId: 'successor',
          predecessorSegmentId: 'runtime-segment',
        }),
      },
    )
    await eventProvenResetCompletion
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      observerGeneration: 3,
      cursor: { segmentId: 'successor', predecessorSegmentId: 'runtime-segment' },
    })
    const eventStaleGenerationCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-stale-generation',
        sessionId,
        event: stateEvent({
          at: new Date(Date.parse(completedAt) + 9_000).toISOString(),
          seq: 8,
          observerGeneration: 2,
          turnEpoch: 2,
        }),
      },
    )
    await eventStaleGenerationCompletion
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(6)

    await restarted.modules.sessions.runtimeGateway.replayBoardProjection()
    await restarted.dispose()
    await store.close()
  })

  it('rolls event, checkpoint, and session recency back together when ingress persistence fails', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const acks: Extract<ControlMessage, { type: 'runtimeEventAck' }>[] = []
    const sessionId = await bindContract(registry, store, (msg) => {
      if (msg.type === 'runtimeEventAck') acks.push(msg)
    })
    const before = (await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt ?? ''
    const rollbackBootstrapCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'rollback-bootstrap',
        sessionId,
        event: stateEvent({
          at: before,
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
        }),
      },
    )
    await rollbackBootstrapCompletion
    acks.length = 0
    const event = stateEvent({
      at: new Date(Date.parse(before) + 1_000).toISOString(),
      seq: 2,
      observerGeneration: 1,
    })
    const originalSave = store.events.saveRuntimeEventCheckpoint
    store.events.saveRuntimeEventCheckpoint = () => {
      throw new Error('injected checkpoint failure')
    }
    try {
      const rejectedIngress: Promise<RuntimeEventGateResult> =
        registry.modules.sessions.runtimeGateway.record(store.hostMachine!.id, {
          sessionId,
          event: stateEvent({
            at: new Date(Date.parse(before) + 1_000).toISOString(),
            seq: 2,
            observerGeneration: 1,
          }),
        })
      await expect(rejectedIngress).rejects.toThrow('injected checkpoint failure')
      // The actual daemon path catches the failure, but must leave its outbox
      // entry unacknowledged so reconnect can retry that same causal event.
      await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: 'failed-commit',
        event,
      })
    } finally {
      store.events.saveRuntimeEventCheckpoint = originalSave
    }
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(1)
    expect((await store.events.runtimeEventCheckpoint(sessionId))?.cursor.components.seq).toBe(1)
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(before)
    expect(acks).toEqual([])
    await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'retried-commit',
      event,
    })
    expect(acks).toEqual([
      { type: 'runtimeEventAck', deliveryId: 'retried-commit', outcome: 'committed' },
    ])
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect((await store.events.runtimeEventCheckpoint(sessionId))?.cursor.components.seq).toBe(2)

    await registry.dispose()
    await store.close()
  })

  it('replays after a server kill while an asynchronous board effect is pending', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const initial = await registry.modules.sessions.sessionById(sessionId)
    const at = new Date(Date.parse(initial?.lastActiveAt ?? '') + 1_000).toISOString()
    const crashBootstrapCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'crash-bootstrap',
        sessionId,
        event: stateEvent({
          at: (await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt ?? at,
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
        }),
      },
    )
    await crashBootstrapCompletion
    await registry.modules.sessions.runtimeGateway.replayBoardProjection()
    const baselineCursor = await store.events.runtimeEventProjectionCursor('runtime.board.v1')
    let markEffectStarted: (() => void) | undefined
    const effectStarted = new Promise<void>((resolve) => {
      markEffectStarted = resolve
    })
    const neverCompletes = new Promise<void>(() => {})
    registry.bus.on('issue.runtimeDerived', (event) => {
      if (event.kind !== 'turnEnd') return
      markEffectStarted?.()
      return neverCompletes
    })

    const crashEventCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'crash-event',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
          at,
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 2 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      },
    )
    await crashEventCompletion
    await effectStarted
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(baselineCursor)
    await store.events.appendEvent({
      ts: '2026-01-01T00:00:00Z',
      kind: 'retention.fixture',
      subject: sessionId,
    })
    const prune = await store.events.planEventPrune({ maxAgeDays: 0, maxRows: 0 })
    expect(await store.events.pruneEventBatch(prune)).toBeGreaterThan(0)
    // The pending effect's row survives retention. The bootstrap row before it
    // called no port, so the cursor may not be written past it yet (POD-6216:
    // such rows lag the fence by less than one batch) and it may survive too.
    expect((await store.events.listRuntimeEvents(sessionId)).map((event) => event.t)).toContain(
      'turn',
    )

    // Dispose without resolving the listener: this is the server-kill window.
    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await restarted.modules.sessions.runtimeGateway.replayBoardProjection()
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBeGreaterThan(
      baselineCursor,
    )
    expect((await restarted.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(at)

    await restarted.dispose()
    await store.close()
  })

  it('accepts delivery outcomes and process exits after the final turn epoch is closed', async () => {
    // The delivery report is applied off the activity log (POD-4796): it adds
    // no event row, and the exit after it is still admitted.
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)

    const exitBootstrapCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'exit-bootstrap',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T00:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
        }),
      },
    )
    await exitBootstrapCompletion
    const exitTurnCompleteCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'exit-turn-complete',
        sessionId,
        event: turnEvent({
          at: '2026-08-23T00:00:01.000Z',
          seq: 2,
          turnEpoch: 1,
          ev: 'completed',
        }),
      },
    )
    await exitTurnCompleteCompletion
    expect((await store.events.runtimeEventCheckpoint(sessionId))?.closedTurnEpoch).toBe(1)

    await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId: 'delivery-after-turn',
      sessionId,
      event: {
        t: 'delivery',
        rowId: 'already-cancelled-row',
        outcome: 'dropped',
        at: '2026-08-23T00:00:01.500Z',
        provenance: 'live',
        cursor: { segmentId: 'runtime-segment', components: { seq: 3 } },
        observerGeneration: 1,
        turnEpoch: 1,
      },
    })
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)

    const exitAfterTurnCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'exit-after-turn',
        sessionId,
        event: {
          t: 'process',
          ev: { ev: 'exited', code: null, signal: null, classification: 'crashed' },
          at: '2026-08-23T00:00:02.000Z',
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      },
    )
    await exitAfterTurnCompletion

    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(3)
    expect((await registry.modules.sessions.sessionById(sessionId))?.status).toBe('exited')

    // The relay's interaction cleanup is intentionally fire-and-forget. Let
    // that listener finish before this test closes the in-memory database.
    await new Promise((resolve) => setImmediate(resolve))
    await registry.dispose()
    await store.close()
  })

  it('starts a new drain for a request arriving during prior drain teardown', async () => {
    const sessionId = asSessionId('teardown-session')
    // A closing turn calls the board, so the cursor is written through it.
    const event = turnEvent({
      at: '2026-08-20T00:00:00.000Z',
      seq: 1,
      turnEpoch: 1,
      ev: 'completed',
    })
    let cursor = 0
    let records: RuntimeEventLogRecord[] = []
    let armed = true
    let lateReplay: Promise<void> | undefined
    let gate: RuntimeEventGate
    const events = {
      appendEvent: () => 1,
      announceEvent: () => {},
      listRuntimeEvents: () => [],
      runtimeEventCheckpoint: () => null,
      saveRuntimeEventCheckpoint: () => {},
      runtimeEventProjectionCursor: () => cursor,
      saveRuntimeEventProjectionCursor: (_projector: string, eventId: number) => {
        cursor = eventId
      },
      listRuntimeEventsAfter: (afterId: number) => {
        if (armed) {
          armed = false
          queueMicrotask(() =>
            queueMicrotask(() => {
              records = [{ id: 1, sessionId, event }]
              lateReplay = gate.replayBoardProjection()
            }),
          )
        }
        return records.filter((record) => record.id > afterId)
      },
    } as unknown as RuntimeEventGatePorts['events']
    gate = new RuntimeEventGate({
      events,
      session: () => undefined,
      persist: async () => {},
      write: async () => {},
      board: async () => {},
      now: () => 0,
      delivery: async () => {},
    })

    await gate.replayBoardProjection()
    await Promise.resolve()
    await Promise.resolve()
    if (!lateReplay) throw new Error('late replay was not scheduled')
    await lateReplay

    expect(cursor).toBe(1)
    expect(records.filter((record) => record.id > cursor)).toEqual([])
  })
  it('re-seeds the turn epoch on a live process adoption instead of fencing the stream forever', async () => {
    // THE WEDGE (POD-4360): a daemon restart adopted a surviving session whose
    // durable epoch had moved on while the previous process's tail was dropped.
    // Every later event was an "epoch jump" and the session's runtime stream
    // stayed rejected for hours — delivery outcomes included, so the inbox never
    // settled its queued rows and re-typed them on every restart.
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const t0 = Date.parse('2026-09-18T16:00:00.000Z')
    const at = (offsetMs: number): string => new Date(t0 + offsetMs).toISOString()
    const route = (deliveryId: string, event: RuntimeEvent): Promise<void> =>
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId,
        sessionId,
        event,
      })

    await route(
      'bootstrap',
      stateEvent({ at: at(0), seq: 1, observerGeneration: 1, provenance: 'bootstrap' }),
    )
    await route('started-1', turnEvent({ at: at(1_000), seq: 2, turnEpoch: 1, ev: 'started' }))
    await route('completed-1', turnEvent({ at: at(2_000), seq: 3, turnEpoch: 1, ev: 'completed' }))
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      turnEpoch: 1,
      closedTurnEpoch: 1,
    })

    // NEGATIVE CONTROL, unchanged rule: an ordinary event that skips epochs is
    // still a lost edge, not a re-seed.
    await route('jump', stateEvent({ at: at(3_000), seq: 4, observerGeneration: 1, turnEpoch: 7 }))
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(3)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({ turnEpoch: 1 })

    // The new daemon process announces itself at the epoch it durably resumed.
    const adopted: RuntimeEvent = {
      t: 'process',
      ev: { ev: 'adopted', bindingVersion: 2 },
      at: at(4_000),
      provenance: 'live',
      cursor: { segmentId: 'runtime-segment', components: { seq: 5 } },
      observerGeneration: 1,
      turnEpoch: 7,
    }
    await route('adopted', adopted)
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(4)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      turnEpoch: 7,
      closedTurnEpoch: 1,
    })

    // And the stream is alive again: activity at the re-seeded epoch is
    // committed rather than fenced.
    await route(
      'activity',
      stateEvent({ at: at(5_000), seq: 6, observerGeneration: 1, turnEpoch: 7 }),
    )
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(5)

    // A stale replay of an older adoption is still ordered out, never a re-seed
    // backwards.
    await route('adopted-replay', {
      ...adopted,
      cursor: { segmentId: 'runtime-segment', components: { seq: 5 } },
    })
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(5)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({ turnEpoch: 7 })
  })
})

describe('causal failure ownership', () => {
  const send = (
    registry: SessionRegistry,
    store: SessionStore,
    sessionId: Awaited<ReturnType<typeof bindContract>>,
    deliveryId: string,
    event: RuntimeEvent,
  ) => {
    const completion: Promise<void> = registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId,
      sessionId,
      event,
    })
    return completion
  }

  it('a state/turn-completed session owns NO failure, though it has a checkpoint', async () => {
    // THE REGRESSION. A terminal runtime-contract session emits `state` and
    // `turn/completed` and never a `turn/failed` in its life. Under the old
    // predicate its checkpoint alone claimed ownership, so its `errored`
    // recovery ask was dropped as a duplicate of a causal failure that does not
    // exist, and a session waiting on a human went silent.
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const bootstrap1Completion2: Promise<void> = send(
      registry,
      store,
      sessionId,
      'bootstrap-1',
      stateEvent({
        at: '2026-08-22T00:00:00.000Z',
        seq: 1,
        observerGeneration: 1,
        provenance: 'bootstrap',
      }),
    )
    await bootstrap1Completion2
    const state1Completion: Promise<void> = send(
      registry,
      store,
      sessionId,
      'state-1',
      stateEvent({ at: '2026-08-22T00:00:01.000Z', seq: 2, observerGeneration: 1 }),
    )
    await state1Completion
    const completed1Completion: Promise<void> = send(
      registry,
      store,
      sessionId,
      'completed-1',
      turnEvent({ at: '2026-08-22T00:00:02.000Z', seq: 3, turnEpoch: 1, ev: 'completed' }),
    )
    await completed1Completion

    const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
    // The old predicate's whole input, and it is satisfied.
    expect(checkpoint).not.toBeNull()
    expect(await store.events.hasCausalTurnFailure(sessionId, checkpoint?.turnEpoch ?? 0)).toBe(
      false,
    )
  })

  it('a LIVE turn/failed in the current turn is ownership', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const bootstrap1Completion3: Promise<void> = send(
      registry,
      store,
      sessionId,
      'bootstrap-1',
      stateEvent({
        at: '2026-08-22T00:00:00.000Z',
        seq: 1,
        observerGeneration: 1,
        provenance: 'bootstrap',
      }),
    )
    await bootstrap1Completion3
    const failed1Completion: Promise<void> = send(
      registry,
      store,
      sessionId,
      'failed-1',
      turnEvent({ at: '2026-08-22T00:00:01.000Z', seq: 2, turnEpoch: 1, ev: 'failed' }),
    )
    await failed1Completion
    const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
    expect(await store.events.hasCausalTurnFailure(sessionId, checkpoint?.turnEpoch ?? 0)).toBe(
      true,
    )
  })

  it('a failure in a PREVIOUS turn is not ownership of the current one', async () => {
    // A session that failed, recovered, and later goes `errored` through the
    // legacy path must still be able to ask: the old failure is not evidence
    // about this one.
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const bootstrap1Completion4: Promise<void> = send(
      registry,
      store,
      sessionId,
      'bootstrap-1',
      stateEvent({
        at: '2026-08-22T00:00:00.000Z',
        seq: 1,
        observerGeneration: 1,
        provenance: 'bootstrap',
      }),
    )
    await bootstrap1Completion4
    const failed1Completion2: Promise<void> = send(
      registry,
      store,
      sessionId,
      'failed-1',
      turnEvent({ at: '2026-08-22T00:00:01.000Z', seq: 2, turnEpoch: 1, ev: 'failed' }),
    )
    await failed1Completion2
    const started2Completion: Promise<void> = send(
      registry,
      store,
      sessionId,
      'started-2',
      turnEvent({ at: '2026-08-22T00:00:02.000Z', seq: 3, turnEpoch: 2, ev: 'started' }),
    )
    await started2Completion
    const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
    expect(checkpoint?.turnEpoch).toBe(2)
    expect(await store.events.hasCausalTurnFailure(sessionId, 2)).toBe(false)
    // The earlier turn's failure is still on the record; it is simply not this
    // turn's evidence.
    expect(await store.events.hasCausalTurnFailure(sessionId, 1)).toBe(true)
  })

  it('a BOOTSTRAP turn/failed is not ownership — it never minted an ask', async () => {
    // `projectBoard` materializes failures from live events only, so counting a
    // replayed failure as ownership would silence the shadow with nothing
    // standing in its place.
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const bootstrapFailedCompletion: Promise<void> = send(
      registry,
      store,
      sessionId,
      'bootstrap-failed',
      turnEvent({
        at: '2026-08-22T00:00:00.000Z',
        seq: 1,
        turnEpoch: 1,
        ev: 'failed',
        provenance: 'bootstrap',
      }),
    )
    await bootstrapFailedCompletion
    const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
    expect(checkpoint).not.toBeNull()
    expect(await store.events.hasCausalTurnFailure(sessionId, checkpoint?.turnEpoch ?? 0)).toBe(
      false,
    )
  })
})

describe('durable delivery outcome projection', () => {
  // A delivery report no longer enters the event log (POD-4796); this pins
  // the drain for a row the previous build logged but never projected.
  it('replays a logged row outcome after projection fails and advances only after settlement', async () => {
    const sessionId = asSessionId('delivery-replay')
    const event = {
      ...stateEvent({ at: '2026-09-09T00:00:00.000Z', seq: 1, observerGeneration: 1 }),
      t: 'delivery' as const,
      rowId: 'row-one',
      outcome: 'delivered' as const,
    }
    let cursor = 0
    let fail = true
    const settled: string[] = []
    const ports = {
      events: {
        runtimeEventProjectionCursor: async () => cursor,
        saveRuntimeEventProjectionCursor: async (_projector: string, id: number) => {
          cursor = id
        },
        listRuntimeEventsAfter: async (after: number) =>
          after < 1 ? [{ id: 1, sessionId, event }] : [],
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => undefined,
      persist: async () => {},
      write: async () => {},
      board: async () => {},
      now: () => 0,
      delivery: async (
        _sessionId: SessionId,
        outcome: Extract<RuntimeEvent, { t: 'delivery' }>,
      ) => {
        if (fail) throw new Error('settlement unavailable')
        settled.push(outcome.rowId)
      },
    }
    await expect(new RuntimeEventGate(ports).replayBoardProjection()).rejects.toThrow(
      'settlement unavailable',
    )
    expect(cursor).toBe(0)
    fail = false
    await new RuntimeEventGate(ports).replayBoardProjection()
    expect(cursor).toBe(1)
    expect(settled).toEqual(['row-one'])
  })
})

describe('board projection cursor writes (POD-6216)', () => {
  const sessionId = asSessionId('board-cursor')
  const at = '2026-10-17T00:00:00.000Z'
  /** A record that calls no port. */
  const quiet = (id: number): RuntimeEventLogRecord => ({
    id,
    sessionId,
    event: stateEvent({ at, seq: id, observerGeneration: 1 }),
  })
  /** A record whose projection calls the board. */
  const closing = (id: number): RuntimeEventLogRecord => ({
    id,
    sessionId,
    event: turnEvent({ at, seq: id, turnEpoch: 1, ev: 'completed' }),
  })
  const gateOver = (
    log: RuntimeEventLogRecord[],
    options: {
      onSave?: (id: number) => void
      board?: RuntimeEventGatePorts['board']
    } = {},
  ) => {
    const saves: number[] = []
    const lists: number[] = []
    let cursor = 0
    const gate: RuntimeEventGate = new RuntimeEventGate({
      events: {
        runtimeEventProjectionCursor: async () => cursor,
        saveRuntimeEventProjectionCursor: async (_projector: string, id: number) => {
          saves.push(id)
          cursor = id
          options.onSave?.(id)
        },
        listRuntimeEventsAfter: async (after: number, limit: number) => {
          lists.push(after)
          return log.filter((each) => each.id > after).slice(0, limit)
        },
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => undefined,
      persist: async () => {},
      write: async () => {},
      board: options.board ?? (async () => {}),
      now: () => 0,
      delivery: async () => {},
    })
    return { gate, saves, lists, cursor: () => cursor }
  }

  it('writes the cursor once per batch, and ends on a short batch without an empty list call', async () => {
    const log = Array.from({ length: 300 }, (_, index) => quiet(index + 1))
    log.push(closing(301))
    const { gate, saves, lists } = gateOver(log)
    await gate.replayBoardProjection()
    expect(saves).toEqual([128, 256, 301])
    expect(lists).toEqual([0, 128, 256])
  })

  it('leaves records without an effect for the batch write, and reads the cursor once', async () => {
    const log = [quiet(1), quiet(2)]
    const { gate, saves, lists } = gateOver(log)
    await gate.replayBoardProjection()
    log.push(quiet(3))
    await gate.replayBoardProjection()
    expect(saves).toEqual([])
    // The second run starts where the first stopped, not at the unwritten cursor.
    expect(lists).toEqual([0, 2])
  })

  it('writes the cursor through the last resolved record when a later effect fails', async () => {
    let fail = false
    const { gate, saves, cursor } = gateOver([closing(1), quiet(2), closing(3), quiet(4)], {
      board: async () => {
        if (fail) throw new Error('board unavailable')
        fail = true
      },
    })
    await expect(gate.replayBoardProjection()).rejects.toThrow('board unavailable')
    expect(saves).toEqual([2])
    fail = false
    await gate.replayBoardProjection()
    expect(cursor()).toBe(4)
  })

  it('drains a delivery that lands while the run writes the cursor', async () => {
    // The run's cursor write yields after its last drain found nothing more. A
    // delivery there joins the same run, so the run must drain again before it
    // ends, or the event waits for the next delivery.
    const log = [closing(1)]
    let late: Promise<void> | undefined
    const harness = gateOver(log, {
      onSave: (id) => {
        if (id !== 1) return
        log.push(closing(2))
        late = harness.gate.replayBoardProjection()
      },
    })
    await harness.gate.replayBoardProjection()
    expect(harness.saves).toEqual([1, 2])
    await late
  })

  it('applies each effect exactly once across restarts that replay unwritten records', async () => {
    const store = await openTestStore(':memory:')
    const effects: number[] = []
    const boot = () =>
      new RuntimeEventGate({
        events: store.events,
        session: () => undefined,
        persist: async () => {},
        write: async () => {},
        board: async (effect) => {
          effects.push(effect.eventId)
        },
        now: () => 0,
        delivery: async () => {},
      })
    const append = async (event: RuntimeEvent): Promise<number> =>
      await store.events.appendEvent(
        { ts: at, kind: RUNTIME_EVENT_LOG_KIND, subject: sessionId, payload: event },
        { announce: false },
      )
    try {
      // Records without an effect are projected and the cursor is not written.
      for (let seq = 1; seq <= 3; seq++)
        await append(stateEvent({ at, seq, observerGeneration: 1 }))
      await boot().replayBoardProjection()
      expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(0)
      // Restart: the replay projects them again, then the effect, once.
      const effect = await append(turnEvent({ at, seq: 4, turnEpoch: 1, ev: 'completed' }))
      const after = await append(stateEvent({ at, seq: 5, observerGeneration: 1 }))
      await boot().replayBoardProjection()
      expect(effects).toEqual([effect])
      // The run that applied the effect wrote the cursor through its last record.
      expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(after)
      // Restart again after a record without an effect: it is replayed, the
      // effect is not.
      await append(stateEvent({ at, seq: 6, observerGeneration: 1 }))
      await boot().replayBoardProjection()
      expect(effects).toEqual([effect])
      expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(after)
    } finally {
      await store.close()
    }
  })
})

/**
 * A RECORD ITS PROJECTION REFUSES (POD-7763).
 *
 * The live shape: session A's permission '0' sat in the interaction table since
 * 2026-10-01; on 2026-11-30 session B's runtime log carried an elicitation '0'
 * (event 5502591, four rows past the board cursor at 5502587). The aggregate
 * refused it as an identity collision, the drain retried it with every later
 * runtime event, and retention, fenced on the cursor, held 729k rows against a
 * 50k cap. The fixture is that shape at a smaller scale.
 */
describe('a record its board projection refuses (POD-7763)', () => {
  const at = '2026-11-30T09:52:30.000Z'
  const A = asSessionId('ab07c50f-0000-4000-8000-000000000001')
  const B = asSessionId('b6e7506f-0000-4000-8000-000000000002')
  const quiet = (id: number): RuntimeEventLogRecord => ({
    id,
    sessionId: B,
    event: stateEvent({ at, seq: id, observerGeneration: 1 }),
  })
  const closing = (id: number): RuntimeEventLogRecord => ({
    id,
    sessionId: B,
    event: turnEvent({ at, seq: id, turnEpoch: 1, ev: 'completed' }),
  })
  /** A Codex elicitation under the bare request id every connection starts at. */
  const askedZero = (sessionId: SessionId): InteractionEvent => ({
    ev: 'asked',
    interaction: {
      id: '0',
      sessionId,
      kind: 'elicitation',
      payload: { v: 1, message: 'Computer Use wants to continue', requestedSchema: {} },
      askedAt: at,
      source: 'protocol',
      answerable: 'structured',
    },
  })
  const elicitation = (seq: number): RuntimeEvent => ({
    t: 'interaction',
    ev: askedZero(B),
    at,
    provenance: 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  })
  const poison = (id: number): RuntimeEventLogRecord => ({
    id,
    sessionId: B,
    event: elicitation(id),
  })
  /** The aggregate as it answered before the fix. */
  const collision = () =>
    new TRPCError({ code: 'CONFLICT', message: 'interaction identity collision' })

  const gateOver = (
    log: RuntimeEventLogRecord[],
    ports: Pick<RuntimeEventGatePorts, 'interaction' | 'projectionParked'>,
  ) => {
    const boards: number[] = []
    let cursor = 0
    const gate = new RuntimeEventGate({
      events: {
        runtimeEventProjectionCursor: async () => cursor,
        saveRuntimeEventProjectionCursor: async (_projector: string, id: number) => {
          cursor = id
        },
        listRuntimeEventsAfter: async (after: number, limit: number) =>
          log.filter((each) => each.id > after).slice(0, limit),
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => undefined,
      persist: async () => {},
      write: async () => {},
      board: async (effect) => {
        boards.push(effect.eventId)
      },
      now: () => 0,
      delivery: async () => {},
      ...ports,
    })
    return { gate, boards, cursor: () => cursor }
  }

  it('sets a deterministically refused record aside, tells the operator once, and moves on', async () => {
    const parked: ParkedRuntimeEvent[] = []
    const { gate, boards, cursor } = gateOver([closing(1), poison(2), closing(3)], {
      interaction: async () => {
        throw collision()
      },
      projectionParked: async (record) => {
        parked.push(record)
      },
    })
    await expect(gate.replayBoardProjection()).resolves.toBeUndefined()
    expect(cursor()).toBe(3)
    expect(boards).toEqual([1, 3])
    expect(parked).toEqual([
      expect.objectContaining({
        projector: 'runtime.board.v1',
        eventId: 2,
        sessionId: B,
        eventKind: 'interaction.asked',
        at,
        error: expect.stringContaining('interaction identity collision'),
      }),
    ])
  })

  it('lets timers and I/O run between batches of a long backlog', async () => {
    // The store answers synchronously, so without a yield the whole backlog
    // ran as one microtask chain and held the server's event loop.
    const log = Array.from({ length: PROJECTION_BATCH * 3 + 1 }, (_, index) => quiet(index + 1))
    const { gate, cursor } = gateOver(log, {})
    const batchesSeenByTimers: number[] = []
    const watch = setInterval(() => batchesSeenByTimers.push(cursor()), 0)
    try {
      await gate.replayBoardProjection()
    } finally {
      clearInterval(watch)
    }
    // Records without effects save the cursor once per batch.
    expect(cursor()).toBe(PROJECTION_BATCH * 3)
    // A timer ran while the drain was still short of the tail.
    expect(batchesSeenByTimers.some((seen) => seen < PROJECTION_BATCH * 3)).toBe(true)
  })

  it('keeps a transient failure in place and replays it, without setting it aside', async () => {
    let down = true
    const parked: ParkedRuntimeEvent[] = []
    const seen: string[] = []
    const { gate, cursor } = gateOver([closing(1), poison(2), closing(3)], {
      interaction: async (input) => {
        if (down) throw new Error('SQLITE_BUSY: database is locked')
        seen.push(input.ev.ev)
      },
      projectionParked: async (record) => {
        parked.push(record)
      },
    })
    await expect(gate.replayBoardProjection()).rejects.toThrow('SQLITE_BUSY')
    expect(cursor()).toBe(1)
    down = false
    await gate.replayBoardProjection()
    expect(cursor()).toBe(3)
    expect(seen).toEqual(['asked'])
    expect(parked).toEqual([])
  })

  it('does not move past a record until its account is written', async () => {
    let recording = false
    const parked: number[] = []
    const { gate, cursor } = gateOver([closing(1), poison(2), closing(3)], {
      interaction: async () => {
        throw collision()
      },
      projectionParked: async (record) => {
        if (!recording) throw new Error('notice write failed')
        parked.push(record.eventId)
      },
    })
    await expect(gate.replayBoardProjection()).rejects.toThrow('notice write failed')
    expect(cursor()).toBe(1)
    recording = true
    await gate.replayBoardProjection()
    expect(cursor()).toBe(3)
    expect(parked).toEqual([2])
  })

  it.each([
    ['the aggregate refuses the clash (the stall, now set aside)', 'refuses'],
    ['the aggregate places the clashing ask in its own row', 'places'],
  ] as const)('passes the clashing event and lets retention drain in bounded slices: %s', async (_name, aggregate) => {
    const store = await openTestStore(':memory:')
    try {
      const interactions = new InteractionService({
        store: store.interactions,
        now: () => at,
        deliver: async () => ({ ok: true, via: 'menu', choices: [] }),
        readTranscript: async () => ({ items: [] }),
        policyPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
      })
      // Session A has owned '0' since 2026-10-01.
      await interactions.onInteractionResolved({ sessionId: A, ev: askedZero(A) })
      const append = async (event: RuntimeEvent): Promise<number> =>
        await store.events.appendEvent(
          {
            ts: new Date().toISOString(),
            kind: RUNTIME_EVENT_LOG_KIND,
            subject: B,
            payload: event,
          },
          { announce: false },
        )
      // The log the stall left: the cursor four rows short of B's '0', and a
      // long tail of runtime rows behind it that retention could not take.
      const ROWS = 1_500
      const CAP = 100
      const BATCH = 50
      const ids: number[] = []
      for (let seq = 1; seq <= ROWS; seq++)
        ids.push(
          await append(
            seq === 21 ? elicitation(seq) : stateEvent({ at, seq, observerGeneration: 1 }),
          ),
        )
      const poisonId = ids[20] as number
      const stuckAt = ids[16] as number
      await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', stuckAt, at)

      const slices: number[] = []
      const retention = new EventLogRetention(
        {
          planEventPrune: async (opts) =>
            await store.events.planEventPrune({ ...opts, maxRows: CAP }),
          pruneEventBatch: async (plan, batchSize) => {
            const deleted = await store.events.pruneEventBatch(plan, batchSize)
            slices.push(deleted)
            return deleted
          },
        },
        { batchSize: BATCH },
      )
      const remaining = async () =>
        (await store.events.listEventsSince(0, { limit: ROWS * 2 })).map((each) => each.id)

      // THE STALL: retention takes only the runtime rows the cursor has passed.
      await retention.pruneNow()
      const runtimeLeft = new Set(await remaining())
      expect(ids.filter((id) => runtimeLeft.has(id))).toEqual(ids.filter((id) => id > stuckAt))

      const parked: ParkedRuntimeEvent[] = []
      const gate = new RuntimeEventGate({
        events: store.events,
        session: () => undefined,
        persist: async () => {},
        write: async () => {},
        board: async () => {},
        now: () => 0,
        delivery: async () => {},
        interaction: async (input) => {
          if (aggregate === 'refuses' && input.sessionId === B) throw collision()
          await interactions.onInteractionResolved(input)
        },
        projectionParked: async (record) => {
          parked.push(record)
        },
      })
      await gate.replayBoardProjection()

      // Past the clash. Records without a board effect wait for the batch
      // write, so the durable cursor sits at most a batch short of the tail.
      const cursor = await store.events.runtimeEventProjectionCursor('runtime.board.v1')
      expect(cursor).toBeGreaterThan(poisonId)
      expect((ids.at(-1) as number) - cursor).toBeLessThan(PROJECTION_BATCH)
      if (aggregate === 'refuses') {
        expect(parked.map((each) => each.eventId)).toEqual([poisonId])
      } else {
        expect(parked).toEqual([])
        expect(await store.interactions.get(`0@${B}`)).toMatchObject({ sessionId: B })
      }
      expect(await store.interactions.get('0')).toMatchObject({ sessionId: A })

      // THE DRAIN: down to the cap, never more than a batch per unit.
      slices.length = 0
      await retention.pruneNow()
      expect(await remaining()).toHaveLength(CAP)
      expect(slices.length).toBeGreaterThan(1)
      expect(Math.max(...slices)).toBeLessThanOrEqual(BATCH)
    } finally {
      await store.close()
    }
  })
})

describe('a delivery report is a fact about one message (POD-4796)', () => {
  // The daemon replays the reports its fsynced outbox still holds after a link
  // cut or a restart, stamped with the generation, cursor and turn epoch they
  // were minted under. None of those fences may drop one.
  const report = (input: {
    rowId: string
    outcome?: 'delivered' | 'failed' | 'dropped'
    observerGeneration: number
    seq: number
    turnEpoch: number
    provenance?: RuntimeEvent['provenance']
  }): Extract<RuntimeEvent, { t: 'delivery' }> => ({
    t: 'delivery',
    rowId: input.rowId,
    outcome: input.outcome ?? 'delivered',
    at: '2026-09-28T10:00:00.000Z',
    provenance: input.provenance ?? 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq: input.seq } },
    observerGeneration: input.observerGeneration,
    turnEpoch: input.turnEpoch,
  })

  it('applies a report behind every activity fence, and never moves the checkpoint', async () => {
    const sessionId = asSessionId('delivery-fences')
    // Generation 2, cursor 50, turn 5 open and turn 4 closed.
    const checkpoint = {
      sessionId,
      observerGeneration: 2,
      cursor: { segmentId: 'runtime-segment', components: { seq: 50 } },
      turnEpoch: 5,
      closedTurnEpoch: 4,
      updatedAt: '2026-09-28T09:00:00.000Z',
    }
    const applied: Array<Extract<RuntimeEvent, { t: 'delivery' }>> = []
    const appendEvent = vi.fn(async () => 1)
    const saveRuntimeEventCheckpoint = vi.fn(async () => {})
    const write = vi.fn(async () => {})
    const recordRuntimeActivity = vi.fn(() => true)
    const gate = new RuntimeEventGate({
      events: {
        runtimeEventCheckpoint: async () => checkpoint,
        appendEvent,
        saveRuntimeEventCheckpoint,
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => ({
        sessionId,
        status: 'hibernated',
        recordRuntimeActivity,
        recordOomKill: () => {},
      }),
      persist: async () => {},
      write,
      board: async () => {},
      now: () => 0,
      delivery: async (_sessionId, event) => {
        applied.push(event)
      },
    })
    const cases = {
      'an older observer generation': report({
        rowId: 'stale-generation',
        observerGeneration: 1,
        seq: 60,
        turnEpoch: 5,
      }),
      'a generation jump': report({
        rowId: 'generation-jump',
        observerGeneration: 4,
        seq: 60,
        turnEpoch: 5,
      }),
      'an older cursor': report({
        rowId: 'older-cursor',
        observerGeneration: 2,
        seq: 3,
        turnEpoch: 5,
      }),
      'the same cursor again': report({
        rowId: 'same-cursor',
        observerGeneration: 2,
        seq: 50,
        turnEpoch: 5,
      }),
      'a closed turn': report({
        rowId: 'closed-turn',
        observerGeneration: 2,
        seq: 60,
        turnEpoch: 4,
      }),
      'an older turn': report({
        rowId: 'older-turn',
        observerGeneration: 2,
        seq: 60,
        turnEpoch: 1,
      }),
      'a turn not yet started here': report({
        rowId: 'epoch-jump',
        observerGeneration: 2,
        seq: 60,
        turnEpoch: 9,
      }),
      'a bootstrap replay': report({
        rowId: 'bootstrap',
        observerGeneration: 2,
        seq: 60,
        turnEpoch: 5,
        provenance: 'bootstrap',
      }),
    }
    for (const [name, event] of Object.entries(cases)) {
      expect(await gate.record(sessionId, event), name).toEqual({ kind: 'delivery-applied' })
    }
    expect(applied.map((event) => event.rowId)).toEqual(
      Object.values(cases).map((event) => event.rowId),
    )
    // Not activity: no event row, no checkpoint move, no recency.
    expect(appendEvent).not.toHaveBeenCalled()
    expect(saveRuntimeEventCheckpoint).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(recordRuntimeActivity).not.toHaveBeenCalled()
  })

  it('rejects a report for a session this server does not hold, and leaves a failed apply unacknowledged', async () => {
    const sessionId = asSessionId('delivery-owner')
    const gate = new RuntimeEventGate({
      events: {
        runtimeEventCheckpoint: async () => null,
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => undefined,
      persist: async () => {},
      write: async () => {},
      board: async () => {},
      now: () => 0,
      delivery: async () => {
        throw new Error('must not apply')
      },
    })
    expect(
      await gate.record(
        sessionId,
        report({ rowId: 'x', observerGeneration: 1, seq: 1, turnEpoch: 0 }),
      ),
    ).toEqual({ kind: 'rejected', reason: 'unknown-session' })
    const failing = new RuntimeEventGate({
      events: {
        runtimeEventCheckpoint: async () => null,
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => ({
        sessionId,
        status: 'live',
        recordRuntimeActivity: () => true,
        recordOomKill: () => {},
      }),
      persist: async () => {},
      write: async () => {},
      board: async () => {},
      now: () => 0,
      delivery: async () => {
        throw new Error('store unavailable')
      },
    })
    // Thrown, not acknowledged: the daemon's outbox resends it.
    await expect(
      failing.record(
        sessionId,
        report({ rowId: 'x', observerGeneration: 1, seq: 1, turnEpoch: 0 }),
      ),
    ).rejects.toThrow('store unavailable')
  })

  it('settles a typed message from a report replayed after a reconnect, once, and acks every copy', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const commands: ControlMessage[] = []
    try {
      const sessionId = await bindContract(registry, store, (message) => commands.push(message))
      const route = (deliveryId: string, event: RuntimeEvent): Promise<void> =>
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          deliveryId,
          sessionId,
          event,
        })
      const acks = (deliveryId: string) =>
        commands.filter(
          (message) => message.type === 'runtimeEventAck' && message.deliveryId === deliveryId,
        )
      const at = '2026-09-28T10:00:00.000Z'
      // Generation 1 runs and closes turn 1; a reconnect replaces it with
      // generation 2, whose bootstrap restores state.
      await route(
        'g1-start',
        stateEvent({
          at,
          seq: 1,
          observerGeneration: 1,
          turnEpoch: 0,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      )
      await route('g1-turn', turnEvent({ at, seq: 2, turnEpoch: 1, ev: 'started' }))
      await route('g1-done', turnEvent({ at, seq: 3, turnEpoch: 1, ev: 'completed' }))
      await route(
        'g2-bootstrap',
        stateEvent({
          at,
          seq: 4,
          observerGeneration: 2,
          turnEpoch: 1,
          provenance: 'bootstrap',
          change: {
            kind: 'state_snapshot',
            state: { phase: 'idle', since: at, nativeSubagentCount: 0 },
          },
        }),
      )
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        observerGeneration: 2,
        closedTurnEpoch: 1,
      })
      const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
      const logged = (await store.events.listRuntimeEvents(sessionId)).length

      await registry.modules.sessions.queueText({
        writer: registry.modules.sessions.serverWriter,
        sessionId,
        text: 'typed before the cut',
      })
      const forwarded = await vi.waitFor(() => {
        const request = commands.find(
          (message): message is Extract<ControlMessage, { type: 'runtimeDurableSendRequest' }> =>
            message.type === 'runtimeDurableSendRequest' &&
            message.text.includes('typed before the cut'),
        )
        if (!request) throw new Error('the message has not reached the driver yet')
        return request
      })
      expect(await store.sync.listQueuedMessages(sessionId)).toHaveLength(1)

      // The report the daemon minted under generation 1, in the closed turn,
      // at a cursor the checkpoint has passed.
      const replayed = report({
        rowId: forwarded.rowId,
        observerGeneration: 1,
        seq: 2,
        turnEpoch: 1,
      })
      await route('replay-1', replayed)
      expect(acks('replay-1')).toEqual([expect.objectContaining({ outcome: 'committed' })])
      expect(await store.sync.listQueuedMessages(sessionId)).toEqual([])

      // Resent (the ack was lost): acknowledged again, changes nothing. A late
      // contradicting report cannot move a settled message backwards either.
      await route('replay-2', replayed)
      await route('late-failure', { ...replayed, outcome: 'failed', reason: 'late' })
      expect(acks('replay-2')).toEqual([expect.objectContaining({ outcome: 'committed' })])
      expect(acks('late-failure')).toEqual([expect.objectContaining({ outcome: 'committed' })])
      expect((await registry.modules.sessions.state.draftText(sessionId)) ?? '').toBe('')

      // Off the activity timeline: nothing logged, the checkpoint unmoved.
      expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(logged)
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toEqual(checkpoint)
    } finally {
      await new Promise((resolve) => setImmediate(resolve))
      await registry.dispose()
      await store.close()
    }
  })
})

it('projects metadata after a closed turn, preserves recency, and deduplicates durable replay', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  try {
    const sessionId = await bindContract(registry, store)
    const gateway = registry.modules.sessions.runtimeGateway
    const at = '2026-09-15T00:00:00.000Z'
    await gateway.record(store.hostMachine!.id, {
      sessionId,
      event: turnEvent({ at, seq: 1, turnEpoch: 1, ev: 'started', provenance: 'bootstrap' }),
    })
    await gateway.record(store.hostMachine!.id, {
      sessionId,
      event: turnEvent({ at, seq: 2, turnEpoch: 1, ev: 'completed' }),
    })
    const before = (await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt
    const event: RuntimeEvent = {
      t: 'metadata',
      change: { kind: 'context', source: 'transcript', percent: 42 },
      at: '2099-09-16T00:00:00.000Z',
      provenance: 'live',
      cursor: { segmentId: 'runtime-segment', components: { seq: 3 } },
      observerGeneration: 1,
      turnEpoch: 1,
    }
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event })).toMatchObject({
      kind: 'accepted',
    })
    await gateway.replayBoardProjection()
    expect(
      await registry.modules.sessions.liveTopics.snapshot('session.condition', sessionId),
    ).toMatchObject({ contextUsagePercent: 42 })
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(before)
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event })).toMatchObject({
      kind: 'duplicate',
    })
    await gateway.replayBoardProjection()
    expect(
      await registry.modules.sessions.liveTopics.snapshot('session.condition', sessionId),
    ).toMatchObject({ contextUsagePercent: 42 })
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(before)
  } finally {
    await registry.dispose()
    await store.close()
  }
})

it('admits native bootstrap after the same session early metadata prefix', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  try {
    const sessionId = await bindContract(registry, store)
    const gateway = registry.modules.sessions.runtimeGateway
    const at = '2026-09-15T00:00:00.000Z'
    const metadata: RuntimeEvent = {
      t: 'metadata',
      change: { kind: 'title', source: 'native', title: 'Early title' },
      at,
      provenance: 'live',
      observerGeneration: 1,
      turnEpoch: 0,
      cursor: { segmentId: 'driver:process', components: { seq: 1 } },
    }
    expect(
      await gateway.record(store.hostMachine!.id, { sessionId, event: metadata }),
    ).toMatchObject({ kind: 'accepted' })
    const seed: RuntimeEvent = {
      t: 'item',
      item: {
        kind: 'complete',
        item: {
          id: 'first-user',
          role: 'user',
          text: 'First real prompt',
          ts: at,
        },
      },
      at,
      provenance: 'bootstrap',
      observerGeneration: 1,
      turnEpoch: 0,
      cursor: { segmentId: 'driver:process', components: { seq: 2 } },
    }
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event: seed })).toMatchObject({
      kind: 'accepted',
    })
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event: seed })).toMatchObject({
      kind: 'duplicate',
    })
    const native: RuntimeEvent = {
      ...stateEvent({ at, seq: 3, observerGeneration: 1, turnEpoch: 0, provenance: 'bootstrap' }),
      cursor: {
        segmentId: 'native',
        predecessorSegmentId: 'driver:process',
        components: { seq: 3 },
      },
    }
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event: native })).toMatchObject(
      {
        kind: 'accepted',
      },
    )
    await gateway.replayBoardProjection()
  } finally {
    await registry.dispose()
    await store.close()
  }
})

it('restores metadata through the actual bind snapshot RPC on reconnect without compatibility frames', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  let percent = 33
  let seq = 1
  const at = '2025-01-01T00:00:00.000Z'
  const replies: Promise<void>[] = []
  try {
    const sessionId = await bindContract(registry, store, (message) => {
      if (message.type !== 'runtimeSnapshotRequest') return
      const event = {
        t: 'metadata' as const,
        change: { kind: 'context' as const, source: 'transcript' as const, percent },
        at,
        provenance: 'live' as const,
        observerGeneration: 1,
        turnEpoch: 0,
        cursor: { segmentId: 'native', components: { seq } },
      }
      replies.push(
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeSnapshotResult',
          requestId: message.requestId,
          sessionId: message.sessionId,
          result: {
            snapshot: {
              binding: {
                sessionId: message.sessionId,
                driver: 'generic-pty',
                family: 'terminal',
                harness: 'codex',
                workdir: '/project',
                resume: null,
                process: { key: 'process' },
                bindingVersion: 1,
              },
              state: {},
              cursor: event.cursor,
              observerGeneration: 1,
              turnEpoch: 0,
              interactions: [],
              metadata: [event],
              at,
            },
          },
        }),
      )
    })
    await vi.waitFor(async () =>
      expect(
        await registry.modules.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        contextUsagePercent: 33,
      }),
    )
    const before = (await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt
    percent = 0
    seq = 2
    await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/project',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      driverId: 'generic-pty',
    })
    await vi.waitFor(async () =>
      expect(
        await registry.modules.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        contextUsagePercent: 0,
      }),
    )
    expect((await registry.modules.sessions.sessionById(sessionId))?.lastActiveAt).toBe(before)
  } finally {
    await Promise.all(replies)
    await registry.dispose()
    await store.close()
  }
})
describe('durable transcript replacement windows', () => {
  it.each([
    false,
    true,
  ])('removes stale overlays across reset, mixed carriage and restart (empty=%s)', async (empty) => {
    const store = await openTestStore(':memory:')
    let registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store, () => {}, null)
      const at = '2026-08-23T00:00:00.000Z'
      const old = {
        id: 'old',
        cursor: 'old-native',
        role: 'assistant' as const,
        text: 'removed',
        ts: at,
      }
      const kept = {
        id: 'kept',
        cursor: 'rotated-native',
        role: 'assistant' as const,
        text: 'kept',
        ts: at,
      }
      const replacement = empty ? [] : [kept]
      const send = async (event: RuntimeEvent) =>
        registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId: 'reset-' + event.cursor.components.seq,
          event,
        })
      await send(stateEvent({ at, seq: 1, observerGeneration: 1, provenance: 'bootstrap' }))
      await send(terminalItemEvent({ at, seq: 2, item: old }))
      await send(turnEvent({ at, seq: 3, turnEpoch: 1, ev: 'completed' }))
      const reset: RuntimeEvent = {
        ...stateEvent({ at, seq: 4, observerGeneration: 1, provenance: 'bootstrap' }),
        t: 'transcript-reset',
        items: replacement,
        ...(empty ? {} : { tail: kept.cursor }),
      }
      await send(reset)
      await send(reset) // durable outbox replay is harmless
      expect(registry.modules.sessions.transcriptFor(sessionId)).toEqual(replacement)
      await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'transcriptDelta',
        sessionId,
        items: replacement,
        reset: true,
      })
      expect(registry.modules.sessions.transcriptFor(sessionId)).toEqual(replacement)
      expect(
        (await store.events.listRuntimeTranscriptEvents(sessionId)).map((event) => event.t),
      ).toEqual(['item', 'transcript-reset'])
      await registry.dispose()
      registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      expect(registry.modules.sessions.transcriptFor(sessionId)).toEqual(replacement)
      const page = await registry.modules.rpc.readTranscript(
        { sessionId, direction: 'before', limit: 50 },
        { kind: 'user', id: firstAdminMemberId() },
      )
      expect(page.items).toEqual(replacement)
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})

it('projects native binding receipts after a closed turn and restores the projection on replay', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  try {
    const sessionId = await bindContract(registry, store)
    const at = '2026-09-18T00:00:00.000Z'
    const send = (event: RuntimeEvent) =>
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `native-${event.cursor.components.seq}`,
        event,
      })
    await send(turnEvent({ at, seq: 1, turnEpoch: 1, ev: 'started' }))
    await send(turnEvent({ at, seq: 2, turnEpoch: 1, ev: 'completed' }))
    const event: RuntimeEvent = {
      t: 'binding',
      resume: { kind: 'codex-thread', value: 'native-thread' },
      confidence: 'exact',
      ackRequested: true,
      bindingVersion: 1,
      at,
      provenance: 'live',
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { segmentId: 'runtime-segment', components: { seq: 3 } },
    }
    await send(event)
    await registry.modules.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.modules.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
    await send(event)
    await registry.modules.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.modules.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
    await send({
      ...event,
      resume: { kind: 'codex-thread', value: 'wrong-generation' },
      observerGeneration: 0,
      cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
    })
    await registry.modules.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.modules.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
  } finally {
    await registry.dispose()
    await store.close()
  }
})

it('retains the binding projection cursor when receipt persistence fails', async () => {
  let cursor = 0
  let fail = true
  const sessionId = asSessionId('binding-retry')
  const event: RuntimeEvent = {
    t: 'binding',
    resume: { kind: 'codex-thread', value: 'native' },
    confidence: 'exact',
    bindingVersion: 1,
    ackRequested: true,
    at: '2026-09-18T00:00:00.000Z',
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 0,
    cursor: { segmentId: 'native', components: { seq: 1 } },
  }
  const projected: string[] = []
  const ports: RuntimeEventGatePorts = {
    events: {
      runtimeEventProjectionCursor: async () => cursor,
      saveRuntimeEventProjectionCursor: async (_name: string, next: number) => {
        cursor = next
      },
      listRuntimeEventsAfter: async (after: number) =>
        after < 1 ? [{ id: 1, sessionId, event }] : [],
    } as unknown as RuntimeEventGatePorts['events'],
    session: () => undefined,
    persist: async () => {},
    write: async () => {},
    board: async () => {},
    now: () => 0,
    delivery: async () => {},
    binding: async (_id, receipt) => {
      if (fail) throw new Error('binding persistence unavailable')
      projected.push(receipt.resume.value)
    },
  }
  await expect(new RuntimeEventGate(ports).replayBoardProjection()).rejects.toThrow(
    'binding persistence unavailable',
  )
  expect(cursor).toBe(0)
  fail = false
  await new RuntimeEventGate(ports).replayBoardProjection()
  expect(cursor).toBe(1)
  expect(projected).toEqual(['native'])
})

/**
 * A FINISHED TURN READS FINISHED (POD-4641).
 *
 * Each case replays the order a real driver emits at a turn boundary, taken
 * from the acceptance run's stored runtime events, and then queues a follow-up.
 * The session must read idle once the turn's own end arrives, and the follow-up
 * must be handed to the daemon.
 */
describe("a finished turn ends the session's working state (POD-4641)", () => {
  const at = (second: number) => new Date(Date.UTC(2026, 8, 23, 7, 31, second)).toISOString()

  async function bindDriver(agentKind: 'opencode' | 'grok' | 'claude-code', driverId: string) {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const commands: ControlMessage[] = []
    await store.machines.upsertMachine({
      id: store.hostMachine!.id,
      name: 'Host',
      hostname: 'test',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: true },
    })
    await registry.gateway.attachDaemon(store.hostMachine!.id, (message) => commands.push(message))
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind,
      cwd: '/project',
    })
    await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: agentKind,
      cwd: '/project',
      agentKind,
      geometry: { cols: 80, rows: 24 },
      driverId,
    })
    let seq = 0
    const send = async (
      body: Record<string, unknown>,
      input: {
        turnEpoch: number
        second: number
        provenance?: RuntimeEvent['provenance']
        observerGeneration?: number
      },
    ) => {
      seq += 1
      const event = {
        ...body,
        at: at(input.second),
        provenance: input.provenance ?? 'live',
        cursor: { segmentId: `${driverId}-segment`, components: { seq } },
        observerGeneration: input.observerGeneration ?? 1,
        turnEpoch: input.turnEpoch,
      } as unknown as RuntimeEvent
      await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `${driverId}-${seq}`,
        event,
      })
    }
    const phase = async () =>
      (await registry.modules.sessions.sessionById(sessionId))?.agentState?.phase
    const forwarded = (text: string) =>
      // Either custody frame hands the row to the daemon's driver.
      commands.filter(
        (message) =>
          (message.type === 'runtimeSendRequest' || message.type === 'runtimeDurableSendRequest') &&
          message.sessionId === sessionId &&
          JSON.stringify(message).includes(JSON.stringify(text)),
      )
    return { store, registry, sessionId, send, phase, forwarded }
  }

  async function expectFollowUpForwarded(driver: Awaited<ReturnType<typeof bindDriver>>) {
    await driver.registry.modules.sessions.queueText({
      writer: driver.registry.modules.sessions.serverWriter,
      sessionId: driver.sessionId,
      text: 'the follow-up',
    })
    await vi.waitFor(() => expect(driver.forwarded('the follow-up')).toHaveLength(1))
  }

  it('server family (opencode-server, headless): the idle state after turn/completed is accepted', async () => {
    const driver = await bindDriver('opencode', 'opencode-server')
    try {
      await driver.send(
        { t: 'state', change: { kind: 'session_started' } },
        { turnEpoch: 0, second: 12, provenance: 'bootstrap' },
      )
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
        { turnEpoch: 1, second: 13 },
      )
      await driver.send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 1, second: 14 })
      expect(await driver.phase()).toBe('working')
      // opencode's closeTurn: the turn verdict FIRST, then the state it folds.
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
        { turnEpoch: 1, second: 18 },
      )
      await driver.send(
        { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
        { turnEpoch: 1, second: 18 },
      )
      expect(await driver.phase()).toBe('idle')
      await expectFollowUpForwarded(driver)
    } finally {
      await driver.registry.dispose()
    }
  })

  it('server family: an interrupted turn and a failed turn also land their final state', async () => {
    const driver = await bindDriver('opencode', 'opencode-server')
    try {
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
        { turnEpoch: 1, second: 1 },
      )
      await driver.send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 1, second: 2 })
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' } },
        { turnEpoch: 1, second: 3 },
      )
      await driver.send(
        { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'interrupted' } } },
        { turnEpoch: 1, second: 3 },
      )
      expect(await driver.phase()).toBe('idle')
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
        { turnEpoch: 2, second: 4 },
      )
      await driver.send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 5 })
      expect(await driver.phase()).toBe('working')
      await driver.send(
        {
          t: 'turn',
          ev: { ev: 'failed', turnEpoch: 2, reason: 'provider-error', disposition: 'retryable' },
        },
        { turnEpoch: 2, second: 6 },
      )
      await driver.send(
        {
          t: 'state',
          change: { kind: 'turn_failed', errorClass: 'provider-error', retryable: true },
        },
        { turnEpoch: 2, second: 6 },
      )
      expect(await driver.phase()).toBe('errored')
    } finally {
      await driver.registry.dispose()
    }
  })

  it('terminal family (grok generic-pty, headed): a poll "working" inside the closed turn does not reopen it', async () => {
    const driver = await bindDriver('grok', 'generic-pty')
    const snapshot = (phase: string, second: number) => ({
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: {
          phase,
          since: at(second),
          nativeSubagentCount: 0,
          stateSource: 'poll',
          ...(phase === 'idle' ? { idle: { kind: 'done' } } : {}),
        },
        at: at(second),
      },
    })
    try {
      await driver.send(snapshot('idle', 1), { turnEpoch: 0, second: 1, provenance: 'bootstrap' })
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
        { turnEpoch: 1, second: 2 },
      )
      await driver.send(snapshot('working', 2), { turnEpoch: 1, second: 2 })
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
        { turnEpoch: 1, second: 4 },
      )
      await driver.send(snapshot('idle', 4), { turnEpoch: 1, second: 4 })
      expect(await driver.phase()).toBe('idle')
      // The acceptance run's event 603848: a live poll snapshot a minute after
      // the turn closed, same epoch, no turn/started before it.
      await driver.send(snapshot('working', 60), { turnEpoch: 1, second: 60 })
      expect(await driver.phase()).toBe('idle')
      await expectFollowUpForwarded(driver)
      // A real next turn still opens with its own edge and reads working.
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
        { turnEpoch: 2, second: 61 },
      )
      await driver.send(snapshot('working', 61), { turnEpoch: 2, second: 61 })
      expect(await driver.phase()).toBe('working')
    } finally {
      await driver.registry.dispose()
    }
  })

  it('terminal family (claude-code generic-pty, headed): an interrupted turn the driver reports goes idle', async () => {
    const driver = await bindDriver('claude-code', 'generic-pty')
    const snapshot = (phase: string, second: number, idle?: string) => ({
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: {
          phase,
          since: at(second),
          nativeSubagentCount: 0,
          stateSource: 'hook',
          ...(idle ? { idle: { kind: idle } } : {}),
        },
        at: at(second),
      },
    })
    try {
      await driver.send(snapshot('idle', 1, 'done'), {
        turnEpoch: 0,
        second: 1,
        provenance: 'bootstrap',
      })
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
        { turnEpoch: 1, second: 2 },
      )
      await driver.send(snapshot('working', 2), { turnEpoch: 1, second: 2 })
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' } },
        { turnEpoch: 1, second: 5 },
      )
      await driver.send(snapshot('idle', 5, 'interrupted'), { turnEpoch: 1, second: 5 })
      expect(await driver.phase()).toBe('idle')
      // The driver reconciles the turn's transcript only after it has seen the
      // turn end, so the turn's last item arrives in its closed epoch.
      await driver.send(
        {
          t: 'item',
          item: {
            kind: 'complete',
            item: {
              id: 'answer',
              cursor: 'answer',
              role: 'assistant',
              text: 'the answer',
              ts: at(5),
            },
          },
        },
        { turnEpoch: 1, second: 5 },
      )
      expect(
        (await driver.store.events.listRuntimeEvents(driver.sessionId)).some(
          (event) => event.t === 'item',
        ),
      ).toBe(true)
      expect(await driver.phase()).toBe('idle')
      await expectFollowUpForwarded(driver)
    } finally {
      await driver.registry.dispose()
    }
  })

  it('control arm: state from a really closed OLDER turn is still rejected', async () => {
    const driver = await bindDriver('opencode', 'opencode-server')
    try {
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
        { turnEpoch: 1, second: 1 },
      )
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
        { turnEpoch: 1, second: 2 },
      )
      await driver.send(
        { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
        { turnEpoch: 1, second: 2 },
      )
      await driver.send(
        { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
        { turnEpoch: 2, second: 3 },
      )
      await driver.send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 3 })
      expect(await driver.phase()).toBe('working')
      // Epoch 1's terminal state, replayed late while turn 2 runs.
      await driver.send(
        { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
        { turnEpoch: 1, second: 4 },
      )
      expect(await driver.phase()).toBe('working')
      // And in the closed epoch, an arm that would reopen the turn stays out.
      await driver.send(
        { t: 'turn', ev: { ev: 'completed', turnEpoch: 2, verdict: 'done' } },
        { turnEpoch: 2, second: 5 },
      )
      await driver.send(
        { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
        { turnEpoch: 2, second: 5 },
      )
      expect(await driver.phase()).toBe('idle')
      await driver.send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 6 })
      await driver.send(
        { t: 'state', change: { kind: 'prompt_submitted' } },
        { turnEpoch: 2, second: 7 },
      )
      expect(await driver.phase()).toBe('idle')
    } finally {
      await driver.registry.dispose()
    }
  })
})
