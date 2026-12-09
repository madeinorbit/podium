import type { HostMetricsWire } from '@podium/model'
import { asIssueId, asMachineId } from '@podium/model'
import { type LiveServerMessage, MACHINE_QUERY_KINDS } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../bus'
import type { IssueStore } from '../issues/service/core'
import { IssueWorktreeGcModule } from '../issues/service/worktree-gc'
import { HOST_COMMANDS_TRPC, type HostState } from './registry'
import { type HostsDeps, HostsService } from './service'

// The idle-session rules and their tests moved to the daemon with POD-7681
// (`apps/daemon/src/hibernation/decider.test.ts`). What stays here is what the
// server still does with a sample: keep it, show it, and the reclaim estimate.

function sample(usedPct: number): Omit<HostMetricsWire, 'machineId' | 'name'> {
  return {
    hostname: 'box',
    sampledAt: new Date(Date.now()).toISOString(),
    memory: {
      totalBytes: 100,
      availableBytes: 100 - usedPct,
      swapTotalBytes: 0,
      swapFreeBytes: 0,
    },
  }
}

function harness(input: { queries: HostsDeps['queries'] }) {
  const deps: HostsDeps = {
    clients: () => [],
    machineName: async (id) => id,
    queries: input.queries,
  }
  return { service: new HostsService(deps, new EventBus()) }
}

