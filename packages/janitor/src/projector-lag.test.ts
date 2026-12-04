/**
 * THE PROJECTOR-LAG WATCH (POD-7765): `runtime.board.v1` sat on one event for
 * three and a half days and only a repeated warn line said so. These cases pin
 * the verdicts (stuck, far behind, a race that is not a stall), the commands a
 * changed verdict becomes, and the one log line.
 */
import {
  MAINTENANCE_PROTOCOL_VERSION,
  type MaintenanceCommand,
  type MaintenanceCommandReply,
  type MaintenanceHandshakeReply,
  PROJECTOR_LAG_CHECK_EVERY_MS,
  PROJECTOR_LAG_MAX_MS,
  PROJECTOR_LAG_MAX_ROWS,
  projectorLagRunKey,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  type JanitorReadSource,
  type JanitorReads,
  JanitorService,
  ProjectorLagReader,
} from './janitor'
import { type ProjectorLagFacts, ProjectorLagWatch, REPEAT_WARN_MS } from './projector-lag'

const BOARD = 'runtime.board.v1'
const T0 = Date.parse('2026-12-03T12:00:00.000Z')
const MIN = 60_000

const logSpy = () => ({ info: vi.fn(), warn: vi.fn() })

/**
 * One projector's facts: the cursor, when it last moved, the oldest event above
 * it (`pending`, its id and time) and how many wait.
 */
function facts(
  over: Partial<{
    lastEventId: number
    updatedAt: number
    pending: { id: number; ts: number } | null
    rows: number
  }>,
): ProjectorLagFacts {
  const lastEventId = over.lastEventId ?? 100
  const pending =
    over.pending === undefined ? { id: lastEventId + 1, ts: over.updatedAt ?? T0 } : over.pending
  return {
    cursors: [
      {
        projector: BOARD,
        lastEventId,
        updatedAt: new Date(over.updatedAt ?? T0).toISOString(),
        pending: pending && { id: pending.id, ts: new Date(pending.ts).toISOString() },
        unprojectedRows: pending === null ? 0 : (over.rows ?? 1),
      },
    ],
  }
}

