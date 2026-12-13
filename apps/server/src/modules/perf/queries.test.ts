/**
 * THE `loop` SECTION OF `perf.snapshot` (loop-profile-levels design §7.2).
 *
 * The composition is in the query rather than in the `PerfRegistry` — the
 * registry is a hot-path recorder that owns neither the accounting handle nor
 * the hosts service — so the query is where the two properties live and where
 * they have to be pinned:
 *
 *  - at level `off` there IS no accounting handle, and the section is ABSENT
 *    rather than zeroed. A zeroed section claims a perfectly idle server, which
 *    is a measurement nobody took.
 *  - the fleet's minutes are read at CALL time, not captured when the family
 *    bundle was built, because every host metrics push changes them.
 */

import {
  asSessionId,
  asUserId,
  asWorkspaceId,
  type LoopMinuteWire,
  type MachineId,
  type SessionId,
} from '@podium/model'
import {
  asCapabilityRef,
  asDeviceId,
  type ClientSwitchTrace,
  type Principal,
} from '@podium/protocol'
import type { LoopAccountingHandle, LoopAccountingSnapshot } from '@podium/runtime/loop-accounting'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { workspaceWriteMetrics } from '../../store/executor/workspace-write-metrics'
import type { SessionReach } from '../derived-family'
import type { PerfState } from './commands'
import { perfPrincipal } from './principal'
import { PERF_QUERIES, perfSnapshot } from './queries'
import { DEPLOYMENT, PerfRegistry } from './registry'

const WINDOW = {
  at: 1_800_000_060_000,
  utilizationPct: 81,
  blockedMs: 40,
  stalls: 1,
  stallMaxMs: 40,
  heapUsedBytes: 1,
  rssBytes: 2,
  selfCostMs: 0.3,
}

const MINUTE = {
  at: '2026-09-10T12:01:00.000Z',
  component: 'server' as const,
  level: 'accounting' as const,
  utilizationPct: 81,
  blockedPct: 4,
  stalls: 1,
  stallP50Ms: 10,
  stallP99Ms: 20,
  stallMaxMs: 40,
  heapUsedBytes: 1,
  rssBytes: 2,
  selfCostPct: 0.1,
}

const DAEMON_MINUTE: LoopMinuteWire = { ...MINUTE, component: 'daemon' }

/** An accounting handle whose rings are whatever the test says they are. The
 *  real one needs a timer and `/proc`; what this query does with it is select. */
const handleWith = (snapshot: LoopAccountingSnapshot): LoopAccountingHandle =>
  ({
    snapshot: () => snapshot,
    stop: () => {},
    attribute: () => {},
    delaySnapshot: () => ({ p50: 0, p99: 0, max: 0 }),
    latestWindow: () => undefined,
    latestMinute: () => undefined,
  }) as unknown as LoopAccountingHandle

const stateWith = (over: Partial<PerfState> = {}): PerfState => ({
  perf: new PerfRegistry(),
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  loopMinutes: () => ({}),
  ...over,
})

const snapshotOf = (state: PerfState) => perfSnapshot(state)