describe('reclaim disk estimate cache', () => {
  it('lists a workspace inventory without measuring its paths on a default machine', async () => {
    const request = vi.fn()
    const { service } = harness({
      queries: {
        ask: request,
      } as unknown as HostsDeps['queries'],
    })
    const candidates = ['first', 'second'].map((name) => ({
      issueId: asIssueId(`issue-${name}`),
      title: name,
      worktreePath: `/${name}/tree`,
      closedAt: '2026-07-01T00:00:00.000Z',
      machineId: asMachineId(`machine-${name}`),
      present: true,
      protectedReason: null,
    }))
    const listReclaimableWorktrees = vi.fn(async () => ({
      candidates,
      orphans: [],
      diagnostics: [],
      skippedUnresolvedMachines: 1,
      allWorktreePaths: candidates.map((row) => row.worktreePath),
      reclaimableDiskPaths: candidates.map((row) => row.worktreePath),
    }))
    const state = {
      hosts: service,
      issues: { gitWorkflow: { listReclaimableWorktrees } },
    } as unknown as HostState
    const inventory = await HOST_COMMANDS_TRPC.reclaimInventory.handler(state, {})
    expect(listReclaimableWorktrees).toHaveBeenCalledExactlyOnceWith(expect.any(Number), undefined)
    expect(inventory).toEqual({
      candidates,
      orphans: [],
      diagnostics: [],
      skippedUnresolvedMachines: 1,
      estimate: { status: 'unknown', recoverableBytes: null, measuredAt: null },
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('returns measuring immediately, then serves the completed bytes for the same path sets', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const request = vi.fn(async () => ({
      recoverableBytes: 7 * 1024 ** 3,
      measuredAt: '2026-08-23T12:00:00.000Z',
    }))
    const { service } = harness({
      queries: {
        ask: request,
      } as unknown as HostsDeps['queries'],
    })

    expect(
      await service.reclaimDiskEstimate(
        ['/r', '/r/.worktrees/a'],
        ['/r/.worktrees/a'],
        asMachineId('local'),
      ),
    ).toEqual({ status: 'measuring', recoverableBytes: null, measuredAt: null })
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    expect(request).toHaveBeenCalledWith(
      MACHINE_QUERY_KINDS.hostDiskReclaimEstimate,
      asMachineId('local'),
      { roots: ['/r', '/r/.worktrees/a'], reclaimRoots: ['/r/.worktrees/a'] },
    )
    await Promise.resolve()

    expect(
      await service.reclaimDiskEstimate(
        ['/r/.worktrees/a', '/r'],
        ['/r/.worktrees/a'],
        asMachineId('local'),
      ),
    ).toEqual({
      status: 'ready',
      recoverableBytes: 7 * 1024 ** 3,
      measuredAt: '2026-08-23T12:00:00.000Z',
    })
    expect(request).toHaveBeenCalledTimes(1)

    now.mockReturnValue(5 * 60_000 + 1)
    expect(
      await service.reclaimDiskEstimate(
        ['/r/.worktrees/a', '/r'],
        ['/r/.worktrees/a'],
        asMachineId('local'),
      ),
    ).toEqual({
      status: 'measuring',
      recoverableBytes: null,
      measuredAt: null,
    })
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    now.mockRestore()
  })
})

/**
 * THE DAEMON'S EVENT-LOOP MINUTE, riding on the host metrics frame (loop design
 * §7.1).
 *
 * Two properties, and neither is about the happy path. The map is keyed by the
 * record's own `at` rather than by arrival, so a reordered or replayed frame
 * cannot install an older minute over a newer one; and the minute is taken OFF
 * the sample on the way in, so the frame every connected client receives on
 * every push from every machine does not carry it.
 */
describe('daemon loop minutes', () => {
  const MINUTE = {
    component: 'daemon' as const,
    level: 'accounting' as const,
    blockedPct: 4,
    stalls: 1,
    stallP50Ms: 10,
    stallP99Ms: 20,
    stallMaxMs: 30,
    heapUsedBytes: 1,
    rssBytes: 2,
    selfCostPct: 0.1,
  }
  const minuteAt = (at: string, utilizationPct: number) => ({ ...MINUTE, at, utilizationPct })

  /** A hosts service with a recording client: `onHostMetrics` is only the metrics path. */
  function loopHarness() {
    const sent: LiveServerMessage[] = []
    const bus = new EventBus()
    const deps: HostsDeps = {
      clients: () => [{ send: (msg: LiveServerMessage) => void sent.push(msg) }],
      machineName: async (id: string) => id,
      queries: {
        request: vi.fn(),
        settle: vi.fn(),
        nextRequestId: vi.fn(),
      } as unknown as HostsDeps['queries'],
    }
    return { service: new HostsService(deps, bus), sent, bus }
  }

  it('keeps the newest minute per machine by `at`, and ignores an older one', async () => {
    const h = loopHarness()
    const box = asMachineId('box-1')
    await h.service.onHostMetrics(box, {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    expect(h.service.loopMinutes()[box]?.utilizationPct).toBe(50)

    // The 15 s push repeats the same minute up to four times — a no-op, not a rewrite.
    await h.service.onHostMetrics(box, {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    expect(h.service.loopMinutes()[box]?.utilizationPct).toBe(50)

    await h.service.onHostMetrics(box, {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:02:00.000Z', 60),
    })
    expect(h.service.loopMinutes()[box]?.utilizationPct).toBe(60)

    // A REPLAYED OR REORDERED frame. Last-write-wins here would walk the reported
    // loop backwards with nothing in the snapshot saying it had.
    await h.service.onHostMetrics(box, {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    expect(h.service.loopMinutes()[box]?.utilizationPct).toBe(60)
  })

  it('keeps one minute per machine, not one for the fleet', async () => {
    const h = loopHarness()
    await h.service.onHostMetrics(asMachineId('box-1'), {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    // An OLDER minute from a DIFFERENT machine must still land: the newest-wins
    // comparison is per machine, and a fleet-wide one would hide a quiet host.
    await h.service.onHostMetrics(asMachineId('box-2'), {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:00:00.000Z', 5),
    })
    expect(h.service.loopMinutes()).toEqual({
      'box-1': minuteAt('2026-09-10T12:01:00.000Z', 50),
      'box-2': minuteAt('2026-09-10T12:00:00.000Z', 5),
    })
  })

  it('never forwards the minute to clients', async () => {
    const h = loopHarness()
    await h.service.onHostMetrics(asMachineId('box-1'), {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    const broadcast = h.sent.at(-1)
    expect(broadcast?.type).toBe('hostMetricsChanged')
    const hosts = (broadcast as { hosts: HostMetricsWire[] }).hosts
    expect(hosts).toHaveLength(1)
    expect(hosts[0]).not.toHaveProperty('loop')
    // …and the rest of the sample is untouched by the strip.
    expect(hosts[0]?.hostname).toBe('box')
    expect(hosts[0]?.machineId).toBe('box-1')

    // The bootstrap snapshot a fresh client receives reads the same store, so it
    // cannot carry one either.
    const bootstrap: LiveServerMessage[] = []
    h.service.snapshotFor((msg) => void bootstrap.push(msg as LiveServerMessage))
    expect((bootstrap[0] as { hosts: HostMetricsWire[] }).hosts[0]).not.toHaveProperty('loop')
  })

  it("drops a machine's minute when its daemon disconnects", async () => {
    const h = loopHarness()
    const box = asMachineId('box-1')
    await h.service.onHostMetrics(box, {
      ...sample(10),
      loop: minuteAt('2026-09-10T12:01:00.000Z', 50),
    })
    h.bus.emit('machine.disconnected', { machineId: box })
    // Not an empty minute — no entry at all. A machine that is gone reports
    // nothing, which is a different claim from a machine reporting an idle loop.
    expect(h.service.loopMinutes()).toEqual({})
  })

  it('records nothing for a daemon that sends no minute', async () => {
    const h = loopHarness()
    await h.service.onHostMetrics(asMachineId('box-1'), sample(10))
    expect(h.service.loopMinutes()).toEqual({})
  })
})

it('reclaim inventory protects a database session without consulting resident sessions', async () => {
  const machineId = asMachineId('inventory-machine')
  const issueId = asIssueId('closed-task')
  const sessionsWithStatuses = vi.fn(async () => [
    { id: 'active-session', status: 'live', cwd: '/repo/tree', machineId },
  ])
  const runningSessionFacts = vi.fn(() => {
    throw new Error('an API process holds no sessions')
  })
  const stored = {
    sessions: { sessionsWithStatuses },
    repos: { listRepos: async () => [] },
    issues: {
      listIssueRowsWhere: async () => [
        {
          id: issueId,
          title: 'Closed task',
          machineId,
          repoPath: '/repo',
          worktreePath: '/repo/tree',
          closedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    },
  }
  const core = {
    d: {
      store: stored,
      runningSessionFacts,
      getSettings: async () => ({ worktreeGc: { afterDays: 0 } }),
    },
    deps: { store: stored },
    isClosed: () => true,
    resolveWorktreeMachine: async () => machineId,
  } as unknown as IssueStore
  const gc = new IssueWorktreeGcModule(core, vi.fn())
  expect(
    (await gc.listReclaimableWorktrees(Date.parse('2026-12-09'), machineId)).candidates,
  ).toEqual([])
  expect(sessionsWithStatuses).toHaveBeenCalledExactlyOnceWith(['live', 'starting'])
  expect(runningSessionFacts).not.toHaveBeenCalled()
  sessionsWithStatuses.mockResolvedValueOnce([])
  expect(
    (await gc.listReclaimableWorktrees(Date.parse('2026-12-09'), machineId)).candidates,
  ).toMatchObject([{ issueId }])
})
