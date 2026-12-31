import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  type AgentSessionHandle,
  ReadOnGate,
  type ReadOnOutcome,
  type ReadOnStart,
  readOnOnce,
} from '@podium/harness/driver/host'
import { asSessionId, firstAdminMemberId, type SessionId, type TranscriptItem } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SESSION_ACCESS,
  EVENT_PRUNE_BATCH_ROWS,
  type InteractionEvent,
  MACHINE_QUERY_KINDS as K,
} from '@podium/protocol'
import type { ControlMessage, DaemonMessage, RuntimeEvent } from '@podium/protocol/daemon'
import { fixtureCommitWriter } from '@podium/sync/testing'
import { TRPCError } from '@trpc/server'
import { sql as drizzleSql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { ChatHold } from '../../../daemon/src/chat-hold'
import { createSessionItemFlow } from '../../../daemon/src/runtime/session-item-flow'
import { knownPathsFor } from '../file-relay-policy'
import { SessionRegistry } from '../live/relay'
import { ChatHistoryService } from '../modules/chat-history/service'
import { MurmurLabelTopic } from '../modules/concertmaster/labels/murmur-labels'
import { prepareFileRead } from '../modules/files/machine-queries'
import { defineHousekeepingJobs } from '../modules/housekeeping/jobs'
import { housekeepingJob, scheduleHousekeeping } from '../modules/housekeeping/schedule'
import { InteractionService } from '../modules/interactions/service'
import { storedSessionDeps } from '../modules/interactions/stored-session'
import { createJobKinds } from '../modules/jobs/kinds'
import { MachineQueryRefused } from '../modules/machine-queries'
import { CHAT_COPY_RUNTIME_ITEMS } from '../modules/sessions/chat-copy'
import { SYSTEM_INBOX_PRINCIPAL } from '../modules/sessions/inbox'
import type { ParkedRuntimeEvent } from '../modules/sessions/projection-failure'
import {
  PROJECTION_BATCH,
  RuntimeEventGate,
  type RuntimeEventGatePorts,
  type RuntimeEventGateResult,
} from '../modules/sessions/runtime-event-gate'
import { storedRuntimeTranscript } from '../modules/sessions/runtime-transcript'
import { mergeLatestTranscriptPage, mergeTranscriptItems } from '../modules/sessions/terminal'
import { SESSION_TRANSCRIPT_BYTES } from '../modules/sessions/transcript-buffer'
import type { SessionStore } from '../store'
import { agentStateNow } from '../test-support/agent-state-body'
import { attachCommandDaemon } from '../test-support/host-daemon'
import { deliveringThrough } from '../test-support/interaction-delivery'
import { testRunner } from '../test-support/jobs'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { deliveredTurns } from '../test-support/session-deliver'
import { started } from '../test-support/session-run'
import { countStatements, settledOperation } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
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
  // POD-7682: a state change event never reaches the server's gate any more. Where a test only
  // needs an event of the stream (its generation, cursor and turn epoch), that event is a
  // transcript item, which the gate fences by the same rules.
  if (input.change === undefined) {
    const id = `activity-${input.segmentId ?? 'runtime-segment'}-${input.observerGeneration}-${input.seq}`
    return {
      t: 'item',
      item: {
        kind: 'complete',
        item: { id, cursor: id, role: 'assistant', text: 'Working', ts: input.at },
      },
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
  return {
    t: 'state',
    change: input.change,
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
  segmentId?: string
  predecessorSegmentId?: string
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
    cursor: {
      segmentId: input.segmentId ?? 'runtime-segment',
      ...(input.predecessorSegmentId ? { predecessorSegmentId: input.predecessorSegmentId } : {}),
      components: { seq: input.seq },
    },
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
  // A daemon that runs machine commands: a new session's first start is a `session.run` it runs
  // (POD-7758), and the hand-over allocates the observation lease the reports below are checked
  // against. A daemon that never ran the first start would bind a session without one.
  await attachCommandDaemon(registry, store.hostMachine!.id, onCommand, [
    CAP_SESSION_ACCESS,
    CAP_MACHINE_QUERIES_V1,
  ])
  const { sessionId } = await started(
    registry,
    registry.live.sessions.createSession({
      agentKind: 'codex',
      cwd: '/project',
    }),
  )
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

/**
 * The statements of a tally that write the sessions table (POD-7678). Anywhere in the key: on
 * Postgres a write carries its change capture in a `WITH` before it.
 */
const sessionRowWrites = (byQuery: ReadonlyMap<string, number>): string[] =>
  [...byQuery.keys()].filter((key) => /(insert into|update) "sessions"[ (]/i.test(key))

/** How many statements of a tally insert runtime event rows. */
const eventRowInserts = (byQuery: ReadonlyMap<string, number>): number =>
  [...byQuery]
    .filter(([key]) => /insert into "podium_events"[ (]/i.test(key))
    .reduce((n, [, count]) => n + count, 0)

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
    const appended = vi.spyOn(store.events, 'appendEvent').mockImplementation(async (e) => {
      const id = await append(e)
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
      // The stream opens on its first two items (POD-7682: a state change never reaches the
      // server). Each finished item arrives once, as its own event (POD-9055); both originals are
      // stored before the replay renames them, so each keeps its alias.
      await send(terminalItemEvent({ at, seq: 1, item: items[0]! }))
      await send(terminalItemEvent({ at, seq: 2, item: items[1]! }))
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
      const terminal = registry.live.sessions.sessions.get(sessionId)!.terminal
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
      // A replacement observer's bootstrap (generation 2) replays the transcript it holds.
      await send({
        ...terminalItemEvent({ at: liveItem.ts, seq: 1, item: items[0]! }),
        observerGeneration: 2,
        turnEpoch: 2,
        provenance: 'bootstrap',
      })
      await send(
        terminalItemEvent({ at: liveItem.ts, seq: 2_007, item: { ...liveItem, text: 'stale' } }),
      )
      // The older observer's item is stored apart, insert-only (POD-9053): acknowledged, never
      // published, and the stored item keeps the newer body.
      expect(acks.at(-1)).toMatchObject({ outcome: 'committed' })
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
      const batch = await countStatements(store, () =>
        Promise.all([
          send(terminalItemEvent({ at, seq: 3, item: item(3) }), 'a'),
          send(terminalItemEvent({ at, seq: 4, item: item(4) }), 'b'),
          // Same cursor as the event before it: decided against that event's head.
          send(terminalItemEvent({ at, seq: 4, item: item(4) }), 'b-again'),
          send(
            { ...terminalItemEvent({ at, seq: 5, item: item(5) }), at: 'not a time' },
            'bad-time',
          ),
          send(
            { ...terminalItemEvent({ at, seq: 6, item: item(6) }), observerGeneration: 0 },
            'stale',
          ),
          send(terminalItemEvent({ at, seq: 7, item: item(7) }), 'c'),
        ]),
      )
      expect(saves).toHaveBeenCalledTimes(1)
      // A run that changes no session field writes no sessions row (POD-7678): the event rows
      // and the checkpoint commit alone.
      expect(sessionRowWrites(batch.byQuery)).toEqual([])
      expect(eventRowInserts(batch.byQuery)).toBeGreaterThan(0)
      expect(acks.map((ack) => [ack.deliveryId, ack.outcome, ack.rejectionReason])).toEqual([
        ['a', 'committed', undefined],
        ['b', 'committed', undefined],
        ['b-again', 'committed', undefined],
        ['bad-time', 'rejected', 'invalid-event-time'],
        // An older observer's item: stored apart in the same commit (POD-9053), no event row.
        ['stale', 'committed', undefined],
        ['c', 'committed', undefined],
      ])
      const events = await store.events.listRuntimeEvents(sessionId, 100)
      expect(events.map((event) => event.cursor.components.seq)).toEqual([2, 3, 4, 7])
      expect((await store.events.runtimeEventCheckpoint(sessionId))?.cursor.components.seq).toBe(7)
      // The first item already turned the transcript flag on: no item of the slice can
      // change the session record, so capture rebuilds it for none of them (POD-7890).
      const sessionChanges = (await store.sync.changesSince(before, 10_000)).filter(
        (change) => change.entity === 'session' && change.entityId === sessionId,
      )
      expect(sessionChanges).toEqual([])
      const terminal = registry.live.sessions.sessions.get(sessionId)!.terminal
      expect(terminal.transcriptItems().map((value) => value.id)).toEqual([
        'slice-2',
        'slice-3',
        'slice-4',
        'slice-7',
      ])
      // The single-event path (POD-7678): one item, its event row and checkpoint, no sessions row.
      const single = await countStatements(store, () =>
        send(terminalItemEvent({ at, seq: 8, item: item(8) }), 'single'),
      )
      expect(saves).toHaveBeenCalledTimes(2)
      saves.mockRestore()
      expect(sessionRowWrites(single.byQuery)).toEqual([])
      expect(eventRowInserts(single.byQuery)).toBeGreaterThan(0)
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  // POD-7682: "restores full state after a quiet restart and accepts bookkeeping after a closed
  // turn" moved to the daemon owner (owner.test.ts, "restores full state from a snapshot…");
  // "commits causal working totals without accepting the parallel daemon counter" is replaced by
  // relay.test.ts "stores the working time total the daemon reports, adding nothing".
  it('keeps legacy-only bindings authoritative without a runtime checkpoint', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store, () => {}, null)
      const initial = await registry.live.sessions.sessionById(sessionId)
      const at = new Date(Date.parse(initial?.finalActivityAt ?? '') + 1_000).toISOString()
      const effects: string[] = []
      registry.bus.on('issue.sessionDerived', (event) => effects.push(event.kind))
      for (const phase of ['working', 'needs_user'] as const) {
        await reportToServer(registry, store.hostMachine!.id, 'sessionAgentState', {
          sessionId,
          state: { phase, since: at, nativeSubagentCount: 0 },
        })
      }
      expect(await agentStateNow(store, sessionId)).toMatchObject({ state: 'blocked', since: at })
      expect(effects).toEqual(['activity', 'activity', 'turnEnd', 'attention'])
      expect(registry.live.sessions.runtimeGateway.ready(sessionId)).toBe(false)
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toBeNull()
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
    // POD-7682: a replacement generation's bootstrap was a state snapshot, which stays on the
    // daemon now, so its first event at the server may be live and is accepted.
    expect(await store.events.listRuntimeEvents(replacementSessionId)).toHaveLength(1)
    expect(await store.events.runtimeEventCheckpoint(replacementSessionId)).toMatchObject({
      observerGeneration: 2,
      cursor: { components: { seq: 1 } },
    })

    await registry.dispose()
    await store.close()
  })

  it('admits a provider segment after the session own driver-local placeholder, but still refuses unrelated rotations (POD-9169)', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store)
      const send = async (
        targetSessionId: SessionId,
        deliveryId: string,
        event: RuntimeEvent,
      ): Promise<void> => {
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          deliveryId,
          sessionId: targetSessionId,
          event,
        })
      }

      // The new session's first server-visible event sits on the terminal driver's
      // driver-local placeholder (the binding was checkpointed there).
      await send(
        sessionId,
        'placeholder',
        stateEvent({
          at: '2026-12-20T10:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          turnEpoch: 0,
          segmentId: `driver:${sessionId}`,
        }),
      )
      // The provider segment's first event (its bootstrap state) stayed on the machine;
      // the first turn arrives unlinked against the placeholder checkpoint.
      const provider = 'claude:native:/transcript.jsonl'
      await send(
        sessionId,
        'provider-unlinked',
        turnEvent({
          at: '2026-12-20T10:00:01.000Z',
          seq: 2,
          turnEpoch: 1,
          ev: 'started',
          segmentId: provider,
        }),
      )
      expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        cursor: { segmentId: provider },
      })

      // Provider-to-provider rotations still need their predecessor link.
      await send(
        sessionId,
        'provider-rotation-unlinked',
        turnEvent({
          at: '2026-12-20T10:00:02.000Z',
          seq: 3,
          turnEpoch: 1,
          ev: 'completed',
          segmentId: 'claude:native:/other.jsonl',
        }),
      )
      expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        cursor: { segmentId: provider },
      })

      // Another session's driver-local placeholder is not this session's to leave.
      const otherSessionId = await bindContract(registry, store)
      await send(
        otherSessionId,
        'foreign-placeholder',
        stateEvent({
          at: '2026-12-20T10:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          segmentId: `driver:${sessionId}`,
        }),
      )
      await send(
        otherSessionId,
        'foreign-provider',
        turnEvent({
          at: '2026-12-20T10:00:03.000Z',
          seq: 2,
          turnEpoch: 1,
          ev: 'started',
          segmentId: provider,
        }),
      )
      expect(await store.events.listRuntimeEvents(otherSessionId)).toHaveLength(1)
      expect(await store.events.runtimeEventCheckpoint(otherSessionId)).toMatchObject({
        cursor: { segmentId: `driver:${sessionId}` },
      })
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it("admits a provider segment after the session's own driver-local placeholder, unlinked (POD-9065)", async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const send = async (deliveryId: string, event: RuntimeEvent): Promise<void> => {
      const completion: Promise<void> = registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId,
        sessionId,
        event,
      })
      await completion
    }

    // The driver's placeholder checkpoint, with a sequence far above any provider component.
    await send(
      'placeholder',
      stateEvent({
        at: '2026-12-17T14:39:14.000Z',
        seq: 1_797_518_351_866,
        observerGeneration: 1,
        segmentId: `driver:${sessionId}`,
      }),
    )
    // The provider segment's linking event stayed on the machine; the next one carries no link.
    await send(
      'provider-unlinked',
      stateEvent({
        at: '2026-12-17T14:39:15.000Z',
        seq: 3,
        observerGeneration: 1,
        segmentId: 'claude:native:/transcript.jsonl',
      }),
    )
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      cursor: { segmentId: 'claude:native:/transcript.jsonl' },
    })

    // Provider-to-provider rotations still need their link.
    await send(
      'provider-rotation-unlinked',
      stateEvent({
        at: '2026-12-17T14:39:16.000Z',
        seq: 4,
        observerGeneration: 1,
        segmentId: 'claude:native:/other.jsonl',
      }),
    )
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)

    // Another session's placeholder is not this session's to leave.
    const otherSessionId = await bindContract(registry, store)
    const otherCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'foreign-placeholder',
        sessionId: otherSessionId,
        event: stateEvent({
          at: '2026-12-17T14:39:14.000Z',
          seq: 1,
          observerGeneration: 1,
          segmentId: `driver:${sessionId}`,
        }),
      },
    )
    await otherCompletion
    const otherProvider: Promise<void> = registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId: 'foreign-provider',
      sessionId: otherSessionId,
      event: stateEvent({
        at: '2026-12-17T14:39:15.000Z',
        seq: 2,
        observerGeneration: 1,
        segmentId: 'claude:native:/transcript.jsonl',
      }),
    })
    await otherProvider
    expect(await store.events.listRuntimeEvents(otherSessionId)).toHaveLength(1)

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
    // One item path (POD-9055): each finished item arrives once as a runtime event.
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

    // The conversation read is the store's items (POD-9056).
    const liveTranscript = await registry.services.transcripts.read(
      { sessionId, direction: 'before', limit: 50 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(liveTranscript.items).toEqual(items)
    expect(
      (await registry.live.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      ),
    ).toMatchObject({ transcriptAvailable: true })
    // The items are in chat_items (POD-9054), the store every reader reads.
    expect((await store.chatItems.newest(sessionId, 100)).items).toHaveLength(2)
    const newest = await store.chatItems.newest(sessionId, 1)
    expect(newest.items.map((row) => row.item)).toEqual([assistantItem])
    expect(newest.head).toBe(2)

    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const rehydrated = await restarted.live.sessions.sessionById(sessionId)
    expect(rehydrated?.transcriptAvailable).toBe(true)

    const transcript = await restarted.services.transcripts.read(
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
        // Refused for its time (POD-7682: a first live event of a replacement generation is no
        // longer refused, its bootstrap state staying on the daemon).
        event: {
          ...terminalItemEvent({ at: rejectedItem.ts, seq: 1, item: rejectedItem }),
          at: 'not a time',
        },
      },
    )
    await rejectedCompleteItemCompletion
    expect((await store.chatItems.newest(sessionId, 100)).items).toEqual([])
    expect(registry.live.sessions.transcriptFor(sessionId)).toEqual([])

    // POD-7682: no bootstrap state event opens generation 1; the interrupt is its first event.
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
    const live = registry.live.sessions.transcriptFor(sessionId)
    expect(live).toEqual([interruptItem])
    expect(live.some((item) => item.id === rejectedItem.id)).toBe(false)

    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const reloaded = restarted.live.sessions.transcriptFor(sessionId)
    expect(reloaded).toEqual([interruptItem])
    expect(reloaded.some((item) => item.id === rejectedItem.id)).toBe(false)

    await restarted.dispose()
    await store.close()
  })

  it('reads past a stored transcript-reset row on every read of the runtime log (POD-9055)', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const item = (id: string, n: number) => ({
      id,
      cursor: `grok:${id}`,
      role: 'assistant' as const,
      text: id,
      ts: `2026-08-23T01:00:0${n}.000Z`,
    })
    const route = (deliveryId: string, n: number) =>
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId,
        sessionId,
        event: terminalItemEvent({ at: item(deliveryId, n).ts, seq: n, item: item(deliveryId, n) }),
      })
    await route('before', 1)
    // A row every install already holds: the arm is gone, the row stays (no migration deletes it).
    await store.events.appendEvent({
      ts: '2026-08-23T01:00:02.000Z',
      kind: RUNTIME_EVENT_LOG_KIND,
      subject: sessionId,
      payload: {
        t: 'transcript-reset',
        items: [item('reset-history', 2)],
        at: '2026-08-23T01:00:02.000Z',
        provenance: 'bootstrap',
        observerGeneration: 1,
        turnEpoch: 1,
        cursor: { segmentId: 'segment', components: { seq: 2 } },
      },
    })
    await route('after', 3)
    const ids = (events: readonly RuntimeEvent[]) =>
      events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' ? [event.item.item.id] : [],
      )
    expect(ids(await store.events.listRuntimeEvents(sessionId))).toEqual(['before', 'after'])
    // The items themselves are in `chat_items` (POD-9054); the retired row never reached it.
    expect((await store.chatItems.newest(sessionId, 10)).items.map((row) => row.key)).toEqual([
      'before',
      'after',
    ])
    // The board projection's drain reads on past it rather than stalling.
    const drained = await store.events.listRuntimeEventsAfter(0, 500)
    expect(ids(drained.filter((r) => r.sessionId === sessionId).map((r) => r.event))).toEqual([
      'before',
      'after',
    ])
    // The boot replay: a restarted server shows the session's items, the row skipped.
    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect(restarted.live.sessions.transcriptFor(sessionId).map((i) => i.id)).toEqual([
      'before',
      'after',
    ])
    await restarted.dispose()
    await store.close()
  })

  it('saves causal failure detail with the agent state, beside the turn event', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    const detail = 'API error (status 402 Payment Required): Grok Build usage balance exhausted'

    // POD-7682: the daemon folds the failure into its state (owner.test.ts pins that fold) and
    // reports the whole value; the turn event travels beside it.
    await reportToServer(registry, store.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: {
        phase: 'errored',
        since: '2026-08-23T00:00:01.000Z',
        workingMsTotal: 1_000,
        nativeSubagentCount: 0,
        error: { class: 'usage_limit', retryable: false, detail },
      },
    })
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

    expect(await agentStateNow(store, sessionId)).toMatchObject({
      state: 'error',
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

  it('owns the board from contract bind, moves no recency, and enforces restart, segment, epoch, and terminal fences', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    // No runtime event writes a conversation's summary: a full turn leaves it alone (POD-7678,
    // taken over from POD-7307).
    const summaries = vi.spyOn(store.conversations.index, 'setMeta')
    const initial = await registry.live.sessions.sessionById(sessionId)
    expect(initial).toBeDefined()
    const legacyAt = new Date(Date.parse(initial?.finalActivityAt ?? '') + 1_000).toISOString()
    const runtimeBoard: string[] = []
    registry.bus.on('issue.runtimeDerived', (event) => runtimeBoard.push(event.kind))

    // POD-7682: a sessionAgentState report is the daemon's state, stored as told
    // (causal-observation-gate.test.ts pins that). It does not make the runtime gate
    // ready: readiness waits for a coarse event to commit.
    await reportToServer(registry, store.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: legacyAt, workingMsTotal: 0, nativeSubagentCount: 0 },
    })
    expect(registry.live.sessions.runtimeGateway.ready(sessionId)).toBe(false)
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
    // A runtime event moves no recency (POD-7678, POD-8055): it moves the activity reading only.
    expect((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(
      initial?.finalActivityAt,
    )
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { components: { seq: 2 } },
    })
    expect(runtimeBoard).toEqual([])

    const ignoredLegacyAt = new Date(Date.parse(firstAt) + 1_000).toISOString()

    await registry.live.sessions.runtimeGateway.replayBoardProjection()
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
    // POD-7682: the first event of the next generation re-seeds the checkpoint and is stored,
    // whatever its arm (a bootstrap state snapshot did this before and stayed out of the log).
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(3)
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
    expect((await restarted.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(
      initial?.finalActivityAt,
    )
    expect(restartedBoard).toEqual([])

    const fineSeen: string[] = []
    const stopFine = restarted.live.sessions.runtimeGateway.onEvent(async (_id, event) => {
      fineSeen.push(event.t)
    })
    const runtimeFineEventCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeFineEvent',
        sessionId,
        event: {
          t: 'item',
          item: { kind: 'delta', itemId: 'item-1', offset: 0, textDelta: 'token' },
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
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(4)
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
    await restarted.live.sessions.runtimeGateway.replayBoardProjection()
    expect(restartedBoard).toEqual(['turnEnd'])

    // The terminal fence absorbs every later arm in the closed epoch, not just
    // a duplicate turn.started edge.
    const eventAfterTerminalCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-after-terminal',
        sessionId,
        // POD-7682: a late failure of the closed turn (a state event was the arm here before;
        // a complete transcript item of the closed turn is admitted by design).
        event: {
          t: 'turn',
          ev: {
            ev: 'failed',
            turnEpoch: 1,
            reason: 'provider-error',
            disposition: 'needs-human',
          },
          at: new Date(Date.parse(completedAt) + 1_000).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 5 } },
          observerGeneration: 2,
          turnEpoch: 1,
        },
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
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(5)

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
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(6)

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

    // A replacement observer must take a newer generation and an ordered cursor succession. (POD-7682 retired "and open with its bootstrap": that bootstrap was a state
    // snapshot, which stays on the daemon now.)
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
    const eventOlderGenerationCompletion: Promise<void> = restarted.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'event-older-generation',
        sessionId,
        // Not an item: a complete item of an older generation is stored (POD-9053).
        event: {
          t: 'turn',
          ev: { ev: 'completed', turnEpoch: 2, verdict: 'done' },
          at: new Date(Date.parse(completedAt) + 7_000).toISOString(),
          provenance: 'bootstrap',
          cursor: {
            segmentId: 'future',
            predecessorSegmentId: 'runtime-segment',
            components: { seq: 1 },
          },
          observerGeneration: 1,
          turnEpoch: 2,
        },
      },
    )
    await eventOlderGenerationCompletion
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
    expect(await store.events.listRuntimeEvents(sessionId)).toHaveLength(7)

    await restarted.live.sessions.runtimeGateway.replayBoardProjection()
    expect(summaries).not.toHaveBeenCalled()
    summaries.mockRestore()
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
    const before = (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt ?? ''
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
        registry.live.sessions.runtimeGateway.record(store.hostMachine!.id, {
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
    expect((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(before)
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
    const initial = await registry.live.sessions.sessionById(sessionId)
    const at = new Date(Date.parse(initial?.finalActivityAt ?? '') + 1_000).toISOString()
    const crashBootstrapCompletion: Promise<void> = registry.gateway.routeDaemonFrame(
      store.hostMachine!.id,
      {
        type: 'runtimeEvent',
        deliveryId: 'crash-bootstrap',
        sessionId,
        event: stateEvent({
          at: (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt ?? at,
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
        }),
      },
    )
    await crashBootstrapCompletion
    await registry.live.sessions.runtimeGateway.replayBoardProjection()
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
    await restarted.live.sessions.runtimeGateway.replayBoardProjection()
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBeGreaterThan(
      baselineCursor,
    )
    // The events moved no recency (POD-7678): the time is the session's own from before them.
    expect((await restarted.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(
      initial?.finalActivityAt,
    )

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
    // The exit event is admitted to the stream but no longer ends the row: the daemon's durable
    // end report does (POD-7684).
    expect((await registry.live.sessions.sessionById(sessionId))?.status).toBe('live')
    await reportToServer(registry, store.hostMachine!.id, 'sessionEnded', {
      sessionId,
      observerGeneration: 1,
      end: { kind: 'exited', code: 1 },
    })
    expect((await registry.live.sessions.sessionById(sessionId))?.status).toBe('exited')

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
      append: async () => {},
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
    // still a lost edge, not a re-seed. (A complete item would be stored, POD-9053.)
    await route('jump', turnEvent({ at: at(3_000), seq: 4, turnEpoch: 7, ev: 'completed' }))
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
      append: async () => {},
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
      append: async () => {},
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
        append: async () => {},
        board: async (effect) => {
          effects.push(effect.eventId)
        },
        now: () => 0,
        delivery: async () => {},
      })
    const append = async (event: RuntimeEvent): Promise<number> =>
      await store.events.appendEvent({
        ts: at,
        kind: RUNTIME_EVENT_LOG_KIND,
        subject: sessionId,
        payload: event,
      })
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
      append: async () => {},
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
    // ran as one microtask chain and held the server's event loop. Observe the
    // yield with setImmediate, the same phase the drain yields in: an interval
    // can be clamped to 1ms, so a fast drain legitimately finishes before one fires.
    const log = Array.from({ length: PROJECTION_BATCH * 3 + 1 }, (_, index) => quiet(index + 1))
    const { gate, cursor } = gateOver(log, {})
    const batchesSeenByEventLoop: number[] = []
    const watch = setImmediate(() => batchesSeenByEventLoop.push(cursor()))
    try {
      await gate.replayBoardProjection()
    } finally {
      clearImmediate(watch)
    }
    // Records without effects save the cursor once per batch.
    expect(cursor()).toBe(PROJECTION_BATCH * 3)
    // The event loop ran while the drain was still short of the tail.
    expect(batchesSeenByEventLoop.some((seen) => seen < PROJECTION_BATCH * 3)).toBe(true)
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
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds)
    const runner = testRunner({ database: store.database, kinds, lane: 'worker' })
    try {
      const interactions = deliveringThrough(
        new InteractionService({
          store: store.interactions,
          ...storedSessionDeps(store),
          now: () => at,
          readTranscript: async () => ({ items: [] }),
          policyPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
        }),
        { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
      )
      // Session A has owned '0' since 2026-10-01.
      await interactions.onInteractionResolved({ sessionId: A, ev: askedZero(A) })
      const append = async (event: RuntimeEvent): Promise<number> =>
        await store.events.appendEvent({
          ts: new Date().toISOString(),
          kind: RUNTIME_EVENT_LOG_KIND,
          subject: B,
          payload: event,
        })
      // The log the stall left: the cursor four rows short of B's '0', and a
      // long tail of runtime rows behind it that retention could not take.
      const ROWS = 1_500
      const CAP = 100
      const BATCH = EVENT_PRUNE_BATCH_ROWS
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
      const planPrune = store.events.planEventPrune.bind(store.events)
      vi.spyOn(store.events, 'planEventPrune').mockImplementation(
        async (opts) => await planPrune({ ...opts, maxRows: CAP }),
      )
      const pruneBatch = store.events.pruneEventBatch.bind(store.events)
      vi.spyOn(store.events, 'pruneEventBatch').mockImplementation(async (plan, batchSize) => {
        const deleted = await pruneBatch(plan, batchSize)
        slices.push(deleted)
        return deleted
      })
      const prune = async () => {
        await scheduleHousekeeping(store.database, store.workspaceId, 'event-log-prune')
        for (;;) {
          const result = await runner.runNow(
            housekeepingJob('event-log-prune').kind,
            store.workspaceId,
          )
          expect(result?.error).toBeUndefined()
          if (result?.outcome !== 'again') return
        }
      }
      const remaining = async () =>
        (await store.events.listEventsSince(0, { limit: ROWS * 2 })).map((each) => each.id)

      // THE STALL: retention takes only the runtime rows the cursor has passed.
      await prune()
      const runtimeLeft = new Set(await remaining())
      expect(ids.filter((id) => runtimeLeft.has(id))).toEqual(ids.filter((id) => id > stuckAt))

      const parked: ParkedRuntimeEvent[] = []
      const gate = new RuntimeEventGate({
        events: store.events,
        session: () => undefined,
        persist: async () => {},
        write: async () => {},
        append: async () => {},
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
      await prune()
      expect(await remaining()).toHaveLength(CAP)
      expect(slices.length).toBeGreaterThan(1)
      expect(Math.max(...slices)).toBeLessThanOrEqual(BATCH)
    } finally {
      await runner.close(0)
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
    const append = vi.fn(async () => {})
    const gate = new RuntimeEventGate({
      events: {
        runtimeEventCheckpoint: async () => checkpoint,
        appendEvent,
        saveRuntimeEventCheckpoint,
      } as unknown as RuntimeEventGatePorts['events'],
      session: () => ({
        sessionId,
        status: 'hibernated',
        recordOomKill: () => {},
      }),
      persist: async () => {},
      write,
      append,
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
    expect(append).not.toHaveBeenCalled()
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
      append: async () => {},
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
        recordOomKill: () => {},
      }),
      persist: async () => {},
      write: async () => {},
      append: async () => {},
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
        stateEvent({ at, seq: 1, observerGeneration: 1, turnEpoch: 0, provenance: 'bootstrap' }),
      )
      await route('g1-turn', turnEvent({ at, seq: 2, turnEpoch: 1, ev: 'started' }))
      await route('g1-done', turnEvent({ at, seq: 3, turnEpoch: 1, ev: 'completed' }))
      // POD-7682: generation 2 announces its adoption; the daemon reports the state it restored
      // as a whole value.
      await route('g2-bootstrap', {
        at,
        provenance: 'live',
        cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
        observerGeneration: 2,
        turnEpoch: 1,
        t: 'process',
        ev: { ev: 'adopted', bindingVersion: 2 },
      } as RuntimeEvent)
      await reportToServer(registry, store.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: { phase: 'idle', since: at, workingMsTotal: 0, nativeSubagentCount: 0 },
      })
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        observerGeneration: 2,
        closedTurnEpoch: 1,
      })
      const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
      const logged = (await store.events.listRuntimeEvents(sessionId)).length

      await registry.live.sessions.queueText({
        writer: registry.live.sessions.serverWriter,
        sessionId,
        text: 'typed before the cut',
      })
      const forwarded = await vi.waitFor(async () => {
        const request = (
          await deliveredTurns(registry, store.hostMachine!.id, commands, sessionId)
        ).find((turn) => turn.text?.includes('typed before the cut'))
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
      expect((await store.sessions.draftDocOf(sessionId))?.text ?? '').toBe('')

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
    const gateway = registry.live.sessions.runtimeGateway
    const at = '2026-09-15T00:00:00.000Z'
    await gateway.record(store.hostMachine!.id, {
      sessionId,
      event: turnEvent({ at, seq: 1, turnEpoch: 1, ev: 'started', provenance: 'bootstrap' }),
    })
    await gateway.record(store.hostMachine!.id, {
      sessionId,
      event: turnEvent({ at, seq: 2, turnEpoch: 1, ev: 'completed' }),
    })
    const before = (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt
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
      await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
    ).toMatchObject({ contextUsagePercent: 42 })
    expect((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(before)
    expect(await gateway.record(store.hostMachine!.id, { sessionId, event })).toMatchObject({
      kind: 'duplicate',
    })
    await gateway.replayBoardProjection()
    expect(
      await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
    ).toMatchObject({ contextUsagePercent: 42 })
    expect((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(before)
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
    const gateway = registry.live.sessions.runtimeGateway
    const at = '2026-09-15T00:00:00.000Z'
    const metadata: RuntimeEvent = {
      t: 'metadata',
      change: { kind: 'context', source: 'transcript', percent: 12 },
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

it.each([
  'idle',
  'working',
] as const)('restores metadata through the bind snapshot query on reconnect and preserves reported %s state', async (phase) => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  let percent = 33
  let seq = 1
  const at = '2025-01-01T00:00:00.000Z'
  const replies: Promise<void>[] = []
  try {
    const sessionId = await bindContract(registry, store, (message) => {
      if (message.type !== 'machineQuery' || message.kind !== K.sessionSnapshot.kind) return
      const { sessionId } = K.sessionSnapshot.request.parse(message.request)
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
          type: 'machineQueryAnswer',
          id: message.id,
          ok: true,
          answer: {
            sessionId,
            result: {
              snapshot: {
                binding: {
                  sessionId,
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
          },
        }),
      )
    })
    await vi.waitFor(async () =>
      expect(
        await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        contextUsagePercent: 33,
      }),
    )
    await reportToServer(registry, store.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase, since: at, workingMsTotal: 0, nativeSubagentCount: 0 },
    })
    const before = (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt
    const standing = await agentStateNow(store, sessionId)
    expect(standing).toBeDefined()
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
        await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        contextUsagePercent: 0,
      }),
    )
    expect((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt).toBe(before)
    expect((await registry.live.sessions.sessionById(sessionId))?.finalState).toBeUndefined()
    expect(await agentStateNow(store, sessionId)).toEqual(standing)
  } finally {
    await Promise.all(replies)
    await registry.dispose()
    await store.close()
  }
})
it('finishes the bind metadata bootstrap when its machine goes offline', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const ask = vi
    .spyOn(registry.live.machineQueries, 'ask')
    .mockRejectedValue(new MachineQueryRefused('machine-offline'))
  try {
    const sessionId = await bindContract(registry, store)
    await vi.waitFor(() => {
      expect(ask).toHaveBeenCalledWith(K.sessionSnapshot, store.hostMachine!.id, { sessionId })
      expect(registry.live.sessions.sessions.get(sessionId)?.contextBootstrapPending()).toBe(false)
    })
  } finally {
    ask.mockRestore()
    await registry.dispose()
    await store.close()
  }
})

describe('durable transcript replacement windows', () => {
  it('budgets both transcript windows before and after restart', async () => {
    const store = await openTestStore(':memory:')
    let registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store, () => {}, null)
      const at = '2026-08-23T00:00:00.000Z'
      const text = '界'.repeat(256 * 1024)
      for (let seq = 1; seq <= 7; seq++) {
        const id = String(seq)
        const item = { id, cursor: id, role: 'assistant' as const, text, ts: at }
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          sessionId,
          deliveryId: 'large-' + id,
          event: terminalItemEvent({ at, seq, item }),
        })
      }
      const check = () => {
        const terminal = registry.live.sessions.sessions.get(sessionId)!.terminal
        const windows = [terminal.transcriptItems(), terminal.runtimeTranscriptItems()]
        for (const window of windows) expect(window.at(-1)?.id).toBe('7')
        const bytes = windows.reduce((n, rows) => n + Buffer.byteLength(JSON.stringify(rows)), 0)
        expect(bytes).toBeLessThanOrEqual(SESSION_TRANSCRIPT_BYTES)
      }
      check()
      await registry.dispose()
      registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      check()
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
    await registry.live.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.live.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
    await send(event)
    await registry.live.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.live.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
    await send({
      ...event,
      resume: { kind: 'codex-thread', value: 'wrong-generation' },
      observerGeneration: 0,
      cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
    })
    await registry.live.sessions.runtimeGateway.replayBoardProjection()
    expect((await registry.live.sessions.sessionById(sessionId))?.resume).toEqual(event.resume)
  } finally {
    await registry.dispose()
    await store.close()
  }
})

it('takes a binding of a restarted daemon before its list raised the lease (POD-9264)', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  try {
    const sessionId = await bindContract(registry, store)
    expect((await store.observationCheckpoints.get(sessionId))?.observationGeneration).toBe(1)
    const send = (value: string, observerGeneration: number, seq: number) =>
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `native-${seq}`,
        event: {
          t: 'binding',
          resume: { kind: 'codex-thread', value },
          confidence: 'exact',
          ackRequested: true,
          bindingVersion: 1,
          at: '2026-09-18T00:00:00.000Z',
          provenance: 'live',
          observerGeneration,
          turnEpoch: 0,
          cursor: { segmentId: 'runtime-segment', components: { seq } },
        },
      })
    const resume = async () => {
      await registry.live.sessions.runtimeGateway.replayBoardProjection()
      return (await registry.live.sessions.sessionById(sessionId))?.resume?.value
    }
    await send('first', 1, 1)
    expect(await resume()).toBe('first')
    await send('after-two-restarts', 3, 2)
    expect(await resume()).toBe('after-two-restarts')
    await send('from-an-older-daemon', 2, 3)
    expect(await resume()).toBe('after-two-restarts')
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
    append: async () => {},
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

// POD-7682: "a finished turn ends the session's working state (POD-4641)" moved to the daemon,
// which owns the state and its turn rules: apps/daemon/src/agent-state/owner.test.ts keeps the
// same event sequences.

describe('the conversation item store behind the gate (POD-9053)', () => {
  const AT = '2026-12-17T10:00:00.000Z'

  async function gateFixture() {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const acks: Extract<ControlMessage, { type: 'runtimeEventAck' }>[] = []
    const sessionId = await bindContract(
      registry,
      store,
      (msg) => {
        if (msg.type === 'runtimeEventAck') acks.push(msg)
      },
      'generic-pty',
    )
    const send = (deliveryId: string, event: RuntimeEvent) =>
      registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId,
        event,
      })
    const ack = (deliveryId: string) => acks.filter((a) => a.deliveryId === deliveryId)
    const stored = async () =>
      (
        await storeSql(store).all<{ item_key: string; seq: number | string }>(
          drizzleSql`SELECT item_key, seq FROM chat_items WHERE session_id = ${sessionId} ORDER BY seq`,
        )
      ).map((row) => row.item_key)
    const close = async () => {
      await registry.dispose()
      await store.close()
    }
    return { store, registry, sessionId, send, ack, stored, close }
  }

  /** A complete item at a stream position. */
  const itemAt = (input: {
    key: string
    seq: number
    turnEpoch: number
    observerGeneration?: number
    text?: string
  }): RuntimeEvent => ({
    t: 'item',
    item: {
      kind: 'complete',
      item: {
        id: input.key,
        cursor: `native:${input.key}`,
        role: 'assistant',
        text: input.text ?? input.key,
      },
    },
    at: AT,
    provenance: 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq: input.seq } },
    observerGeneration: input.observerGeneration ?? 1,
    turnEpoch: input.turnEpoch,
  })

  it('admits one relocated file per move or restore, then fences the new turns normally', async () => {
    const f = await gateFixture()
    try {
      const { sessionId, store } = f
      const gate = f.registry.live.sessions.runtimeEventGate
      const resume = { kind: 'claude-session', value: 'same-conversation' }
      const bind = (observerGeneration: number, file: string): RuntimeEvent => ({
        t: 'binding',
        confidence: 'exact',
        bindingVersion: 1,
        resume,
        at: AT,
        provenance: 'live',
        observerGeneration,
        turnEpoch: 0,
        cursor: { segmentId: `claude:${resume.value}:${file}`, components: { seq: 1 } },
      })
      const turn = (
        observerGeneration: number,
        file: string,
        turnEpoch: number,
        seq: number,
        ev: 'started' | 'completed',
      ): RuntimeEvent => ({
        ...turnEvent({
          at: AT,
          seq,
          turnEpoch,
          ev,
          segmentId: bind(observerGeneration, file).cursor.segmentId,
        }),
        observerGeneration,
      })
      const accepted = async (event: RuntimeEvent) =>
        expect(await gate.record(sessionId, event)).toMatchObject({ kind: 'accepted' })
      const refused = async (event: RuntimeEvent, reason = 'unproven-segment-rotation') =>
        expect(await gate.record(sessionId, event)).toEqual({ kind: 'rejected', reason })
      await accepted(turn(3, 'local', 3, 10, 'completed'))
      await refused(bind(4, 'sandbox'))
      // There is no file-order relation, even on a return to the same machine id.
      for (const [generation, file] of [
        [4, 'sandbox'],
        [5, 'restored'],
        [6, 'local'],
        [7, 'sandbox-again'],
      ] as const) {
        await store.transact(async () => {
          const tally = await countStatements(store, () =>
            store.events.relocateRuntimeCheckpoints([
              { sessionId: asSessionId('no-runtime-yet'), resume: { ...resume, value: 'another' } },
              { sessionId, resume },
            ]),
          )
          // The whole return writes its checkpoints together. The connection
          // can also run the transaction's own statements on Postgres.
          const writes = [...tally.byQuery].filter(([sql]) =>
            /update "?runtime_event_checkpoints"?/i.test(sql),
          )
          expect(
            writes.map(([, count]) => count),
            [...tally.byQuery.keys()].join('\n'),
          ).toEqual([1])
        })
        await refused(bind(generation - 1, file), 'stale-observer-generation')
        await refused(bind(generation - 2, file), 'stale-observer-generation')
        const opening = bind(generation, file)
        if (opening.t !== 'binding') throw new Error('expected binding')
        await refused({ ...opening, resume: { ...resume, value: 'wrong' } })
        await refused({ ...opening, cursor: { ...opening.cursor, segmentId: 'claude:wrong:new' } })
        await accepted(opening)
        expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
          observerGeneration: generation,
          turnEpoch: 0,
          closedTurnEpoch: null,
        })
        await refused(bind(generation + 1, 'unscheduled'))
        await refused(turn(generation, file, 2, 2, 'started'), 'turn-epoch-jump')
        await accepted(turn(generation, file, 1, 2, 'started'))
        await accepted(turn(generation, file, 1, 3, 'completed'))
      }
      // A restart that kept its count inherits the new file and epoch, including the closed turn.
      // (One that starts its count again is taken too: POD-9567, below.)
      await accepted({ ...bind(8, 'sandbox-again'), turnEpoch: 1 })
      await refused(turn(8, 'sandbox-again', 1, 2, 'started'), 'terminal-epoch-closed')
      await accepted(turn(8, 'sandbox-again', 2, 2, 'started'))

      // A silent launch in between: its delayed outbox must not claim the next move.
      await store.events.relocateRuntimeCheckpoints([{ sessionId, resume }])
      await store.observationCheckpoints.raiseGenerations([
        { sessionId, observationGeneration: 10 },
      ])
      await refused(bind(9, 'obsolete'), 'stale-observer-generation')
      await accepted(bind(10, 'latest'))
    } finally {
      await f.close()
    }
  })

  it('recovers a pre-upgrade handoff from its last server event, once, on an item batch', async () => {
    const f = await gateFixture()
    try {
      const { sessionId, store } = f
      const gate = f.registry.live.sessions.runtimeEventGate
      const resume = { kind: 'codex-thread', value: 'moved-thread' }
      const old = 'codex-rollout:1:22'
      const next = 'codex-rollout:9:33'
      await gate.record(sessionId, {
        t: 'binding',
        confidence: 'exact',
        bindingVersion: 1,
        resume,
        at: AT,
        provenance: 'live',
        observerGeneration: 1,
        turnEpoch: 3,
        cursor: { segmentId: old, components: { seq: 1 } },
      })
      const item = (
        key: string,
        seq: number,
        segmentId: string,
        observerGeneration: number,
      ): RuntimeEvent => ({
        ...itemAt({ key, seq, turnEpoch: observerGeneration === 1 ? 3 : 0, observerGeneration }),
        cursor: { segmentId, providerSessionId: resume.value, components: { seq } },
      })
      await gate.record(sessionId, item('before', 2, old, 1))
      await gate.record(
        sessionId,
        turnEvent({ at: AT, seq: 3, turnEpoch: 3, ev: 'completed', segmentId: old }),
      )
      const head = await store.events.runtimeEventCheckpoint(sessionId)
      await store.events.appendEvent({
        ts: new Date(Date.parse(head!.updatedAt) + 1).toISOString(),
        kind: 'session.handoff',
        subject: sessionId,
        payload: { sessionId, fromMachineId: 'source', toMachineId: store.hostMachine!.id },
      })
      expect(
        (
          await gate.recordBatch(sessionId, [item('before', 1, next, 2), item('after', 2, next, 2)])
        ).map((r) => r.kind),
      ).toEqual(['accepted', 'accepted'])
      expect(await f.stored()).toEqual(['before', 'after'])
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toMatchObject({
        observerGeneration: 2,
        turnEpoch: 0,
        closedTurnEpoch: null,
      })
      // The proof is consumed: a third file moves nothing. Its finished item is kept (POD-9567).
      const settled = await store.events.runtimeEventCheckpoint(sessionId)
      const stray = (seq: number, event: RuntimeEvent): RuntimeEvent => ({
        ...event,
        cursor: { segmentId: 'codex-rollout:9:44', components: { seq } },
        observerGeneration: 3,
      })
      expect(
        await gate.record(
          sessionId,
          stray(1, turnEvent({ at: AT, seq: 1, turnEpoch: 1, ev: 'started' })),
        ),
      ).toEqual({ kind: 'rejected', reason: 'unproven-segment-rotation' })
      expect(
        await gate.record(sessionId, item('stray', 1, 'codex-rollout:9:44', 3)),
      ).toMatchObject({ kind: 'item-stored' })
      expect(await store.events.runtimeEventCheckpoint(sessionId)).toEqual(settled)
    } finally {
      await f.close()
    }
  })

  /**
   * The stream before each case: generation 1, turn 2 started (epoch 2, open), the first item
   * stored. Each case then sends one complete item a turn rule refused until POD-9053.
   */
  async function opened() {
    const f = await gateFixture()
    await f.send('first', itemAt({ key: 'first', seq: 1, turnEpoch: 1 }))
    await f.send('turn-2', turnEvent({ at: AT, seq: 2, turnEpoch: 2, ev: 'started' }))
    expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
      observerGeneration: 1,
      turnEpoch: 2,
      closedTurnEpoch: null,
    })
    return f
  }

  it.each([
    {
      rule: 'turn-epoch-regressed',
      event: itemAt({ key: 'late', seq: 3, turnEpoch: 1 }),
      checkpoint: { observerGeneration: 1, turnEpoch: 2, cursor: { components: { seq: 3 } } },
    },
    {
      rule: 'turn-epoch-jump',
      event: itemAt({ key: 'late', seq: 3, turnEpoch: 4 }),
      checkpoint: { observerGeneration: 1, turnEpoch: 4, cursor: { components: { seq: 3 } } },
    },
    {
      rule: 'observer-generation-jump (gone since POD-9264)',
      event: itemAt({ key: 'late', seq: 3, turnEpoch: 2, observerGeneration: 3 }),
      checkpoint: { observerGeneration: 3, turnEpoch: 2, cursor: { components: { seq: 3 } } },
    },
  ])('stores a complete item the $rule rule refused, and acknowledges it (acceptance 3)', async ({
    event,
    checkpoint,
  }) => {
    const f = await opened()
    try {
      await f.send('late', event)
      expect(f.ack('late')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'late', outcome: 'committed' },
      ])
      expect(await f.stored()).toEqual(['first', 'late'])
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject(checkpoint)
      // Still a duplicate by cursor: the replay stores nothing more.
      await f.send('late-again', event)
      expect(f.ack('late-again')).toMatchObject([{ outcome: 'committed' }])
      expect(await f.stored()).toEqual(['first', 'late'])
    } finally {
      await f.close()
    }
  })

  it('a turn that fails after its daemon restarted more than once asks a person, and an older daemon’s events stay refused (POD-9264)', async () => {
    const f = await opened()
    try {
      const of = (generation: number, event: RuntimeEvent): RuntimeEvent => ({
        ...event,
        observerGeneration: generation,
      })
      const asks = async () =>
        (await f.registry.services.interactions.listOpen(f.sessionId)).map((ask) => ask.status)
      // Generation 1 left turn 2 open. Generation 2 said nothing; generation 4 sees it fail.
      await f.send('failed', of(4, turnEvent({ at: AT, seq: 3, turnEpoch: 2, ev: 'failed' })))
      expect(f.ack('failed')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'failed', outcome: 'committed' },
      ])
      await vi.waitFor(async () => expect(await asks()).toEqual(['asked']))
      // What the daemons before it still had to say is refused, and closes nothing.
      for (const generation of [1, 2, 3]) {
        await f.send(
          `old-${generation}`,
          of(generation, turnEvent({ at: AT, seq: 9, turnEpoch: 3, ev: 'started' })),
        )
        expect(f.ack(`old-${generation}`)).toMatchObject([
          { outcome: 'rejected', rejectionReason: 'stale-observer-generation' },
        ])
      }
      expect(await asks()).toEqual(['asked'])
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
        observerGeneration: 4,
        turnEpoch: 2,
      })
    } finally {
      await f.close()
    }
  })

  /**
   * AFTER AN UPDATE THE CHAT GOES ON (POD-9567). A daemon that stored no checkpoint starts its
   * counts of hooks and turns again; only the offset in the agent's own file goes on. The numbers
   * are the ones of the session that froze when 0.4.0 was updated to 0.5.0-edge.1.
   */
  describe('a daemon that counts from the start again (POD-9567)', () => {
    const segmentOf = (path: string, inode = '7') =>
      `claude:native:${Buffer.from(JSON.stringify({ path, device: '1', inode })).toString('base64url')}`
    const FILE = segmentOf('/transcript.jsonl')

    async function updated(checkpoint: {
      segmentId?: string
      components: Record<string, number>
      turnEpoch: number
      closedTurnEpoch: number | null
    }) {
      const f = await gateFixture()
      const { segmentId = FILE, components, ...turns } = checkpoint
      await storeSql(f.store).transaction(
        async () =>
          await f.store.events.saveRuntimeEventCheckpoint({
            sessionId: f.sessionId,
            observerGeneration: 1,
            cursor: { segmentId, components },
            updatedAt: AT,
            ...turns,
          }),
      )
      const of = (
        event: RuntimeEvent,
        components: Record<string, number>,
        segment = FILE,
        observerGeneration = 2,
      ): RuntimeEvent => ({
        ...event,
        observerGeneration,
        cursor: { segmentId: segment, components },
      })
      const outcome = async (deliveryId: string, event: RuntimeEvent) => {
        await f.send(deliveryId, event)
        const [ack] = f.ack(deliveryId)
        return ack?.rejectionReason ?? ack?.outcome
      }
      return { ...f, of, outcome }
    }

    it.each([
      {
        machine: 'the server machine',
        before: { transcript: 450135, hook: 80, seq: 1_798_697_400_502 },
        after: 499072,
      },
      {
        machine: 'the joined machine',
        before: { transcript: 208362, hook: 4, seq: 1_798_697_409_822 },
        after: 522910,
      },
    ])('takes what a working agent does after the update: $machine', async ({ before, after }) => {
      const f = await updated({ components: before, turnEpoch: 3, closedTurnEpoch: 2 })
      try {
        const seq = before.seq + 60_000
        const item = (key: string) => itemAt({ key, seq: 0, turnEpoch: 0 })
        // The first item before any hook, then items and hooks of the running turn.
        expect(await f.outcome('a', f.of(item('a'), { transcript: after, seq }))).toBe('committed')
        expect(
          await f.outcome('b', f.of(item('b'), { transcript: after + 10, hook: 1, seq: seq + 1 })),
        ).toBe('committed')
        const turn = (ev: 'started' | 'failed') => turnEvent({ at: AT, seq: 0, turnEpoch: 1, ev })
        expect(
          await f.outcome(
            'started',
            f.of(turn('started'), { transcript: after + 10, hook: 2, seq: seq + 2 }),
          ),
        ).toBe('committed')
        expect(
          await f.outcome(
            'failed',
            f.of(turn('failed'), { transcript: after + 20, hook: 3, seq: seq + 3 }),
          ),
        ).toBe('committed')
        expect(await f.stored()).toEqual(['a', 'b'])
        // The turn that fails still asks a person: its number is lower than the old count.
        await vi.waitFor(async () =>
          expect(
            (await f.registry.services.interactions.listOpen(f.sessionId)).map((ask) => ask.status),
          ).toEqual(['asked']),
        )
        expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
          observerGeneration: 2,
          turnEpoch: 1,
          closedTurnEpoch: 1,
          cursor: { components: { transcript: after + 20, hook: 3 } },
        })
        // The replaced daemon's late events stay refused; an item of it is stored, nothing moves.
        expect(
          await f.outcome(
            'late',
            f.of(
              turnEvent({ at: AT, seq: 0, turnEpoch: 4, ev: 'started' }),
              { transcript: after + 90, hook: 99, seq: seq + 9 },
              FILE,
              1,
            ),
          ),
        ).toBe('stale-observer-generation')
      } finally {
        await f.close()
      }
    })

    it('goes on from a place noted before the agent’s file existed', async () => {
      // Real values too: 0.4.0 noted the first hook, and never moved the checkpoint on.
      const missing = (native: string) =>
        `claude:${native}:${Buffer.from(
          JSON.stringify({ path: '/transcript.jsonl', device: 'missing', inode: 'missing' }),
        ).toString('base64url')}`
      const f = await updated({
        segmentId: missing('native'),
        components: { transcript: 0, hook: 1, seq: 1_798_700_860_370 },
        turnEpoch: 1,
        closedTurnEpoch: null,
      })
      try {
        const now = { transcript: 571634, hook: 2, seq: 1_798_700_900_000 }
        const completed = turnEvent({ at: AT, seq: 0, turnEpoch: 1, ev: 'completed' })
        // Another conversation's file is still another file.
        expect(
          await f.outcome('other', f.of(completed, now, FILE.replace('claude:native:', 'claude:x:'))),
        ).toBe('unproven-segment-rotation')
        expect(
          await f.outcome('item', f.of(itemAt({ key: 'a', seq: 0, turnEpoch: 1 }), now)),
        ).toBe('committed')
        expect(
          await f.outcome('completed', f.of(completed, { ...now, hook: 3, seq: now.seq + 1 })),
        ).toBe('committed')
        expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
          observerGeneration: 2,
          closedTurnEpoch: 1,
          cursor: { segmentId: FILE },
        })
        // A real file is not given up for one that could not be read.
        expect(
          await f.outcome(
            'unread',
            f.of(
              turnEvent({ at: AT, seq: 0, turnEpoch: 2, ev: 'started' }),
              { transcript: 0, hook: 1, seq: now.seq + 2 },
              missing('native'),
              3,
            ),
          ),
        ).toBe('unproven-segment-rotation')
      } finally {
        await f.close()
      }
    })

    it('takes a run of waiting items in one commit, in order', async () => {
      const f = await updated({
        components: { transcript: 450135, hook: 80, seq: 9 },
        turnEpoch: 3,
        closedTurnEpoch: 3,
      })
      try {
        const events = ['a', 'b', 'c'].map((key, at) =>
          f.of(itemAt({ key, seq: 0, turnEpoch: 0 }), { transcript: 499072 + at, hook: 1, seq: at }),
        )
        const results = await f.registry.live.sessions.runtimeEventGate.recordBatch(
          f.sessionId,
          events,
        )
        expect(results.map((result) => result.kind)).toEqual(['accepted', 'accepted', 'accepted'])
        expect(await f.stored()).toEqual(['a', 'b', 'c'])
        expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
          observerGeneration: 2,
          turnEpoch: 0,
          closedTurnEpoch: null,
        })
      } finally {
        await f.close()
      }
    })

    it('goes on for an agent whose program reports no position in its file', async () => {
      const f = await gateFixture()
      try {
        const segment = `driver:${f.sessionId}`
        const send = async (
          deliveryId: string,
          observerGeneration: number,
          event: RuntimeEvent,
          seq: number,
        ) => {
          await f.send(deliveryId, {
            ...event,
            observerGeneration,
            cursor: { segmentId: segment, components: { seq } },
          })
          return f.ack(deliveryId)[0]?.rejectionReason ?? f.ack(deliveryId)[0]?.outcome
        }
        const turn = (turnEpoch: number, ev: 'started' | 'completed') =>
          turnEvent({ at: AT, seq: 0, turnEpoch, ev })
        for (const [at, epoch] of [1, 2].entries()) {
          await send(`s${epoch}`, 1, turn(epoch, 'started'), at * 2 + 1)
          await send(`c${epoch}`, 1, turn(epoch, 'completed'), at * 2 + 2)
        }
        // The restarted daemon's first word is that it took the session over, before any turn.
        const adopted: RuntimeEvent = {
          t: 'process',
          ev: { ev: 'adopted', bindingVersion: 1 },
          at: AT,
          provenance: 'live',
          cursor: { segmentId: segment, components: {} },
          observerGeneration: 2,
          turnEpoch: 0,
        }
        expect(await send('adopted', 2, adopted, 3)).toBe('committed')
        expect(await send('again-1', 2, turn(1, 'started'), 4)).toBe('committed')
        expect(await send('again-2', 2, turn(1, 'completed'), 5)).toBe('committed')
        // A closed turn of the new count stays closed.
        expect(await send('again-3', 2, turn(1, 'started'), 6)).toBe('terminal-epoch-closed')
      } finally {
        await f.close()
      }
    })

    it('an idle session starts its next turn after the update, whatever its number', async () => {
      const f = await updated({
        components: { transcript: 100, hook: 5, seq: 1 },
        turnEpoch: 1,
        closedTurnEpoch: 1,
      })
      try {
        const turn = (ev: 'started' | 'completed') => turnEvent({ at: AT, seq: 0, turnEpoch: 1, ev })
        expect(
          await f.outcome('started', f.of(turn('started'), { transcript: 100, hook: 1, seq: 2 })),
        ).toBe('committed')
        expect(
          await f.outcome('completed', f.of(turn('completed'), { transcript: 140, hook: 2, seq: 3 })),
        ).toBe('committed')
      } finally {
        await f.close()
      }
    })

    it('a daemon that kept its counts goes on with them, and closed turns stay closed', async () => {
      const f = await updated({
        components: { transcript: 100, hook: 5, seq: 1 },
        turnEpoch: 4,
        closedTurnEpoch: 4,
      })
      try {
        expect(
          await f.outcome(
            'item',
            f.of(itemAt({ key: 'a', seq: 0, turnEpoch: 4 }), { transcript: 120, hook: 5, seq: 2 }),
          ),
        ).toBe('committed')
        expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
          turnEpoch: 4,
          closedTurnEpoch: 4,
        })
        expect(
          await f.outcome(
            'completed',
            f.of(turnEvent({ at: AT, seq: 0, turnEpoch: 4, ev: 'completed' }), {
              transcript: 130,
              hook: 6,
              seq: 3,
            }),
          ),
        ).toBe('terminal-epoch-closed')
      } finally {
        await f.close()
      }
    })

    it('refuses a file that went backwards, but keeps the finished item it carried', async () => {
      const components = { transcript: 450135, hook: 80, seq: 9 }
      const f = await updated({ components, turnEpoch: 3, closedTurnEpoch: 2 })
      try {
        const back = { transcript: 1000, hook: 200, seq: 10 }
        const completed = turnEvent({ at: AT, seq: 0, turnEpoch: 3, ev: 'completed' })
        expect(await f.outcome('turn', f.of(completed, back))).toBe('cursor-not-after-checkpoint')
        expect(await f.outcome('item', f.of(itemAt({ key: 'a', seq: 0, turnEpoch: 3 }), back))).toBe(
          'committed',
        )
        expect(await f.stored()).toEqual(['a'])
        expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
          observerGeneration: 1,
          cursor: { components },
        })
      } finally {
        await f.close()
      }
    })

    /**
     * WHAT THE AGENT WROTE DURING THE UPDATE ARRIVES TOO: the daemon's own item flow and read-on,
     * asking the server's own answer, through this gate into the item store.
     */
    describe('what the server never got', () => {
      const written = (n: number): TranscriptItem => ({
        id: `item-${n}`,
        cursor: `c:${n}`,
        role: 'assistant',
        text: `step ${n}`,
        ts: new Date(Date.parse(AT) + n * 9_000).toISOString(),
      })

      /**
       * The daemon after the update, on its link: `position` is what it stored of itself, if
       * anything. The outbox and its replay are the connection's, in small.
       */
      function daemonAfter(
        f: Awaited<ReturnType<typeof updated>>,
        position: TranscriptItem | undefined,
      ) {
        const service = new ChatHistoryService({
          store: f.store,
          files: new MemoryBlobStorage().forWorkspace(f.store.workspaceId as never),
          writer: fixtureCommitWriter(),
        })
        const file: TranscriptItem[] = []
        const stored = { at: position, checked: false }
        let asked = 0
        let seq = 1_798_697_500_000
        type Row = Extract<DaemonMessage, { type: 'runtimeEvent' }> & { deliveryId: string }
        const outbox: Row[] = []
        const sent = new Set<string>()
        const sends: Promise<unknown>[] = []
        const send = (row: Row) => {
          if (sent.has(row.deliveryId) || hold.keeps(row)) return
          sent.add(row.deliveryId)
          sends.push(f.send(row.deliveryId, row.event))
        }
        const hold = new ChatHold({
          checked: () => stored.checked,
          released: () => {
            hold.letGo()
            for (const row of outbox) send(row)
          },
          replaced: (id) =>
            void outbox.splice(
              outbox.findIndex((row) => row.deliveryId === id),
              1,
            ),
        })
        hold.linkUp()
        const emit = (item: TranscriptItem) => {
          if (holder.readOnGate.hold(item)) return
          stored.at = item
          const event = {
            ...f.of(itemAt({ key: item.id, seq: 0, turnEpoch: 0 }), {
              transcript: 499072 + file.length,
              hook: 1,
              seq: ++seq,
            }),
            item: { kind: 'complete', item },
          } as RuntimeEvent
          const row: Row = {
            type: 'runtimeEvent',
            sessionId: f.sessionId,
            deliveryId: `d-${seq}`,
            event,
          }
          outbox.push(row)
          send(row)
        }
        const holder: { readOnGate: ReadOnGate; readingOn?: Promise<ReadOnOutcome> } = {
          readOnGate: new ReadOnGate(),
        }
        const flow = createSessionItemFlow(
          {
            startFor: () =>
              stored.at
                ? { kind: 'after', key: stored.at.id, cursor: stored.at.cursor! }
                : { kind: 'end' },
            markStarted: () => {},
            advance: (_id, item) => {
              stored.at = item as TranscriptItem
            },
            checked: () => stored.checked,
            markChecked: () => {
              stored.checked = true
            },
          },
          {
            linked: () => true,
            hold,
            newestOf: async (sessionId) => {
              asked += 1
              const answer = await service.list(f.store.hostMachine!.id, {
                type: 'chatHistoryListRequest',
                requestId: 'r',
                newestOf: sessionId,
              })
              return answer.newest
            },
          },
        )
        const handle = {
          binding: { sessionId: f.sessionId, driver: 'claude-terminal', family: 'terminal' },
          readOn: (start: ReadOnStart) =>
            readOnOnce(holder, {
              start,
              history: async () => ({ items: [...file], hasMore: false }),
              emit,
              current: () => true,
            }),
        } as unknown as AgentSessionHandle
        return {
          /** The agent writes an item; with a daemon watching it is also a live one. */
          writes: (n: number, watched: boolean) => {
            file.push(written(n))
            if (watched) emit(written(n))
          },
          adopt: () => flow.adopted(handle),
          checked: async () => await vi.waitFor(() => expect(stored.checked).toBe(true)),
          sent: async () => await Promise.all(sends),
          asked: () => asked,
        }
      }

      const keys = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, at) => `item-${from + at}`)

      it('comes in before the new items, once, right after an update from 0.4.0', async () => {
        const f = await updated({
          components: { transcript: 450135, hook: 80, seq: 1_798_697_400_502 },
          turnEpoch: 1,
          closedTurnEpoch: null,
        })
        try {
          // 0.4.0 kept the items in its event log only; the copy of them still runs.
          for (let n = 1; n <= 8; n++)
            await f.store.events.appendEvent({
              ts: AT,
              kind: RUNTIME_EVENT_LOG_KIND,
              subject: f.sessionId,
              payload: {
                ...itemAt({ key: `item-${n}`, seq: n, turnEpoch: 1 }),
                item: { kind: 'complete', item: written(n) },
              },
            })
          await f.store.database.jobs.schedule({
            workspace: f.store.workspaceId,
            kind: CHAT_COPY_RUNTIME_ITEMS.kind,
            key: '',
            lane: 'worker',
            dueAt: Date.now() + 3_600_000,
            payloadJson: null,
          })
          const daemon = daemonAfter(f, undefined)
          for (let n = 1; n <= 12; n++) daemon.writes(n, false)
          const adopting = daemon.adopt()
          // The agent goes on while the daemon asks.
          daemon.writes(13, true)
          await adopting
          daemon.writes(14, true)
          await daemon.checked()
          daemon.writes(15, true)
          await daemon.sent()
          expect(await f.stored()).toEqual(keys(9, 15))
          // From then on its own position is enough.
          await daemon.adopt()
          expect(daemon.asked()).toBe(1)
          expect(await f.stored()).toEqual(keys(9, 15))
        } finally {
          await f.close()
        }
      })

      it('heals a chat 0.5.0-edge.1 froze, though the daemon believes it sent everything', async () => {
        const f = await updated({
          components: { transcript: 450135, hook: 80, seq: 1_798_697_400_502 },
          turnEpoch: 1,
          closedTurnEpoch: null,
        })
        try {
          await storeSql(f.store).transaction(
            async () =>
              await f.store.chatItems.append(
                f.sessionId,
                Array.from({ length: 8 }, (_, at) => written(at + 1)),
              ),
          )
          const daemon = daemonAfter(f, written(51))
          for (let n = 1; n <= 51; n++) daemon.writes(n, false)
          await daemon.adopt()
          await daemon.checked()
          daemon.writes(52, true)
          await daemon.sent()
          expect(await f.stored()).toEqual(keys(1, 52))
        } finally {
          await f.close()
        }
      })
    })

    it('knows the same file under another label, and refuses another file', async () => {
      const f = await updated({
        // What a 0.4.0 daemon that had reconnected once called the file.
        segmentId: `${FILE}:after:${'a'.repeat(64)}`,
        components: { transcript: 450135, hook: 80, seq: 9 },
        turnEpoch: 3,
        closedTurnEpoch: 2,
      })
      try {
        const completed = turnEvent({ at: AT, seq: 0, turnEpoch: 3, ev: 'completed' })
        const on = { transcript: 499072, hook: 1, seq: 10 }
        expect(
          await f.outcome('other', f.of(completed, on, segmentOf('/transcript.jsonl', '8'))),
        ).toBe('unproven-segment-rotation')
        // Its items are the session's all the same: what the agent wrote is never lost.
        expect(
          await f.outcome(
            'other-item',
            f.of(
              itemAt({ key: 'a', seq: 0, turnEpoch: 3 }),
              on,
              segmentOf('/transcript.jsonl', '8'),
            ),
          ),
        ).toBe('committed')
        expect(
          await f.outcome('back', f.of(completed, { ...on, transcript: 1000 }, FILE)),
        ).toBe('cursor-not-after-checkpoint')
        // Moved to another folder by the agent: still the same file.
        expect(await f.outcome('same', f.of(completed, on, segmentOf('/moved.jsonl')))).toBe(
          'committed',
        )
        expect(await f.stored()).toEqual(['a'])
      } finally {
        await f.close()
      }
    })
  })

  it('stores a complete item the terminal-epoch-closed rule refused, and acknowledges it (acceptance 3)', async () => {
    const f = await opened()
    try {
      // A closed epoch above the turn's: the state in which the rule refused an item of an
      // epoch it had closed, other than the closing turn's own (POD-4641).
      const current = (await f.store.events.runtimeEventCheckpoint(f.sessionId))!
      await storeSql(f.store).transaction(
        async () =>
          await f.store.events.saveRuntimeEventCheckpoint({ ...current, closedTurnEpoch: 3 }),
      )
      await f.send('closed', itemAt({ key: 'closed', seq: 3, turnEpoch: 2 }))
      expect(f.ack('closed')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'closed', outcome: 'committed' },
      ])
      expect(await f.stored()).toEqual(['first', 'closed'])
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
        turnEpoch: 2,
        closedTurnEpoch: 3,
        cursor: { components: { seq: 3 } },
      })
      // The rule still fences what is not an item.
      await f.send('turn-closed', turnEvent({ at: AT, seq: 4, turnEpoch: 2, ev: 'completed' }))
      expect(f.ack('turn-closed')).toMatchObject([
        { outcome: 'rejected', rejectionReason: 'terminal-epoch-closed' },
      ])
    } finally {
      await f.close()
    }
  })

  it('closes the card of a request Claude took back between two turns (POD-9465)', async () => {
    const f = await opened()
    try {
      const { interactions } = f.registry.services
      const interaction = {
        id: 'claude-ask-r1',
        sessionId: f.sessionId,
        kind: 'permission' as const,
        payload: { v: 1 as const, toolName: 'Bash', canAlwaysAllow: false },
        askedAt: AT,
        source: 'protocol' as const,
        answerable: 'structured' as const,
      }
      const event = (seq: number, ev: InteractionEvent): RuntimeEvent => ({
        t: 'interaction',
        ev,
        at: AT,
        provenance: 'live',
        cursor: { segmentId: 'runtime-segment', components: { seq } },
        observerGeneration: 1,
        turnEpoch: 2,
      })
      await f.send('over', turnEvent({ at: AT, seq: 3, turnEpoch: 2, ev: 'completed' }))
      await interactions.ask({ interaction })
      expect(await interactions.listOpen(f.sessionId)).toHaveLength(1)
      await f.send('expired', event(4, { ev: 'expired', id: interaction.id, at: AT }))
      expect(f.ack('expired')).toMatchObject([{ outcome: 'committed' }])
      await vi.waitFor(async () => expect(await interactions.listOpen(f.sessionId)).toEqual([]))
      // It opens none there: the driver's own frame does.
      await f.send('asked', event(5, { ev: 'asked', interaction }))
      expect(f.ack('asked')).toMatchObject([
        { outcome: 'rejected', rejectionReason: 'terminal-epoch-closed' },
      ])
    } finally {
      await f.close()
    }
  })

  it('stores an older observer generation’s item apart, insert-only, and acknowledges it (acceptance 3)', async () => {
    const f = await opened()
    try {
      const before = await f.store.events.runtimeEventCheckpoint(f.sessionId)
      const rows = (await f.store.events.listRuntimeEvents(f.sessionId, 100)).length
      await f.send('stale', itemAt({ key: 'stale', seq: 9, turnEpoch: 1, observerGeneration: 0 }))
      expect(f.ack('stale')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'stale', outcome: 'committed' },
      ])
      expect(await f.stored()).toEqual(['first', 'stale'])
      // No event row and no checkpoint move: its cursor is another process's position.
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toEqual(before)
      expect(await f.store.events.listRuntimeEvents(f.sessionId, 100)).toHaveLength(rows)
      // Insert-only: an older observer never replaces what a newer one stored.
      await f.send(
        'stale-first',
        itemAt({ key: 'first', seq: 10, turnEpoch: 1, observerGeneration: 0, text: 'older text' }),
      )
      expect(f.ack('stale-first')).toMatchObject([{ outcome: 'committed' }])
      const body = await storeSql(f.store).get<{ body: string }>(
        drizzleSql`SELECT CAST(body AS TEXT) AS body FROM chat_items WHERE session_id = ${f.sessionId} AND item_key = 'first'`,
      )
      expect(JSON.parse(body!.body)).toMatchObject({ text: 'first' })
    } finally {
      await f.close()
    }
  })

  it('stores a complete item that arrives behind the checkpoint, without rewinding the checkpoint', async () => {
    const f = await opened()
    try {
      await f.send('later', itemAt({ key: 'later', seq: 5, turnEpoch: 2 }))
      expect(f.ack('later')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'later', outcome: 'committed' },
      ])
      const events = (await f.store.events.listRuntimeEvents(f.sessionId, 100)).length
      const seen: { keys: (string | undefined)[]; changes: (string | undefined)[] }[] = []
      f.registry.live.sessions.runtimeGateway.onEvents(async (_id, batch, positions) => {
        seen.push({
          keys: batch.map((event) =>
            event.t === 'item' && event.item.kind === 'complete' ? event.item.item.id : undefined,
          ),
          changes: positions.map((entry) => entry?.[0]?.change),
        })
      })
      // The earlier item was lost while the later one reached the server; its outbox replay
      // follows the checkpoint and must still be able to store and publish it.
      await f.send('earlier', itemAt({ key: 'earlier', seq: 4, turnEpoch: 2 }))
      expect(f.ack('earlier')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'earlier', outcome: 'committed' },
      ])
      expect(await f.stored()).toEqual(['first', 'later', 'earlier'])
      expect(seen).toEqual([{ keys: ['earlier'], changes: ['new'] }])
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toMatchObject({
        observerGeneration: 1,
        cursor: { segmentId: 'runtime-segment', components: { seq: 5 } },
      })
      expect(await f.store.events.listRuntimeEvents(f.sessionId, 100)).toHaveLength(events)
      // A replay of the same item is still acknowledged, writes nothing, and publishes nothing.
      await f.send('earlier-again', itemAt({ key: 'earlier', seq: 4, turnEpoch: 2 }))
      expect(f.ack('earlier-again')).toEqual([
        { type: 'runtimeEventAck', deliveryId: 'earlier-again', outcome: 'committed' },
      ])
      expect(await f.stored()).toEqual(['first', 'later', 'earlier'])
      expect(seen).toHaveLength(1)
    } finally {
      await f.close()
    }
  })

  it('a crash before the commit leaves neither the checkpoint nor the rows; the retry stores each item once (acceptance 5)', async () => {
    const f = await opened()
    try {
      const before = await f.store.events.runtimeEventCheckpoint(f.sessionId)
      const crash = vi
        .spyOn(f.store.events, 'saveRuntimeEventCheckpoint')
        .mockImplementationOnce(async () => {
          throw new Error('the process died before the commit')
        })
      const event = itemAt({ key: 'crashed', seq: 3, turnEpoch: 2 })
      await f.send('crashed', event).catch(() => undefined)
      crash.mockRestore()
      // The append ran (its rows were written) and the commit did not.
      expect(f.ack('crashed').filter((a) => a.outcome === 'committed')).toEqual([])
      expect(await f.stored()).toEqual(['first'])
      expect(await f.store.events.runtimeEventCheckpoint(f.sessionId)).toEqual(before)
      // The daemon resends from its outbox: stored once, and once only on a second resend.
      await f.send('crashed-retry', event)
      await f.send('crashed-retry-2', event)
      expect(f.ack('crashed-retry')).toMatchObject([{ outcome: 'committed' }])
      expect(f.ack('crashed-retry-2')).toMatchObject([{ outcome: 'committed' }])
      expect(await f.stored()).toEqual(['first', 'crashed'])
      expect(await f.store.chatItems.head(f.sessionId)).toBe(2)
    } finally {
      await f.close()
    }
  })

  it('tells the bus only what the store took new, and the session buffer what it took new or changed (POD-9055)', async () => {
    const f = await opened()
    const murmur = vi.spyOn(MurmurLabelTopic.prototype, 'transcriptChanged')
    try {
      const emit = vi.spyOn(f.registry.live.bus, 'emit')
      const told = () =>
        emit.mock.calls.flatMap(([name, payload]) =>
          name === 'transcript.delta'
            ? (payload as { items: { id: string; text: string }[] }).items.map(
                (item) => `${item.id}:${item.text}`,
              )
            : [],
        )
      const buffer = () =>
        f.registry.live.sessions.sessions
          .get(f.sessionId)
          ?.terminal.transcriptItems()
          .map((item) => `${item.id}:${item.text}`)
      await f.send('second', itemAt({ key: 'second', seq: 3, turnEpoch: 2 }))
      // The same item again under a new delivery: the store holds it the same, no one is told.
      await f.send('second-again', itemAt({ key: 'second', seq: 4, turnEpoch: 2 }))
      // A changed body: the buffer takes it, the bus does not hear it again.
      await f.send('second-changed', itemAt({ key: 'second', seq: 5, turnEpoch: 2, text: 'v2' }))
      for (const id of ['second', 'second-again', 'second-changed'])
        expect(f.ack(id)).toMatchObject([{ outcome: 'committed' }])
      expect(told()).toEqual(['second:second'])
      expect(buffer()).toEqual(['first:first', 'second:v2'])
      // Murmur labels listen on the same bus event: told once, for the new item.
      expect(murmur.mock.calls).toEqual([[f.sessionId]])
    } finally {
      murmur.mockRestore()
      await f.close()
    }
  })

  it('hands each event’s positions to batch listeners', async () => {
    const f = await opened()
    try {
      const seen: { kinds: string[]; positions: unknown[] }[] = []
      f.registry.live.sessions.runtimeGateway.onEvents(async (_id, events, positions) => {
        seen.push({ kinds: events.map((event) => event.t), positions: [...positions] })
      })
      await f.send('second', {
        t: 'item',
        item: {
          kind: 'complete',
          item: { id: 'second', cursor: 'native:second', role: 'user', text: 'second' },
        },
        at: AT,
        provenance: 'live',
        cursor: { segmentId: 'runtime-segment', components: { seq: 3 } },
        observerGeneration: 1,
        turnEpoch: 2,
      })
      expect(f.ack('second')).toMatchObject([{ outcome: 'committed' }])
      expect(await f.stored()).toEqual(['first', 'second'])
      expect(seen.at(-1)).toEqual({
        kinds: ['item'],
        positions: [[{ key: 'second', seq: 2, rev: 2, change: 'new' }]],
      })
    } finally {
      await f.close()
    }
  })
})

