// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.
/**
 * The common daemon WebSocket frames run a fixed number of statements, whatever
 * the number of sessions on the server or items in the frame [POD-6149,
 * server-data rule 8]. Daemon frames are the server's largest cost (research
 * §2: about 1.25 statements per frame), so each common kind is pinned here.
 */
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { ControlMessage, MachineReportKindName } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import type { RootStoreExecutor } from './store/executor/executor'
import { agentStateBody, agentStateNow } from './test-support/agent-state-body'
import { attachHostDaemon } from './test-support/host-daemon'
import {
  reportAnyToServer,
  reportBatchToServer,
  reportHandshake,
  reportToServer,
} from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { countRoundTrips } from './test-support/round-trip-count'
import { completeRun, nextRunCommand } from './test-support/session-run'
import {
  expectArmed,
  expectConstantStatements,
  type PinnedCounts,
  quietBackgroundWork,
  type StatementPin,
  type StatementTally,
  seedStewardPoll,
  settledCommand,
  settledOperation,
} from './test-support/statement-count'

// RE-PINNED AFTER C1 (POD-6183; measured per commit on the test VM). Each
// frame now reads grants from the `grants` table where the world index held a
// copy (POD-6155 step "read grants from the table": +1 to +4 per frame, one per
// access check), and counts pending mail and queued input in SQL where counters
// were kept in memory (step "count pending mail and queued input in SQL": +1).
// Neither depends on the number of sessions. The step that answers "which
// issue owns this folder" with one indexed query (POD-6155 step 5) adds that
// query once to every frame that resolves its session's issue: +1.
//
// RE-PINNED FOR B6 (POD-6189), measured on the test VM. A frame is one
// operation now (`store/executor/operation-scope.ts`), holding the post-commit
// effects and bus reactions it starts, and the grants loader memoises for the
// whole of it: the projection inside the frame's write span, the session-owner
// check and the reprojections after it, and the publication read a resource's
// grants ONCE. Frames drop by the repeats, against the integration tip they
// were rebased on (e1db4b96b6, whose C3 dedup against stored rows adds one
// statement per commit and was not re-pinned there): agentObservation 13 -> 12,
// transcriptDelta 11 -> 10, runtimeEvent 39 -> 35, agentExit 28 -> 26,
// agentObservationRebind 21 -> 20, agentState 32 -> 28, runtimeEvent binding
// 29 -> 27; flushActivity is C3's 4. `expectGrantReads` pins one read per
// resource: the binding's second is the runtime board projection, a drain that
// serves several frames and runs each record as its own operation.
//
// RE-PINNED FOR POD-6192 (D1c of the issue map removal), measured on the
// test VM. A frame's session-access check walks the subtree scope's
// ancestors (`session-access.ts` -> `IssueHierarchyModule.ancestorIds`), which
// read the issue's parent off the in-memory issue map and now reads the issue's
// row: +1 for runtimeEvent 35 -> 36, agentExit 26 -> 27, agentState 28 -> 29.
//
// RE-PINNED FOR POD-6160 (D2a/D2b of the session map removal), measured on the
// test VM. Until the session map shrinks to running sessions, a read of a
// session that does not run also reads its durable record and compares it with
// the map (`modules/sessions/map-parity.ts` until D2g removed it; on under vitest and in development
// builds, off in a packaged one). The exited session is such a read: its row,
// offer, draft time, checkpoint and runtime-transcript presence, +5 for
// agentExit 27 -> 32. Constant in the number of sessions. D2h adds the runtime
// turn state to the satellites a record reads: 33. D2g: the map holds running
// sessions only, and the exited session leaves it when the exit frame lets it
// go; the two ownership checks after that take its owner from their pass (or
// one batched read), not its row (#eebc9238), so it stays 33. The rebind's
// conflict check reads the sessions bound to the target thread from the table
// (#bc46827d) instead of walking the map: 20 -> 21.
//
// RE-PINNED FOR POD-6216, measured on the test VM. A runtimeEvent frame
// counts the board projection drain it starts, which no longer ends with a list
// call that finds nothing (a batch shorter than the limit reached the end of
// the log): runtimeEvent 36 -> 35, runtimeEvent binding 27 -> 26.
// The projection's position is read once per gate and carried forward, and
// the cursor is written only after a record that called a port (or once per
// batch): the session-start state calls none, runtimeEvent 35 -> 33 (no
// cursor read, no cursor write); the binding calls one, 26 -> 25 (no read).
//
// RE-PINNED FOR POD-6218, measured on the test VM. The earliest admin (the
// default principal of every projection without a reader) and that member's
// settings are read once per operation, through per-operation loaders, and the
// earliest admin is one statement (the row) where it was two (the id, then the
// row by id). runtimeEvent read the admin four times and the settings twice:
// 33 -> 24; agentExit 33 -> 30; agentState 29 -> 20. Each now reads `users`,
// `meta` and `user_preferences` once.
//
// RE-PINNED FOR POD-6341, measured on the test VM (statement lists diffed
// against the integration branch's base). Sessions are private to their owner
// (design §2.3, POD-6283) and a legacy session grant decides nothing (§4.1), so
// a frame's session access check no longer reads the session's `grants`
// (#92da1c94): agentObservation 12 -> 11, transcriptDelta 10 -> 9, agentExit
// 30 -> 29, agentObservationRebind 21 -> 20, runtimeEvent binding (two checks)
// 25 -> 23. runtimeEvent and agentState read the session's owner from its row
// instead of its grants: 24 and 20, with no grant read. The activity flush's
// projection pass no longer reads the busy sessions' issues' grants (#9119be47;
// tasks are shared, §2.2, POD-6288): 4 -> 3. The users read gained a column
// (`authz_generation`), not a statement.