describe('ProjectorLagWatch verdicts', () => {
  it('the oldest event waiting past the limit at two checks is lagging', () => {
    let now = T0 + PROJECTOR_LAG_MAX_MS
    const log = logSpy()
    const watch = new ProjectorLagWatch(log, () => now)
    // First check: work waits, but one sighting is not a stall.
    const first = watch.check(facts({}))
    expect(first.map((o) => o.state)).toEqual(['caught-up'])
    for (const o of first) watch.applied(o)
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    const changed = watch.check(facts({}))
    expect(changed).toHaveLength(1)
    expect(changed[0]).toMatchObject({
      projector: BOARD,
      state: 'lagging',
      lastEventId: 100,
      pendingEventId: 101,
      pendingSince: new Date(T0).toISOString(),
      unprojectedRows: 1,
    })
    expect(watch.lagging()).toEqual([BOARD])
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0]?.[1]).toMatchObject({ projector: BOARD, reason: 'stuck' })
  })

  it('an idle workspace is never lagging, however long the cursor has stood still', () => {
    let now = T0 + 10 * 24 * 60 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    watch.check(facts({ pending: null }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    watch.check(facts({ pending: null }))
    expect(watch.lagging()).toEqual([])
    expect(watch.snapshot()[BOARD]).toEqual({ unprojectedRows: 0, waitedMs: 0, lagging: false })
  })

  it("an idle workspace's first new event waits from its own time, not the cursor's last move", () => {
    let now = T0 + 2 * 60 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    // The cursor last moved two hours ago; an event appended a minute ago waits.
    watch.check(facts({ pending: { id: 101, ts: now - MIN } }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    watch.check(facts({ pending: { id: 101, ts: now - PROJECTOR_LAG_CHECK_EVERY_MS - MIN } }))
    expect(watch.lagging()).toEqual([])
    expect(watch.snapshot()[BOARD]?.waitedMs).toBe(PROJECTOR_LAG_CHECK_EVERY_MS + MIN)
  })

  it("a replayed event with an old time waits from the cursor's last move, not its own time", () => {
    let now = T0 + 2 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    // A historical replay appends a week-old timestamp under a new id.
    const replayed = { id: 101, ts: T0 - 7 * 24 * 60 * MIN }
    watch.check(facts({ updatedAt: T0, pending: replayed }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    watch.check(facts({ updatedAt: T0, pending: replayed }))
    expect(watch.lagging()).toEqual([])
  })

  it('one sighting of waiting work is not a stall: the check landed between append and projection', () => {
    let now = T0 + 2 * 60 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    watch.check(facts({ pending: null }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    watch.check(facts({ pending: { id: 101, ts: T0 } }))
    expect(watch.lagging()).toEqual([])
  })

  it('the row cap waiting at two checks is lagging even while the cursor moves', () => {
    let now = T0
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    watch.check(facts({ lastEventId: 1_000, rows: PROJECTOR_LAG_MAX_ROWS + 1 }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    const changed = watch.check(
      facts({ lastEventId: 2_000, updatedAt: now, rows: PROJECTOR_LAG_MAX_ROWS }),
    )
    expect(changed.at(-1)?.state).toBe('lagging')
    expect(watch.snapshot()[BOARD]).toMatchObject({
      unprojectedRows: PROJECTOR_LAG_MAX_ROWS,
      lagging: true,
    })
  })
})

describe('ProjectorLagWatch commands and log', () => {
  /** A watch driven to lagging: two checks of the same stall. */
  function stalled(log = logSpy()) {
    const clock = { now: T0 + PROJECTOR_LAG_MAX_MS }
    const watch = new ProjectorLagWatch(log, () => clock.now)
    for (const o of watch.check(facts({}))) watch.applied(o)
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    for (const o of watch.check(facts({}))) watch.applied(o)
    return { watch, clock, log }
  }

  it('sends a verdict once: a lasting stall sends nothing more, a recovery sends caught-up', () => {
    const { watch, clock } = stalled()
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    expect(watch.check(facts({}))).toEqual([])
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    const recovered = watch.check(facts({ lastEventId: 110, updatedAt: clock.now, pending: null }))
    expect(recovered[0]).toMatchObject({
      pendingEventId: null,
      pendingSince: null,
      unprojectedRows: 0,
    })
    expect(recovered.map((o) => o.state)).toEqual(['caught-up'])
  })

  it('sends a refused verdict again at the next check', () => {
    const clock = { now: T0 + PROJECTOR_LAG_MAX_MS }
    const watch = new ProjectorLagWatch(logSpy(), () => clock.now)
    watch.check(facts({}))
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    expect(watch.check(facts({})).map((o) => o.state)).toEqual(['lagging'])
    // Not applied (stale at the server): still the verdict to send.
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    expect(watch.check(facts({})).map((o) => o.state)).toEqual(['lagging'])
  })

  it('warns once, repeats at most hourly, and says once when it catches up', () => {
    const { watch, clock, log } = stalled()
    expect(log.warn).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 11; i += 1) {
      clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
      watch.check(facts({}))
    }
    expect(log.warn).toHaveBeenCalledTimes(1)
    clock.now += REPEAT_WARN_MS
    watch.check(facts({}))
    expect(log.warn).toHaveBeenCalledTimes(2)
    clock.now += PROJECTOR_LAG_CHECK_EVERY_MS
    watch.check(facts({ lastEventId: 200, updatedAt: clock.now, pending: null }))
    expect(log.info).toHaveBeenCalledTimes(1)
    expect(log.info.mock.calls[0]?.[0]).toBe('projector caught up with the event log')
  })

  it('checks only every few minutes', () => {
    const watch = new ProjectorLagWatch(logSpy(), () => T0)
    expect(watch.due(T0)).toBe(true)
    watch.check(facts({}))
    expect(watch.due(T0 + PROJECTOR_LAG_CHECK_EVERY_MS - 1)).toBe(false)
    expect(watch.due(T0 + PROJECTOR_LAG_CHECK_EVERY_MS)).toBe(true)
  })
})

describe('JanitorService projector-lag job', () => {
  const lease: Extract<MaintenanceHandshakeReply, { status: 'ready' }> = {
    status: 'ready',
    fencingToken: 3,
    expiresAt: '2099-01-01T00:00:00.000Z',
    messageWaitTtlMs: 1,
    autoArchiveReadWindowMs: 1,
    eventRetentionMaxAgeDays: 14,
    eventRetentionMaxRows: 50_000,
    changeKeepRows: 1,
    changeMaxAgeMs: 1,
    maintenanceCommandMaxAgeMs: 1,
    appliedMutationMaxAgeMs: 1,
    queuedMessageMaxAgeMs: 1,
    worktreeGcMode: 'off',
    worktreeGcAfterDays: 14,
  }

  it('reads one snapshot and sends caught-up first, then lagging once the stall holds', async () => {
    const counted: number[] = []
    const reads: Partial<JanitorReads> = {
      projectionCursors: async () => [
        { projector: BOARD, lastEventId: 5_502_587, updatedAt: '2026-11-30T09:52:25.000Z' },
      ],
      firstRuntimeEventAbove: async (afterId) =>
        afterId === 5_502_587 ? { id: 5_502_591, ts: '2026-11-30T09:52:26.000Z' } : null,
      runtimeEventsAboveCapped: async (_afterId, cap) => {
        counted.push(cap)
        return cap
      },
    }
    let scans = 0
    const source: JanitorReadSource = {
      scan: async (fn) => {
        scans += 1
        return await fn(reads as JanitorReads)
      },
    }
    const reader = new ProjectorLagReader(source)
    let now = T0
    const sent: MaintenanceCommand[] = []
    const service = new JanitorService({
      now: () => now,
      handshake: async () => lease,
      readExpiryCandidates: () => [],
      readProjectorLag: () => reader.read(),
      apply: async (command): Promise<MaintenanceCommandReply> => {
        sent.push(command)
        return { status: 'applied', jobKind: command.jobKind, runKey: command.runKey }
      },
    })

    await service.tick()
    // The first sighting of a 3.5-day stall: one check is not two, so caught-up
    // goes out (closing a notice an earlier process may have left open).
    expect(sent.map((c) => c.jobKind === 'projector-lag' && c.observed.state)).toEqual([
      'caught-up',
    ])
    expect(scans).toBe(1)
    // The count is a walk cut one past the limit, never the whole backlog.
    expect(counted).toEqual([PROJECTOR_LAG_MAX_ROWS + 1])

    await service.tick()
    expect(sent).toHaveLength(1)
    expect(scans).toBe(1)

    now += PROJECTOR_LAG_CHECK_EVERY_MS
    await service.tick()
    const lagging = sent.at(-1)
    expect(lagging).toMatchObject({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      jobKind: 'projector-lag',
      fencingToken: 3,
      observed: {
        projector: BOARD,
        state: 'lagging',
        lastEventId: 5_502_587,
        pendingEventId: 5_502_591,
        pendingSince: '2026-11-30T09:52:26.000Z',
        unprojectedRows: PROJECTOR_LAG_MAX_ROWS + 1,
      },
    })
    if (lagging?.jobKind !== 'projector-lag') throw new Error('expected a projector-lag command')
    expect(lagging.runKey).toBe(projectorLagRunKey(lagging.observed))
    expect(service.snapshotCounters().projectorsLagging).toEqual([BOARD])
  })

  it('a failed read is skipped and the tick goes on', async () => {
    const apply = vi.fn()
    const service = new JanitorService({
      now: () => T0,
      handshake: async () => lease,
      readExpiryCandidates: () => [],
      readProjectorLag: async () => {
        throw new Error('database is locked')
      },
      apply,
    })
    await expect(service.tick()).resolves.toBeUndefined()
    expect(apply).not.toHaveBeenCalled()
  })
})