// THE ITEM READERS READ `chat_items` (POD-9054). The gate writes each finished item to the event
// log and to `chat_items` in one commit (POD-9053), so a session fed through the real gate holds
// both. The event-log reader as it was (`fromEventLog`, its newest 12,000 events cut at the last
// reset and merged by timestamp) is the oracle each reader is compared with, on the run's engine.
describe('the item readers read chat_items (POD-9054)', () => {
  const at = (second: number) => `2026-12-18T10:00:${String(second).padStart(2, '0')}.000Z`
  /**
   * A session's native transcript file, in its own order, with the items' final bodies. Two
   * timestamps disagree with the order: the tool call `t1` is dated at its start, before the
   * message written ahead of it, and `a2` has no timestamp at all.
   */
  const NATIVE: TranscriptItem[] = [
    { id: 'u1', cursor: 'native:1', role: 'user', text: 'Fix the parser', ts: at(0) },
    { id: 'a1', cursor: 'native:2', role: 'assistant', text: 'Reading the notes.', ts: at(5) },
    {
      id: 't1',
      cursor: 'native:3',
      role: 'tool',
      text: '',
      toolName: 'Read',
      toolPaths: ['/outside/notes.md'],
      toolResult: 'the notes',
      ts: at(3),
    },
    { id: 'a2', cursor: 'native:4', role: 'assistant', text: 'No timestamp here.' },
    {
      id: 't2',
      cursor: 'native:5',
      role: 'tool',
      text: '',
      toolName: 'Edit',
      toolPaths: ['/project/src/parser.ts'],
      ts: at(20),
    },
    { id: 'a3', cursor: 'native:6', role: 'assistant', text: 'Done.', ts: at(30) },
  ]
  const byId = (id: string) => NATIVE.find((item) => item.id === id)!
  /** The order the items arrive in: `t1`'s call first, its result after `a2`. */
  const ARRIVALS: TranscriptItem[] = [
    byId('u1'),
    byId('a1'),
    { ...byId('t1'), toolResult: undefined },
    byId('a2'),
    byId('t1'),
    byId('t2'),
    byId('a3'),
  ].map((item) => JSON.parse(JSON.stringify(item)) as TranscriptItem)

  const itemEvent = (seq: number, item: TranscriptItem): RuntimeEvent => ({
    t: 'item',
    item: { kind: 'complete', item },
    at: at(40 + seq),
    provenance: 'live',
    cursor: { segmentId: 'runtime-segment', components: { seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  })

  /** The event-log reader before this task, kept here as the oracle. */
  async function fromEventLog(store: SessionStore, sessionId: SessionId) {
    const rows = await store.events.runtimeItemEvents(sessionId, 0, Number.MAX_SAFE_INTEGER, 12_000)
    const reset = rows.findLastIndex((row) => row.reset)
    return mergeTranscriptItems(
      [],
      rows.slice(Math.max(0, reset)).flatMap((row) => row.items),
    )
  }

  const ids = (items: readonly TranscriptItem[]) => items.map((item) => item.id)
  const sorted = (items: readonly TranscriptItem[]) =>
    [...items].sort((a, b) => a.id.localeCompare(b.id))

  async function fed() {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const sessionId = await bindContract(registry, store)
    for (const [index, item] of ARRIVALS.entries()) {
      await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId: `reader-${index}`,
        sessionId,
        event: itemEvent(index + 1, item),
      })
    }
    const before = await fromEventLog(store, sessionId)
    return { store, registry, sessionId, before }
  }

  it('the store read: the same items as the event log, in the native file order, not by timestamp', async () => {
    const { store, registry, sessionId, before } = await fed()
    try {
      const after = await storedRuntimeTranscript(store.chatItems, sessionId)
      expect(sorted(after)).toEqual(sorted(before))
      expect(ids(after)).toEqual(ids(NATIVE))
      // The event-log reader sorted by timestamp, an item without one first.
      expect(ids(before)).toEqual(['a2', 'u1', 't1', 'a1', 't2', 'a3'])
      // The changed tool call holds its result, at the place of its call.
      expect(after[2]).toEqual(byId('t1'))
      const page = await store.chatItems.newest(sessionId, 2)
      expect(page.head).toBe(ARRIVALS.length)
      expect(page.items.map((row) => [row.key, row.seq])).toEqual([
        ['t2', 6],
        ['a3', 7],
      ])
      const earlier = await store.chatItems.before(sessionId, 6, 10)
      expect(earlier.items.map((row) => row.key)).toEqual(['u1', 'a1', 't1', 'a2'])
      expect((await store.chatItems.after(sessionId, 4, 10)).items.map((row) => row.key)).toEqual([
        't2',
        'a3',
      ])
      // Since rev 4: the result of `t1` (rev 5, seq 3), then the two new items.
      const since = await store.chatItems.since(sessionId, 4, 10)
      expect(since.items.map((row) => [row.key, row.seq, row.rev])).toEqual([
        ['t1', 3, 5],
        ['t2', 6, 6],
        ['a3', 7, 7],
      ])
      expect(since.head).toBe(7)
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('the buffer refill, the stored newest page and the availability after a restart', async () => {
    const { store, registry, sessionId, before } = await fed()
    await registry.dispose()
    const restarted = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      // The buffer folds what it is given by timestamp, as it folds a live delta: as before.
      expect(restarted.live.sessions.transcriptFor(sessionId)).toEqual(before)
      expect((await restarted.live.sessions.sessionById(sessionId))?.transcriptAvailable).toBe(true)
      expect(
        (await restarted.live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        ),
      ).toMatchObject({ transcriptAvailable: true })
      const reader = { kind: 'user' as const, id: firstAdminMemberId() }
      const page = await restarted.services.transcripts.read(
        { sessionId, direction: 'before', limit: 50 },
        reader,
      )
      // The page is the stored items in arrival order (POD-9056).
      const arrived = (await store.chatItems.newest(sessionId, 50)).items.map((row) => row.item)
      expect(page.items).toEqual(arrived)
      const short = await restarted.services.transcripts.read(
        { sessionId, direction: 'before', limit: 3 },
        reader,
      )
      expect(short.items).toEqual(arrived.slice(-3))
      expect(short.hasMore).toBe(true)
    } finally {
      await restarted.dispose()
      await store.close()
    }
  })

  it('the file-read sandbox knows exactly the paths it knew from the event log', async () => {
    const { store, registry, sessionId, before } = await fed()
    try {
      const known = knownPathsFor(before)
      expect([...known].sort()).toEqual(['/outside/notes.md', '/project/src/parser.ts'])
      const ctx = { store, machineId: store.hostMachine!.id } as never
      const verdict = async (path: string) => {
        try {
          const prepared = await prepareFileRead({ sessionId, path } as never, ctx)
          return prepared.knownPath ? 'known' : 'inside'
        } catch {
          return 'refused'
        }
      }
      for (const path of [
        '/outside/notes.md',
        '/outside/other.md',
        '/project/src/parser.ts',
        '/project/README.md',
        '/etc/passwd',
      ]) {
        const expected = known.has(path)
          ? 'known'
          : path.startsWith('/project/')
            ? 'inside'
            : 'refused'
        expect({ path, verdict: await verdict(path) }).toEqual({ path, verdict: expected })
      }
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})

// THE GATE'S COMMIT OF ONE FINISHED ITEM (POD-9054): its statements, pinned. The commit writes
// the item to `chat_items` and moves the session's checkpoint; until the stop it also appends
// the item's row to the event log.
describe("the gate's commit of a finished item", () => {
  it("pins the commit's writes, one of them the event-log row", async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const sessionId = await bindContract(registry, store)
      const route = async (seq: number) =>
        await registry.gateway.routeDaemonFrame(store.hostMachine!.id, {
          type: 'runtimeEvent',
          deliveryId: `count-${seq}`,
          sessionId,
          event: {
            t: 'item',
            item: {
              kind: 'complete',
              item: { id: `count-${seq}`, role: 'assistant', text: `item ${seq}` },
            },
            at: `2026-12-18T10:00:0${seq}.000Z`,
            provenance: 'live',
            cursor: { segmentId: 'runtime-segment', components: { seq } },
            observerGeneration: 1,
            turnEpoch: 1,
          },
        })
      // The first item stores the session's first row (and its flag); the second is the steady case.
      await settledOperation(async () => await route(1))
      const tally = await countStatements(store, async () => await settledOperation(() => route(2)))
      const queries = [...tally.byQuery].map(([query, n]) => `${n}× ${query.slice(0, 120)}`)
      const logRows = [...tally.byQuery.keys()].filter((query) =>
        /insert into "?podium_events"?/i.test(query),
      )
      expect(logRows, queries.join('\n')).toHaveLength(1)
      // The commit's writes, the gate's own on both engines: the event-log row, the item, the
      // checkpoint and the capture drain. (The frame's reads around it vary with what the
      // operation has loaded already.)
      const writes = [...tally.byQuery]
        .filter(([query]) => /^\s*(insert|update|delete)\b/i.test(query))
        .reduce((sum, [, n]) => sum + n, 0)
      expect(writes, queries.join('\n')).toBe(4)
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})

describe('a question state before its question item (POD-9056)', () => {
  it('gives a question card with options once the item is stored', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      // Bound without a driver: a driver that owns its asks sends them itself, unsynthesized.
      const sessionId = await bindContract(registry, store, undefined, null)
      const machineId = store.hostMachine!.id
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'runtimeEvent',
        deliveryId: 'question-bootstrap',
        sessionId,
        event: stateEvent({
          at: '2026-08-23T00:00:00.000Z',
          seq: 1,
          observerGeneration: 1,
          provenance: 'bootstrap',
          change: { kind: 'session_started' },
        }),
      })
      // The state comes first: the agent waits on a question whose item has not arrived.
      await reportToServer(registry, machineId, 'sessionAgentState', {
        sessionId,
        state: {
          phase: 'needs_user',
          since: '2026-08-23T00:00:01.000Z',
          nativeSubagentCount: 0,
          need: { kind: 'question', summary: 'Which colour?' },
        },
      })
      const labels = async () =>
        (await registry.services.interactions.listOpen(sessionId))
          .filter((row) => row.kind === 'question')
          .map((row) =>
            (
              row.payload as unknown as { questions: { options?: { label: string }[] }[] }
            ).questions.flatMap((question) =>
              (question.options ?? []).map((option) => option.label),
            ),
          )
      expect((await labels()).flat()).toEqual([])
      // The question item is stored: the card is asked again, with its options.
      const question = {
        questions: [
          {
            question: 'Which colour?',
            header: 'Colour',
            multiSelect: false,
            options: [{ label: 'Red' }, { label: 'Blue' }],
          },
        ],
      }
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'runtimeEvent',
        deliveryId: 'question-item',
        sessionId,
        event: {
          t: 'item',
          item: {
            kind: 'complete',
            item: {
              id: 'ask-1',
              cursor: 'ask-1',
              role: 'tool',
              text: 'AskUserQuestion',
              toolName: 'AskUserQuestion',
              toolInputJson: JSON.stringify(question),
              ts: '2026-08-23T00:00:02.000Z',
            },
          },
          at: '2026-08-23T00:00:02.000Z',
          provenance: 'live',
          cursor: { segmentId: 'runtime-segment', components: { seq: 2 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      await vi.waitFor(async () => expect(await labels()).toEqual([['Red', 'Blue']]))
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})