/**
 * Reads of the `grants` table in one tally [POD-6189]. Statement keys keep
 * their table since POD-6189, so a cut builder select still says `FROM "grants"`.
 */
const grantReads = (tally: StatementTally): number =>
  [...tally.byQuery].reduce(
    (n, [key, count]) => (/^select\b.*\bfrom "grants"/i.test(key) ? n + count : n),
    0,
  )

/**
 * A frame reads each resource's grants at most once [POD-6189]: its access
 * checks go through the per-operation loader, inside its write spans too, so
 * `resources` is the number of distinct resources the frame's work checks.
 */
const expectGrantReads = (counts: PinnedCounts, resources: number): void => {
  expect(grantReads(counts.small), 'grant reads at the small size').toBe(resources)
  expect(grantReads(counts.large), 'grant reads at the large size').toBe(resources)
}

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  ids: SessionId[]
  finishParkingRefreshes(): Promise<void>
}

/** `size` bound codex sessions; on the app-server contract driver when `contract`. */
async function fixture(size: number, contract = false): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  await seedStewardPoll(store)
  // Pin one inbound frame, with no unrelated timer-driven ledger/queue/file
  // sweeps. On a remote engine those can otherwise overlap the counted window.
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    rehearseBoot: true,
  })
  // POD-7758: rehearsal leaves services stopped; first starts need the command hand-over.
  reg.machineNudges.start()
  reg.machineCommands.start()
  // POD-7681: retain the real parking refreshes, including an exit's two triggers, without adding synthetic work to the pin.
  const parkingRefreshes = new Set<Promise<void>>()
  const refresh = reg.parkingFacts.refresh.bind(reg.parkingFacts)
  vi.spyOn(reg.parkingFacts, 'refresh').mockImplementation((ids) => {
    const pending = refresh(ids).finally(() => parkingRefreshes.delete(pending))
    parkingRefreshes.add(pending)
    return pending
  })
  const finishParkingRefreshes = async () => {
    while (parkingRefreshes.size > 0) await Promise.all(parkingRefreshes)
  }
  const frames: ControlMessage[] = []
  await settledCommand(() =>
    attachHostDaemon(
      reg,
      (message) => {
        frames.push(message)
      },
      { runSessionRuns: false },
    ),
  )
  await quietBackgroundWork(reg)
  // Complete the normal startup cursor load explicitly; later frames still
  // exercise the live durable board projection and all of its statements.
  await reg.live.sessions.runtimeGateway.replayBoardProjection()
  const ids: SessionId[] = []
  for (let i = 0; i < size; i++) {
    const { sessionId } = await settledCommand(() =>
      reg.live.sessions.createSession({
        agentKind: 'codex',
        cwd: `/w${i}`,
      }),
    )
    // POD-7758: complete the first run's lease, material, bind and result outside frame counts.
    // Explicit runs leave no fake-daemon status-poll timer reading sessions during the next frame.
    await reg.machineNudges.settled()
    await reg.machineCommands.settled()
    const command = await nextRunCommand(frames, sessionId)
    await settledOperation(() =>
      completeRun(reg, reg.sessionStore.hostMachine!.id, frames, command, {
        ...(contract ? { driverId: 'codex-app-server' } : {}),
      }),
    )
    ids.push(sessionId)
  }
  // The report handshake (POD-7725) happens once per connect, not per report: outside the count.
  await reportHandshake(reg, reg.sessionStore.hostMachine!.id)
  await settle(reg)
  // POD-7681: finish setup's parking-fact refresh before counting a frame's own work.
  await finishParkingRefreshes()
  // POD-7758: hand-over services are needed only for setup; retain rehearsal's frame-only window.
  await reg.machineNudges.close()
  await reg.machineCommands.close()
  // The probe counts completions: drain reads setup already queued without issuing synthetic SQL.
  await (store.database as unknown as { executor: RootStoreExecutor }).executor.scheduler.settled()
  return { store, reg, ids, finishParkingRefreshes }
}

/**
 * Let post-commit bus listeners, which a frame does not await, finish, and run
 * the coalesced session broadcast now. Without this a broadcast timer left by
 * setup can fire inside the counted window at one size and not the other.
 */
async function settle(reg: SessionRegistry): Promise<void> {
  await reg.changeLedger.authority.settled()
  await settledOperation(() => reg.live.sessions.flushBroadcasts())
  await reg.changeLedger.authority.settled()
  // POD-7681: finish retained setting notifications, including their machine-routing read.
  await reg.sessionStore.database.effectsSettled()
}

