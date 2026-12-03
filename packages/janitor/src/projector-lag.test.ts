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
  PROJECTOR_LAG_MAX_EVENTS,
  PROJECTOR_LAG_MAX_MS,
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

/** One projector's facts: the cursor, when it last moved, what waits above it. */
function facts(
  over: Partial<{ lastEventId: number; updatedAt: number; pending: number | null; head: number }>,
): ProjectorLagFacts {
  const lastEventId = over.lastEventId ?? 100
  return {
    cursors: [
      {
        projector: BOARD,
        lastEventId,
        updatedAt: new Date(over.updatedAt ?? T0).toISOString(),
        pendingEventId: over.pending === undefined ? lastEventId + 1 : over.pending,
      },
    ],
    headEventId: over.head ?? lastEventId + 10,
  }
}

describe('ProjectorLagWatch verdicts', () => {
  it('a cursor stuck on the same event across two checks, past the time limit, is lagging', () => {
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
    })
    expect(watch.lagging()).toEqual([BOARD])
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0]?.[1]).toMatchObject({ projector: BOARD, reason: 'stuck' })
  })

  it('a cursor that waited but moved is not stuck, however old the move', () => {
    let now = T0 + 3 * 24 * 60 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    watch.check(facts({ lastEventId: 100 }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    // A new pending event each time and a cursor that moved: a projector at work.
    watch.check(facts({ lastEventId: 150, updatedAt: now - 1_000 }))
    expect(watch.lagging()).toEqual([])
  })

  it('an event appended just before the check, after an idle hour, is not a stall', () => {
    let now = T0 + 2 * 60 * MIN
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    // Idle: nothing pending, the cursor last moved two hours ago.
    watch.check(facts({ pending: null }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    // The check lands between an append and its projection: once, not twice.
    watch.check(facts({ pending: 101 }))
    expect(watch.lagging()).toEqual([])
  })

  it('far behind the head across two checks is lagging even while the cursor moves', () => {
    let now = T0
    const watch = new ProjectorLagWatch(logSpy(), () => now)
    watch.check(facts({ lastEventId: 1_000, head: 1_000 + PROJECTOR_LAG_MAX_EVENTS + 5 }))
    now += PROJECTOR_LAG_CHECK_EVERY_MS
    const changed = watch.check(
      facts({ lastEventId: 2_000, updatedAt: now, head: 2_000 + PROJECTOR_LAG_MAX_EVENTS }),
    )
    expect(changed.at(-1)?.state).toBe('lagging')
    expect(watch.snapshot()[BOARD]).toMatchObject({
      behindEvents: PROJECTOR_LAG_MAX_EVENTS,
      lagging: true,
    })
  })

  it('nothing pending is caught up, whatever the head', () => {
    const watch = new ProjectorLagWatch(logSpy(), () => T0 + 10 * 24 * 60 * MIN)
    watch.check(facts({ pending: null, head: 10_000_000 }))
    watch.check(facts({ pending: null, head: 10_000_000 }))
    expect(watch.lagging()).toEqual([])
    expect(watch.snapshot()[BOARD]).toEqual({ behindEvents: 0, stalledForMs: 0, lagging: false })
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
    const reads: Partial<JanitorReads> = {
      projectionCursors: async () => [
        { projector: BOARD, lastEventId: 5_502_587, updatedAt: '2026-11-30T09:52:25.000Z' },
      ],
      firstRuntimeEventAbove: async (afterId) => (afterId === 5_502_587 ? 5_502_591 : null),
      maxEventId: async () => 6_231_000,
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
        headEventId: 6_231_000,
      },
    })
    if (lagging?.jobKind !== 'projector-lag') throw new Error('expected a projector-lag command')
    expect(lagging.runKey).toBe(projectorLagRunKey(lagging.observed))
    expect(service.snapshotCounters().projectorsLagging).toEqual([BOARD])
    expect(service.snapshotCounters().projectorLag[BOARD]).toMatchObject({
      behindEvents: 6_231_000 - 5_502_587,
      lagging: true,
    })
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