describe('perf.snapshot loop section', () => {
  it('keeps every self-hosted snapshot field, including deployment timings and the process loop', () => {
    const state = stateWith({
      loopAccounting: handleWith({
        level: 'accounting',
        component: 'server',
        windows: [WINDOW],
        minutes: [MINUTE],
      }),
    })
    state.perf.record('rpc', 'self-hosted.rpc', 12, DEPLOYMENT)
    state.perf.record('phase', 'self-hosted.phase', 34, DEPLOYMENT)
    const snapshot = snapshotOf(state)
    expect(Object.keys(snapshot).sort()).toEqual([
      'byPrincipal',
      'clientSwitches',
      'loop',
      'phases',
      'rpc',
      'sinceAt',
      'workspaceWrites',
    ])
    expect(snapshot.rpc?.['self-hosted.rpc']?.lastMs).toBe(12)
    expect(snapshot.phases?.['self-hosted.phase']?.lastMs).toBe(34)
    expect(snapshot.loop?.server).toEqual({ windows: [WINDOW], minutes: [MINUTE] })
  })
  it('reads workspace write metrics only for the transport-selected workspace', () => {
    const own = asWorkspaceId('ws_perf_own')
    const other = asWorkspaceId('ws_perf_other')
    workspaceWriteMetrics.recordQueue(own, 3)
    workspaceWriteMetrics.recordQueue(other, 9)
    const writes = snapshotOf(stateWith({ workspaceId: own })).workspaceWrites
    expect(Object.keys(writes?.byWorkspace ?? {})).toEqual([own])
    expect(writes?.byWorkspace[own]?.schedulerQueueMs.p50).toBe(3)
    expect(workspaceWriteMetrics.snapshot().byWorkspace[other]?.schedulerQueueMs.p50).toBe(9)
  })
  it('omits the section entirely when nothing is accounting', () => {
    const snapshot = snapshotOf(
      // Level `off`: the composition root passes no handle, because at `off`
      // `startLoopAccounting` installs no timer and there is no handle to pass.
      stateWith({
        loopMinutes: () => ({ 'box-1': DAEMON_MINUTE }) as Record<MachineId, LoopMinuteWire>,
      }),
    )
    expect(snapshot).not.toHaveProperty('loop')
    // The timings are unaffected — this section is additive.
    expect(snapshot.rpc).toEqual({})
    expect(snapshot.byPrincipal).toEqual({})
  })

  it("reports this server's rings and every daemon's latest minute", () => {
    const snapshot = snapshotOf(
      stateWith({
        loopAccounting: handleWith({
          level: 'accounting',
          component: 'server',
          windows: [WINDOW],
          minutes: [MINUTE],
        }),
        loopMinutes: () =>
          ({ 'box-1': DAEMON_MINUTE, 'box-2': DAEMON_MINUTE }) as Record<MachineId, LoopMinuteWire>,
      }),
    )
    expect(snapshot.loop).toEqual({
      level: 'accounting',
      server: { windows: [WINDOW], minutes: [MINUTE] },
      daemons: { 'box-1': DAEMON_MINUTE, 'box-2': DAEMON_MINUTE },
    })
  })

  it('reports an empty daemon map, not an absent section, when only the server is accounting', () => {
    // A single-machine install whose daemon has not completed its first minute.
    // The section is PRESENT — this server did measure — and `daemons` is empty,
    // which says "nobody has reported", not "nothing was measured anywhere".
    const snapshot = snapshotOf(
      stateWith({
        loopAccounting: handleWith({
          level: 'attribution',
          component: 'server',
          windows: [],
          minutes: [],
        }),
      }),
    )
    expect(snapshot.loop).toEqual({
      level: 'attribution',
      server: { windows: [], minutes: [] },
      daemons: {},
    })
  })

  it('reads the fleet minutes on every call, not once when the bundle was built', () => {
    // The hosts service map keeps changing under this query: a value captured at
    // service-selection time would report the fleet as it was at the first read
    // and never move again.
    let minutes: Record<string, LoopMinuteWire> = {}
    const state = stateWith({
      loopAccounting: handleWith({
        level: 'accounting',
        component: 'server',
        windows: [],
        minutes: [],
      }),
      loopMinutes: () => minutes as Record<MachineId, LoopMinuteWire>,
    })
    expect(snapshotOf(state).loop?.daemons).toEqual({})
    minutes = { 'box-1': DAEMON_MINUTE }
    expect(snapshotOf(state).loop?.daemons).toEqual({ 'box-1': DAEMON_MINUTE })
  })
})

describe('perf.snapshot switch traces (POD-8700)', () => {
  const trace = (switchId: string, sessionId: string): ClientSwitchTrace => ({
    switchId,
    startedAt: 1_000,
    sessionId: asSessionId(sessionId),
    mode: 'chat',
    cold: false,
    totalMs: 42,
    timedOut: false,
    marks: [],
  })
  const principalOf = (user: string): Principal => ({
    kind: 'user',
    user: asUserId(user),
    device: asDeviceId('dev'),
    capability: asCapabilityRef('cap'),
  })

  it("serves only the traces of the caller's sessions, in the ring and in every member's slice", async () => {
    const state = stateWith()
    const alice = perfPrincipal(SELF_HOSTED_WORKSPACE_ID, principalOf('user:alice'))
    const bob = perfPrincipal(SELF_HOSTED_WORKSPACE_ID, principalOf('user:bob'))
    state.perf.pushClientTrace(trace('a', 'sess-alice'), alice)
    state.perf.pushClientTrace(trace('b', 'sess-bob'), bob)
    const asked: SessionId[][] = []
    const reach: SessionReach = {
      owner: asUserId('user:bob'),
      reaches: async (id) => id === 'sess-bob',
      reachable: async (ids) => {
        asked.push([...ids])
        return new Set(ids.filter((id) => id === 'sess-bob'))
      },
    }

    const served = await PERF_QUERIES.snapshot.run(state, {}, { reach })

    expect(served.clientSwitches.map((t) => t.switchId)).toEqual(['b'])
    const slices = Object.values(served.byPrincipal)
    expect(slices).toHaveLength(2)
    expect(slices.flatMap((slice) => slice.clientSwitches.map((t) => t.switchId))).toEqual(['b'])
    expect(JSON.stringify(served)).not.toContain('sess-alice')
    // One batched owner read for the whole snapshot.
    expect(asked).toHaveLength(1)
    // The unfiltered core still holds both, so the cut is the query's.
    expect(perfSnapshot(state).clientSwitches.map((t) => t.switchId)).toEqual(['a', 'b'])
  })
})