const route = async (f: Fixture, frame: unknown) => {
  await settledOperation(() =>
    f.reg.gateway.routeDaemonFrame(f.reg.sessionStore.hostMachine!.id, frame as never),
  )
  await settle(f.reg)
  await f.finishParkingRefreshes()
}

/** One machine report, as the daemon sends it in a batch of its own (POD-7725). */
const report = async (f: Fixture, kind: MachineReportKindName, body: unknown) => {
  await settledOperation(() =>
    reportAnyToServer(f.reg, f.reg.sessionStore.hostMachine!.id, kind, body),
  )
  await settle(f.reg)
  await f.finishParkingRefreshes()
}

const at = (second: number) => `2026-07-18T12:00:${String(second).padStart(2, '0')}.000Z`
/** A time after every session's creation: a last-active report moves only forward. */
const LATER = (second: number) => `2999-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
const idle: AgentRuntimeState = {
  phase: 'idle',
  since: at(10),
  workingMsTotal: 0,
  nativeSubagentCount: 0,
}

/**
 * The identity report that binds a resident session's lease (POD-7757), measured on the test
 * VM: the mechanism's statements, the lease row's UPDATE in a change-log commit of its own, and
 * the session's "bound" mark in a second one. Sent once per session, when the daemon learns the
 * provider session, not with every observation like the checkpoint report it replaces (19).
 * POD-7843: the mail re-check after a session change is a local refresh now, outside the
 * counted operation: 29 -> 27.
 * POD-8225 (52c1998612): an applied value report stamps its durable per-key receipt in
 * `machine_report_values` in the same transaction; required for safe parked-report replay and
 * not foldable into another table's write: 27 -> 28.
 */
const IDENTITY_STATEMENTS = 26

/**
 * The activity report of one session (POD-7679), measured on the test VM. POD-8050: the value
 * is the saved reading `session.activity`, read and upserted in its own table; the session row
 * is written only for the last-active time. Measured on a test VM: 6 -> 5.
 * POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
 * `machine_report_values`: 5 -> 6.
 */
const ACTIVITY_STATEMENTS = 6

/**
 * The final activity value of a session that stopped (POD-8055), which arrives after its exit:
 * the session is made resident again (`loads: 'any'`), the value is saved and the record's
 * last-active time moves to its `activityAt`, with the record's capture and publication.
 * Measured on a test VM.
 * POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
 * `machine_report_values`: 21 -> 22.
 * POD-9451: +1 reads the session's final values and +1 moves them: 20 -> 22.
 */
// POD-9453: the final values are read once, by the write itself: 22 -> 21.
const FINAL_ACTIVITY_STATEMENTS = 21

const pin = (
  name: string,
  run: (f: Fixture, size: number) => Promise<unknown>,
  check?: (f: Fixture) => Promise<void>,
): StatementPin<Fixture> => ({
  name,
  setup: fixture,
  target: (f) => f.store,
  run,
  ...(check ? { check: async (_result: unknown, f: Fixture) => await check(f) } : {}),
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
})

describe('daemon frames: pinned statement counts at 5 and 200', () => {
  it('agentFrame (terminal output) touches no table', async () => {
    const counts = await expectConstantStatements(
      pin(
        'agentFrame',
        async (f) =>
          await route(f, { type: 'agentFrame', sessionId: f.ids[0], seq: 0, data: 'QQ==' }),
      ),
      0,
    )
    expectGrantReads(counts, 0)
  })

  it('sessionActivity (a session turned busy) of one session among many', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessionActivity',
        async (f) =>
          await report(f, 'sessionActivity', {
            sessionId: f.ids[0],
            active: true,
            busy: true,
            lastInputAt: at(30),
            lastHumanInputAt: at(30),
            lastOutputAt: at(31),
            activityAt: null,
            submittedAt: null,
            personSubmittedAt: null,
            observedAt: at(31),
          }),
        async (f) => {
          expect(
            (await f.store.savedReadings.sessionActivities([f.ids[0]!])).get(f.ids[0]!),
          ).toMatchObject({ value: { active: true, busy: true, lastHumanInputAt: at(30) } })
        },
      ),
      // POD-7679: the mechanism's statements and the session row's write, constant in the
      // number of sessions. Measured on the test VM.
      ACTIVITY_STATEMENTS,
    )
    expect(counts.small.statements).toBeGreaterThan(0)
    expectGrantReads(counts, 0)
  })

  it('sessionActivity, the final value of a session that stopped, moves its record (POD-8055)', async () => {
    const counts = await expectConstantStatements(
      {
        ...pin(
          'final sessionActivity',
          async (f) =>
            await report(f, 'sessionActivity', {
              sessionId: f.ids[0],
              active: false,
              busy: false,
              lastInputAt: null,
              lastHumanInputAt: null,
              lastOutputAt: null,
              activityAt: LATER(40),
              submittedAt: null,
              personSubmittedAt: null,
              observedAt: LATER(40),
            }),
          async (f) => {
            expect(await f.store.sessions.getSession(f.ids[0]!)).toMatchObject({
              status: 'exited',
              finalActivityAt: LATER(40),
            })
          },
        ),
        setup: async (size) => {
          const f = await fixture(size)
          await route(f, { type: 'agentExit', sessionId: f.ids[0], code: 0, observerGeneration: 1 })
          return f
        },
      },
      FINAL_ACTIVITY_STATEMENTS,
    )
    expect(counts.small.statements).toBeGreaterThan(0)
    expectGrantReads(counts, 0)
  })

  it('sessionObserverIdentity (the observer learned its provider session) of one session among many', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessionObserverIdentity',
        async (f) =>
          await report(f, 'sessionObserverIdentity', {
            sessionId: f.ids[0],
            provider: 'codex',
            providerSessionId: 'thread-1',
            bindingVersion: 1,
            observerGeneration: 1,
          }),
        async (f) => {
          expect(await f.store.observationCheckpoints.get(f.ids[0]!)).toMatchObject({
            observationGeneration: 1,
            providerSessionId: 'thread-1',
          })
        },
      ),
      // POD-7757: replaces the checkpoint copy's report (19). One report in a batch of its own:
      // the mechanism's statements and one lease row UPDATE with its capture, constant in the
      // number of sessions. Measured on the test VM.
      IDENTITY_STATEMENTS,
    )
    expect(counts.small.statements).toBeGreaterThan(0)
    expectGrantReads(counts, 0)
  })

  // The echo confirmation behind this frame reads its rows together; that loop is
  // pinned where it runs, in modules/messages/transcript-echo.statement-count.test.ts.
  it('transcriptDelta with as many user items as the size', async () => {
    const counts = await expectConstantStatements(
      pin(
        'transcriptDelta',
        async (f, size) =>
          await route(f, {
            type: 'transcriptDelta',
            sessionId: f.ids[0],
            items: Array.from({ length: size }, (_, i) => ({
              id: `u${i}`,
              role: 'user',
              text: `[podium message msg_unknown_${i} · from x]\nx\n[end podium message msg_unknown_${i}]`,
              cursor: `c${i}`,
            })),
            tail: `c${size - 1}`,
          }),
        async (f) => {
          // ONE ITEM PATH (POD-9055): the daemon's old `transcriptDelta` is ignored.
          const session = f.reg.live.sessions.sessions.get(f.ids[0]!)
          expect(session?.transcriptAvailable).toBe(false)
          expect(session?.terminal.transcriptItems()).toEqual([])
        },
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 22 -> 15.
      // POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 15 -> 14.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 14 -> 13.
      // POD-7843: the mail re-check after a session change is a local refresh now, outside the counted operation: 13 -> 11.
      // POD-9055: the old daemon delta is ignored (one item path), so the frame stores nothing: 11 -> 0.
      0,
    )
    expectGrantReads(counts, 0)
  })

  // POD-7682: a state change event no longer leaves the daemon, so a contract session's first
  // durable runtime event is its first turn; it seeds the runtime checkpoint the same way.
  it('runtimeEvent (contract session first turn) of one session among many', async () => {
    const counts = await expectConstantStatements(
      {
        ...pin(
          'runtimeEvent',
          async (f) =>
            await route(f, {
              type: 'runtimeEvent',
              sessionId: f.ids[0],
              deliveryId: 'turn-1-20',
              event: {
                t: 'turn',
                ev: { ev: 'started', turnEpoch: 1, origin: 'human' },
                at: at(20),
                provenance: 'live',
                cursor: { segmentId: 'runtime-segment', components: { seq: 20 } },
                observerGeneration: 1,
                turnEpoch: 1,
              },
            }),
          async (f) => {
            expect(await f.store.events.runtimeEventCheckpoint(f.ids[0]!)).toMatchObject({
              sessionId: f.ids[0],
              observerGeneration: 1,
              turnEpoch: 1,
              cursor: { segmentId: 'runtime-segment', components: { seq: 20 } },
            })
            expect(f.reg.live.sessions.sessions.get(f.ids[0]!)?.status).toBe('live')
          },
        ),
        setup: async (size) => await fixture(size, true),
      },
      // Diffed against the original pin: the grouped queued_messages COUNT
      // runs four times, formerly three, for current queue state in session
      // projection/publication. Transcript presence moved from podium_events
      // GROUP BY to an indexed sessions SELECT (one for one). Net 29 -> 30.
      // POD-7597 (bd9965a2a4): an in-process session read no longer asks first
      // whether the instance has an active admin: 30 -> 29.
      // POD-7682: the frame is a turn event, not a state event: it stores the event, its
      // checkpoint, the session's recency and the board projection, with no state reduction,
      // reactions or session reads around them: 29 -> 9.
      // POD-7678: the server stamps no time on a runtime event, so the session row is not written:
      // 9 -> 8.
      // POD-8045: the session projection reads the draft times from the table, one statement
      // per pass: 8 -> 9.
      9,
    )
    expectGrantReads(counts, 0)
  })

  it('rejects runtime state for an evicted stopped session with one row read', async () => {
    await expectConstantStatements(
      {
        ...pin(
          'stopped runtimeEvent',
          async (f) =>
            await route(f, {
              type: 'runtimeEvent',
              sessionId: f.ids[0],
              deliveryId: 'stopped-state',
              event: {
                t: 'state',
                change: { kind: 'turn_completed' },
                at: at(20),
                provenance: 'bootstrap',
                cursor: { segmentId: 'runtime-segment', components: { seq: 20 } },
                observerGeneration: 2,
                turnEpoch: 1,
              },
            }),
        ),
        setup: async (size) => {
          const f = await fixture(size)
          await route(f, { type: 'agentExit', sessionId: f.ids[0], code: 0 })
          f.reg.live.sessions.residency.sweep()
          const id = f.ids[0]
          if (!id) throw new Error('missing stopped session')
          expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
          return f
        },
        check: (_result, f) => {
          const id = f.ids[0]
          if (!id) throw new Error('missing stopped session')
          expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
        },
      },
      1,
    )
  })

  it('deduplicates a parked transcript with bounded row, checkpoint and drain reads', async () => {
    const event = {
      t: 'item' as const,
      item: {
        kind: 'complete' as const,
        item: { id: 'item', role: 'assistant' as const, text: 'Done', ts: at(20) },
      },
      at: at(20),
      provenance: 'live' as const,
      cursor: { segmentId: 'runtime-segment', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 0,
    }
    await expectConstantStatements(
      {
        ...pin(
          'parked runtime duplicate',
          async (f) =>
            await route(f, {
              type: 'runtimeEvent',
              sessionId: f.ids[0],
              deliveryId: 'duplicate',
              event,
            }),
        ),
        setup: async (size) => {
          const f = await fixture(size, true)
          await route(f, {
            type: 'runtimeEvent',
            sessionId: f.ids[0],
            deliveryId: 'original',
            event,
          })
          await route(f, { type: 'agentExit', sessionId: f.ids[0], code: 0 })
          f.reg.live.sessions.residency.sweep()
          const id = f.ids[0]
          if (!id) throw new Error('missing stopped session')
          expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
          return f
        },
        check: (_result, f) => {
          const id = f.ids[0]
          if (!id) throw new Error('missing stopped session')
          expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
        },
      },
      // The duplicate complete item also reads the item store to prove the key is present.
      4,
    )
  })

  // A new terminal size reaches the row through the volatile capture (POD-7678: the 12-second
  // activity write is gone). Its flush is the test's barrier here.
  it('geometryApplied (a new terminal size) of one session among many', async () => {
    const counts = await expectConstantStatements(
      pin(
        'geometryApplied',
        async (f) => {
          await route(f, {
            type: 'geometryApplied',
            sessionId: f.ids[0],
            geometry: { cols: 90, rows: 30 },
          })
          await f.reg.live.sessions.repository.flushVolatileSessionCaptures()
        },
        async (f) => {
          expect(await f.store.sessions.getSession(f.ids[0]!)).toMatchObject({
            geometry: { cols: 90, rows: 30 },
          })
        },
      ),
      // The row's write and its capture drain, in one commit. Measured on a test VM.
      2,
    )
    expectGrantReads(counts, 0)
  })
})

// Every frame that reads a session's observation checkpoint, which comes from
// the database on each frame [POD-6159]: one primary-key read per reader,
// whatever the size. A binding event has two readers (the observer-generation
// check in the daemon lifecycle and the binding gate), so it reads twice.
describe('daemon frames that read an observation checkpoint: pinned at 5 and 200', () => {
  const exit = pin(
    'agentExit',
    async (f) =>
      await route(f, {
        type: 'agentExit',
        sessionId: f.ids[0],
        code: 0,
        observerGeneration: 1,
      }),
    async (f) => {
      const id = f.ids[0]!
      expect(await f.store.sessions.getSession(id)).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
      expect(await f.store.observationCheckpoints.get(id)).toMatchObject({
        observationGeneration: 1,
      })
    },
  )

  it('awaits the activity observer before completing an exit frame', async () => {
    const f = await fixture(5)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const activity = vi
      .spyOn(f.reg.issues.gitWorkflow, 'onSessionActivity')
      .mockImplementation(async () => await gate)
    let completed = false
    const frame = f.reg.gateway
      .routeDaemonFrame(f.reg.sessionStore.hostMachine!.id, {
        type: 'agentExit',
        sessionId: f.ids[0]!,
        code: 0,
        observerGeneration: 1,
      })
      .then(() => {
        completed = true
      })
    try {
      await vi.waitFor(() =>
        expect(activity).toHaveBeenCalledExactlyOnceWith(f.ids[0], expect.any(Function)),
      )
      expect(completed).toBe(false)
      expect(await f.store.sessions.getSession(f.ids[0]!)).toMatchObject({
        status: 'exited',
        exitCode: 0,
      })
    } finally {
      release()
      await frame
      activity.mockRestore()
      await settle(f.reg)
      await f.reg.dispose()
      await f.store.close()
    }
  })

  it('retains the interaction reaction until the frame operation settles', async () => {
    const f = await fixture(5, true)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const reaction = vi
      .spyOn(f.reg.services.interactions, 'onStateChanged')
      .mockImplementation(async () => await gate)
    let completed = false
    // POD-7682: the state reactions run on the daemon's whole-value report.
    const frame = settledOperation(() =>
      reportToServer(f.reg, f.store.hostMachine!.id, 'sessionAgentState', {
        sessionId: f.ids[0]!,
        state: { phase: 'working', since: at(20), workingMsTotal: 0, nativeSubagentCount: 0 },
      }),
    ).then(() => {
      completed = true
    })
    try {
      await vi.waitFor(() => expect(reaction).toHaveBeenCalledOnce())
      expect(completed).toBe(false)
      expect((await agentStateNow(f.store, f.ids[0]!))?.state).toBe('working')
    } finally {
      release()
      await frame
      reaction.mockRestore()
      await settle(f.reg)
      await f.reg.dispose()
      await f.store.close()
    }
  })

  it('agentExit of the fenced observer', async () => {
    // Awaiting the activity reaction preserves its producer's session lease:
    // SQLite no longer restores the exited row plus its five satellites after
    // the lease retires (37 -> 31). Postgres already read the resident session.
    // POD-7597 (bd9965a2a4): an in-process session read no longer asks first whether the
    // instance has an active admin; the exit reads its session twice: 31 -> 29 on both
    // engines (795bd717b7 re-pinned the other frames, not this one).
    // POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 29 -> 28.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 28 -> 27.
    // POD-7681: the exit drops the session's parking facts: one DELETE per trigger (the status
    // change and the exit), and the drop's settings notice reads the session's machine: 27 -> 30.
    // POD-7757: the exit event reads neither the checkpoint copy nor the terminal candidate: 30 -> 28.
    // POD-7843: the mail re-check after a session change is a local refresh now, outside the counted operation: 28 -> 26.
    // POD-7894 (97e45d75d8): lock release, interaction expiry and activity closure are durable
    // reactions now; recording their job replaces the inline follow-ups: 26 -> 22.
    // POD-8045: no session object holds a draft time; the session projection reads the draft
    // times from the table, one statement per pass: 22 -> 23.
    // POD-8055: the stop rule reads the session's saved activity in the exit's write: 23 -> 24.
    // The current row-based exit builds the session record twice (including its grouped
    // queue, draft, offer, checkpoint and transcript-presence reads). The complete exit
    // and its post-commit reads cost 28 on both engines at 5 and 200 sessions.
    // POD-9451: the stop reads the final values it writes: 26 -> 27.
    const counts = await expectConstantStatements(exit, 27)
    expectGrantReads(counts, 0)
  })

  it('agentExit pin is armed', async () => {
    await expectArmed(exit, 27, (f) => {
      const original = f.reg.gateway.routeDaemonFrame.bind(f.reg.gateway)
      const planted = vi
        .spyOn(f.reg.gateway, 'routeDaemonFrame')
        .mockImplementation(async (...args) => {
          for (const id of f.ids) await f.store.sessions.getSession(id)
          return await original(...args)
        })
      return () => planted.mockRestore()
    })
  })

  it('sessionProviderRebound onto a new provider thread', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessionProviderRebound',
        async (f) =>
          await report(f, 'sessionProviderRebound', {
            sessionId: f.ids[0],
            provider: 'codex',
            priorProviderSessionId: null,
            nextProviderSessionId: 'thread-2',
            resumeKind: 'codex-thread',
            bindingVersion: 2,
            observerGeneration: 2,
          }),
        async (f) => {
          expect(await f.store.observationCheckpoints.get(f.ids[0]!)).toMatchObject({
            providerSessionId: 'thread-2',
          })
          expect(f.reg.live.sessions.sessions.get(f.ids[0]!)?.resume).toEqual({
            kind: 'codex-thread',
            value: 'thread-2',
          })
        },
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 35 -> 30.
      // POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 30 -> 29.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 29 -> 28.
      // POD-7725: one report in a batch of its own on the machine report mechanism, measured on the
      // test VM: the machine's report record, the batch's ownership read and the compare-and-set of
      // saved-through, among others, +4 per BATCH (not per report), constant in the number of sessions: 28 -> 32.
      // POD-7757: the rebind no longer cancels a terminal candidate: 32 -> 31.
      // POD-7843: the mail re-check after a session change is a local refresh now, outside the counted operation: 31 -> 29.
      // The integration branch's row/query merges: 29 -> 28.
      // POD-9195: a changed conversation asks for the session's older history again, one
      // conditioned UPDATE in the same commit: 28 -> 29.
      29,
    )
    expectGrantReads(counts, 0)
  })

  it('commits phase observations with the agent-state report', async () => {
    const f = await fixture(1)
    try {
      const since = new Date().toISOString()
      await report(f, 'sessionAgentState', {
        sessionId: f.ids[0],
        state: { phase: 'working', since, workingMsTotal: 0, nativeSubagentCount: 0 },
      })
      await f.store.events.settleGroupedAppends()
      const before = await f.store.events.maxEventId()
      const counted = await countRoundTrips(f.store, async () => {
        await report(f, 'sessionAgentState', {
          sessionId: f.ids[0],
          state: { ...idle, since },
        })
        await f.store.events.settleGroupedAppends()
      })
      const observations = await f.store.events.listEventsSince(before, {
        kinds: ['session.phase', 'session.phase_sample', 'fleet.agent_concurrency'],
      })
      expect(observations.map((event) => event.kind).sort()).toEqual([
        'fleet.agent_concurrency',
        'session.phase',
        'session.phase_sample',
      ])
      expect(
        observations.find((event) => event.kind === 'fleet.agent_concurrency')?.payload,
      ).toEqual({
        count: 0,
      })
      expect(await f.store.sessions.getSession(f.ids[0]!)).toMatchObject({
        finalState: null,
      })
      expect((await agentStateNow(f.store, f.ids[0]!))?.state).toBe('idle')
      expect(
        [...counted.byCall].reduce(
          (total, [call, count]) => total + (call.startsWith('commit (') ? count : 0),
          0,
        ),
        `report and all three observations must share one commit: ${JSON.stringify(Object.fromEntries(counted.byCall))}`,
      ).toBe(1)
    } finally {
      await f.reg.dispose()
      await f.store.close()
    }
  })

  it('records each transition in a report batch before deferred reactions', async () => {
    const f = await fixture(2)
    const since = new Date().toISOString()
    const working: AgentRuntimeState = {
      phase: 'working',
      since,
      workingMsTotal: 0,
      nativeSubagentCount: 0,
    }
    try {
      for (const sessionId of f.ids)
        await report(f, 'sessionAgentState', { sessionId, state: working })
      const before = await f.store.events.maxEventId()
      const reactions = vi.fn()
      f.reg.bus.on('session.agentStateChanged', reactions)
      const observed = vi.fn(async () => {
        // All database recorders have completed, but no external reaction may run yet.
        expect(reactions).not.toHaveBeenCalled()
      })
      f.reg.bus.on('session.agentStateSaved', observed)
      const counted = await countRoundTrips(f.store, async () => {
        await settledOperation(() =>
          reportBatchToServer(f.reg, f.store.hostMachine!.id, [
            { kind: 'sessionAgentState', body: { sessionId: f.ids[0], state: { ...idle, since } } },
            { kind: 'sessionAgentState', body: { sessionId: f.ids[1], state: { ...idle, since } } },
            { kind: 'sessionAgentState', body: { sessionId: f.ids[0], state: working } },
          ]),
        )
        await settle(f.reg)
        await f.store.events.settleGroupedAppends()
      })
      expect(observed).toHaveBeenCalledTimes(3)
      expect(reactions).toHaveBeenCalledTimes(3)
      const rows = await f.store.events.listEventsSince(before, {
        kinds: ['session.phase', 'session.phase_sample', 'fleet.agent_concurrency'],
      })
      expect(
        rows
          .filter((row) => row.kind === 'session.phase_sample')
          .map((row) => [row.subject, row.payload]),
      ).toEqual([
        [f.ids[0], { phase: 'idle', from: 'working' }],
        [f.ids[1], { phase: 'idle', from: 'working' }],
        [f.ids[0], { phase: 'working', from: 'idle' }],
      ])
      expect(
        rows
          .filter((row) => row.kind === 'session.phase')
          .map((row) => (row.payload as { phase: string }).phase),
      ).toEqual(['idle', 'idle', 'working'])
      expect(
        rows.filter((row) => row.kind === 'fleet.agent_concurrency').map((row) => row.payload),
      ).toEqual([{ count: 1 }, { count: 0 }, { count: 1 }])
      expect(counted.byCall.get('commit (write)')).toBe(1)
    } finally {
      await f.reg.dispose()
      await f.store.close()
    }
  })

  it('rolls back observations with an aborted report and records its retry', async () => {
    const f = await fixture(1)
    const sessionId = f.ids[0]!
    const since = new Date().toISOString()
    try {
      await report(f, 'sessionAgentState', {
        sessionId,
        state: { phase: 'working', since, workingMsTotal: 0, nativeSubagentCount: 0 },
      })
      const before = await f.store.events.maxEventId()
      const reactions = vi.fn()
      f.reg.bus.on('session.agentStateChanged', reactions)
      const reports = f.reg.live.sessions.machineReports
      await expect(
        reports.hold(
          [sessionId],
          [sessionId],
          () =>
            f.store.transact(async () => {
              await reports.agentState(
                f.store.hostMachine!.id,
                agentStateBody({ sessionId, state: { ...idle, since } }),
              )
              const rows = await f.store.events.listEventsSince(before, {
                kinds: ['session.phase', 'session.phase_sample', 'fleet.agent_concurrency'],
              })
              expect(rows).toHaveLength(3)
              expect(reactions).not.toHaveBeenCalled()
              throw new Error('abort report')
            }),
          async () => {},
        ),
      ).rejects.toThrow('abort report')
      expect(await f.store.events.maxEventId()).toBe(before)
      expect(reactions).not.toHaveBeenCalled()
      expect((await agentStateNow(f.store, sessionId))?.state).toBe('working')
      await report(f, 'sessionAgentState', { sessionId, state: { ...idle, since } })
      expect(
        await f.store.events.listEventsSince(before, {
          kinds: ['session.phase', 'session.phase_sample', 'fleet.agent_concurrency'],
        }),
      ).toHaveLength(3)
      expect(reactions).toHaveBeenCalledOnce()
    } finally {
      await f.reg.dispose()
      await f.store.close()
    }
  })

  it('sessionAgentState (the daemon-owned state, POD-7682) of one session among many', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessionAgentState',
        async (f) =>
          await report(f, 'sessionAgentState', {
            sessionId: f.ids[0],
            state: idle,
          }),
        async (f) => {
          expect((await agentStateNow(f.store, f.ids[0]!))?.state).toBe('idle')
        },
      ),
      // As for runtimeEvent: one more grouped queued_messages COUNT supplies
      // the fresh queue tally; transcript presence switches tables one for one.
      // Measured at both sizes, 26 -> 27, without another session write.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 27 -> 26.
      // POD-7682: the value is stored as told (no checkpoint read, no reduction, no
      // runtime_event_checkpoints read for asks_user): 26 -> 24.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 24 -> 23.
      // POD-7725: one report in a batch of its own on the machine report mechanism, measured on the
      // test VM: the machine's report record, the batch's ownership read and the compare-and-set of
      // saved-through, among others, +4 per BATCH (not per report), constant in the number of sessions: 23 -> 27.
      // POD-7843: the mail re-check after a session change is a local refresh now, outside the counted operation: 27 -> 25.
      // POD-8045: the session projection reads the draft times from the table, one statement
      // per pass, and this frame projects twice: 25 -> 27.
      // The persisted-state path now includes three full record builds, the report head,
      // turn-hop cleanup, context reading and the pending interaction/issue-owner reads.
      // The complete frame is 36 on both engines at both sizes; no per-session scan.
      // POD-8225 (52c1998612): the applied value report's durable per-key receipt upsert in
      // `machine_report_values`, required for safe parked-report replay: 36 -> 37.
      // The integration branch's row/query merges: 37 -> 34.
      // POD-9031 checks custody on entry to idle. With no held sends, askCustody
      // reads this session's queue once at both sizes (34 -> 35).
      // POD-9448: the state is saved in session_agent_state, one upsert: 35 -> 36.
      // POD-9454: what is news is decided from the saved state before this one, and for a session
      // with none from its last stored phase row, both by key: 36 -> 38.
      // POD-9453: no write of the session row and so no change log, no capture drain and no record
      // builds for it; the fleet's count reads the saved states of the running sessions in one: 38 -> 28.
      28,
    )
    // The accepted state writes no session row (POD-9453): its saved row holds it.
    for (const tally of [counts.small, counts.large])
      expect(
        [...tally.byQuery].reduce(
          // A normalized Postgres key is shortened before the UPDATE clause. Its capture-old
          // prefix names the mutated sessions table; plain SQLite retains the UPDATE itself.
          (n, [sql, count]) =>
            /\b(?:insert into|update) "sessions"|^with "__capture_old" as \(select "sessions"\./i.test(
              sql,
            )
              ? n + count
              : n,
          0,
        ),
      ).toBe(0)
    expectGrantReads(counts, 0)
  })

  it('runtimeEvent binding of a contract session', async () => {
    const counts = await expectConstantStatements(
      {
        ...pin(
          'runtimeEvent binding',
          async (f) =>
            await route(f, {
              type: 'runtimeEvent',
              sessionId: f.ids[0],
              deliveryId: 'binding-1-21',
              event: {
                t: 'binding',
                resume: { kind: 'codex-thread', value: 'native-thread' },
                confidence: 'exact',
                ackRequested: true,
                bindingVersion: 1,
                at: at(21),
                provenance: 'live',
                cursor: { segmentId: 'runtime-segment', components: { seq: 21 } },
                observerGeneration: 1,
                turnEpoch: 1,
              },
            }),
          async (f) => {
            expect(f.reg.live.sessions.sessions.get(f.ids[0]!)?.resume).toEqual({
              kind: 'codex-thread',
              value: 'native-thread',
            })
            expect(
              await f.store.conversations.registry.podiumIds(f.store.hostMachine!.id, [
                'native-thread',
              ]),
            ).toHaveProperty('size', 1)
          },
        ),
        setup: async (size) => await fixture(size, true),
      },
      // POD-6920: derived change capture (no build before the write; one drain after it): 50 -> 35.
      // POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 35 -> 34.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (two commits): 34 -> 32.
      // POD-7843: the mail re-check after a session change is a local refresh now, outside the counted operation: 32 -> 30.
      // POD-7678: a runtime event writes no session row (the daemon reports the last-active time):
      // 30 -> 29.
      // The integration branch's row/query merges: 29 -> 28.
      // POD-9195: a changed conversation asks for the session's older history again, one
      // conditioned UPDATE in the same commit: 28 -> 29.
      29,
    )
    expectGrantReads(counts, 0)
  })
})
