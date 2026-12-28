/**
 * THE HIBERNATION DECIDER'S RULES (POD-7681). These cases are the server sweep's
 * (`apps/server/src/modules/hosts/service.test.ts`, `service-pod-4429.test.ts` and
 * `service-contract-quiet.test.ts` before POD-7681), moved with the rules and kept case for
 * case. What changed is only the harness: each machine's daemon runs its own decider, so a
 * test machine is one decider, the terminal proof is `readyToPark`, the server's park and
 * kill are the daemon's own `park` and `retire`, and the two server frames are local calls.
 *
 * Not moved: the transfer-fence deferral, which was the server's (a daemon has no fence).
 */
import { addSink, type LogRecord } from '@podium/logger'
import {
  asMachineId,
  asSessionId,
  HibernationPolicy,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type DeciderSample, type DeciderSession, HibernationDecider } from './decider'

const NOW = new Date('2026-07-17T12:00:00.000Z').getTime()
const HOUR = 60 * 60_000

/** A session as the test world holds it: the decider's view plus where it runs and its status. */
type TestSession = Omit<DeciderSession, 'childrenRunning'> & {
  machineId: MachineId
  status: 'live' | 'hibernated' | 'exited'
  childrenRunning?: boolean
}

function session(sessionId: SessionId, overrides: Partial<TestSession> = {}): TestSession {
  return {
    sessionId,
    machineId: asMachineId('local'),
    status: 'live',
    agentKind: 'claude-code',
    resume: { kind: 'claude-session', value: sessionId },
    agentState: {
      phase: 'idle',
      since: new Date(NOW - HOUR).toISOString(),
      nativeSubagentCount: 0,
      idle: { kind: 'done' },
    },
    lastActiveAt: new Date(NOW - HOUR).toISOString(),
    lastResumedAtMs: 0,
    lastInputAtMs: 0,
    lastOutputAtMs: 0,
    // THE SHELL POLICY'S INPUTS (POD-4435): agents never reach the table, so
    // these are inert here — present only because the view is total.
    hasInput: false,
    heldByTab: false,
    watched: false,
    purpose: 'shell',
    lastHeldAtMs: undefined,
    ...overrides,
  }
}

/** Unobserved harness agent: phase stays unknown (hooks never installed). */
function unobserved(sessionId: SessionId, overrides: Partial<TestSession> = {}): TestSession {
  return session(sessionId, {
    agentState: {
      phase: 'unknown',
      since: new Date(NOW - 5 * HOUR).toISOString(),
      nativeSubagentCount: 0,
    },
    lastActiveAt: new Date(NOW - 5 * HOUR).toISOString(),
    lastInputAtMs: NOW - 5 * HOUR,
    lastOutputAtMs: NOW - 5 * HOUR,
    ...overrides,
  })
}

function shell(sessionId: SessionId, overrides: Partial<TestSession> = {}): TestSession {
  return session(sessionId, {
    agentKind: 'shell',
    resume: undefined,
    agentState: undefined,
    lastActiveAt: new Date(NOW - 5 * HOUR).toISOString(),
    lastInputAtMs: NOW - 5 * HOUR,
    lastOutputAtMs: NOW - 5 * HOUR,
    // Touched by default (input 5h ago); untouched cases override both
    // lastInputAtMs and hasInput together.
    hasInput: true,
    ...overrides,
  })
}

interface TestSample extends DeciderSample {
  memory: { totalBytes: number; availableBytes: number }
}

function sample(
  usedPct: number,
  load?: { one: number; cpuCount: number },
): Omit<TestSample, 'reclaimableAttachments'> & { reclaimableAttachments?: number } {
  return {
    hostname: 'box',
    memory: { totalBytes: 100, availableBytes: 100 - usedPct },
    ...(load ? { load: { one: load.one, cpuCount: load.cpuCount } } : {}),
  }
}

/** Watch what the decider logs. */
function captureLogs() {
  const records: LogRecord[] = []
  const dispose = addSink({ name: 'test-capture', write: (record) => records.push(record) })
  return {
    records,
    at: (level: LogRecord['level']) => records.filter((r) => r.level === level),
    restore: dispose,
  }
}

/**
 * One decider per machine, as one daemon per machine runs one. `service.onHostMetrics(machine,
 * sample)` is one pass of that machine's decider over its own live sessions.
 */
function harness(input: {
  sessions: TestSession[]
  maxIdleSessions: number | null
  enabled?: boolean
  loadPerCore?: number | null
  idleShellMinutes?: number | null
  backstopMinutes?: number | null
  /** Session id → when an automation next wakes it. */
  wakeAt?: Map<string, number>
  fail?: Set<string>
  /** The sessions ready to park; every one when absent. */
  proven?: Set<string>
}) {
  const policy = HibernationPolicy.parse({
    enabled: input.enabled ?? true,
    memoryPct: 80,
    idleMinutes: 30,
    maxIdleSessions: input.maxIdleSessions,
    ...(input.loadPerCore !== undefined ? { loadPerCore: input.loadPerCore } : {}),
    ...(input.idleShellMinutes !== undefined ? { idleShellMinutes: input.idleShellMinutes } : {}),
    ...(input.backstopMinutes !== undefined ? { backstopMinutes: input.backstopMinutes } : {}),
  })
  const parked: string[] = []
  const shellParked: string[] = []
  const shellKilled: string[] = []
  const closedClientTerminals: string[] = []
  /** Every agent park the decider asked for: none may reach here unready. */
  const hibernateRequireProof: Array<{ sessionId: string }> = []
  const toMachine: Array<{ machineId: string; type: string }> = []
  /** Every non-empty readiness read, by the sessions it asked about. */
  const proofReads: string[][] = []
  const deciders = new Map<MachineId, HibernationDecider>()
  const capUnmet = new Map<MachineId, number | undefined>()
  const deciderFor = (machineId: MachineId): HibernationDecider => {
    let decider = deciders.get(machineId)
    if (decider) return decider
    decider = new HibernationDecider({
      sessions: () =>
        input.sessions
          .filter((s) => s.machineId === machineId && s.status === 'live')
          .map((s) => ({
            ...s,
            childrenRunning: s.childrenRunning ?? false,
            wakeAtMs: input.wakeAt?.get(s.sessionId) ?? s.wakeAtMs,
          })),
      readyToPark: (ids) => {
        if (ids.length > 0) proofReads.push([...ids])
        return new Set(ids.filter((id) => input.proven?.has(id) ?? true))
      },
      park: async (sessionId) => {
        const target = input.sessions.find((item) => item.sessionId === sessionId)
        if (target?.agentKind !== 'shell') hibernateRequireProof.push({ sessionId })
        if (input.fail?.has(sessionId)) return false
        if (target?.status !== 'live') return false
        target.status = 'hibernated'
        ;(target.agentKind === 'shell' ? shellParked : parked).push(sessionId)
        return true
      },
      retire: async (sessionId) => {
        if (input.fail?.has(sessionId)) return false
        const target = input.sessions.find((item) => item.sessionId === sessionId)
        if (target?.status !== 'live' || target.agentKind !== 'shell') return false
        target.status = 'exited'
        shellKilled.push(sessionId)
        return true
      },
      closeClientTerminal: (sessionId) => {
        toMachine.push({ machineId, type: 'closeClientTerminal' })
        closedClientTerminals.push(sessionId)
      },
      reclaimUnwatched: () => {
        toMachine.push({ machineId, type: 'reclaimAttachments' })
      },
    })
    deciders.set(machineId, decider)
    return decider
  }
  const service = {
    async onHostMetrics(
      machineId: MachineId,
      s: ReturnType<typeof sample> & { reclaimableAttachments?: number },
    ): Promise<void> {
      const unmet = await deciderFor(machineId).pass(
        policy,
        { ...s, reclaimableAttachments: s.reclaimableAttachments ?? 0 },
        Date.now(),
      )
      capUnmet.set(machineId, unmet)
    },
    /** The sample each machine publishes, with the decider's `idleCapUnmet`. */
    hostMetricsMessage() {
      return {
        hosts: [...capUnmet].map(([machineId, idleCapUnmet]) => ({
          machineId,
          hostname: 'box',
          ...(idleCapUnmet !== undefined ? { idleCapUnmet } : {}),
        })),
      }
    },
  }
  return {
    service,
    parked,
    shellParked,
    shellKilled,
    closedClientTerminals,
    hibernateRequireProof,
    toMachine,
    proofReads,
  }
}

describe('idle-session cap', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('proves the idle candidates of a pass in one read, not one per session (POD-7036)', async () => {
    // Fifty idle agents, none proven: the cap pass asks for candidates, finds
    // none and reports the cap unmet. Asked one at a time this was fifty
    // terminal-proof reads per pass, every sample.
    const sessions = Array.from({ length: 50 }, (_, i) =>
      session(asSessionId(`idle-${i}`), { lastActiveAt: new Date(NOW - 2 * HOUR).toISOString() }),
    )
    const { service, parked, proofReads } = harness({
      sessions,
      maxIdleSessions: 1,
      proven: new Set(),
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual([])
    // Armed: the pass did consider every idle session.
    expect(new Set(proofReads.flat())).toEqual(new Set(sessions.map((s) => s.sessionId)))
    for (const read of proofReads) expect(read).toHaveLength(50)
    expect(proofReads.length).toBeLessThanOrEqual(2)
  })

  it('converges below the cap without memory pressure, oldest effective idle first', async () => {
    const sessions = [
      session(asSessionId('old-activity-recent-input'), {
        lastActiveAt: new Date(NOW - 3 * HOUR).toISOString(),
        lastInputAtMs: NOW - 40 * 60_000,
      }),
      session(asSessionId('old-effective-idle'), {
        lastActiveAt: new Date(NOW - 2 * HOUR).toISOString(),
      }),
      session(asSessionId('newest'), {
        lastActiveAt: new Date(NOW - HOUR).toISOString(),
      }),
    ]
    const { service, parked } = harness({ sessions, maxIdleSessions: 2 })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['old-effective-idle'])
  })

  it('allows zero and re-evaluates after every successful hibernation', async () => {
    const sessions = [
      session(asSessionId('one')),
      session(asSessionId('two')),
      session(asSessionId('three')),
    ]
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['one', 'two', 'three'])
    expect(sessions.every((item) => item.status === 'hibernated')).toBe(true)
  })

  it('uses a separate conservative burst and refill budget per machine', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => session(asSessionId(`s${index}`)))
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))
    expect(parked).toHaveLength(4)

    await service.onHostMetrics(asMachineId('local'), sample(10))
    expect(parked).toHaveLength(4)

    vi.advanceTimersByTime(15_000)
    await service.onHostMetrics(asMachineId('local'), sample(10))
    expect(parked).toHaveLength(5)
  })

  it('keeps memory pressure independent of the count target and its limiter', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => session(asSessionId(`s${index}`)))
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))
    expect(parked).toHaveLength(4)

    // Count pressure has exhausted its burst, but memory has its own budget.
    await service.onHostMetrics(asMachineId('local'), sample(90))
    expect(parked).toHaveLength(5)
  })

  it('hibernates for memory pressure even when the idle count is below its target', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: 10 })

    await service.onHostMetrics(asMachineId('local'), sample(90))

    expect(parked).toEqual(['one'])
  })

  /**
   * SPEC §5's RECLAIM ORDER. An attach terminal is a convenience someone opened
   * onto a session; the session is the work. Parking an agent while a warm
   * terminal — possibly the very thing that crossed the threshold — sits idle is
   * the inversion §5 rules out.
   */
  it('gives back client terminals BEFORE parking any agent under memory pressure', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked, toMachine } = harness({ sessions, maxIdleSessions: 10 })

    await service.onHostMetrics(asMachineId('local'), {
      ...sample(90),
      reclaimableAttachments: 2,
    })

    expect(toMachine).toEqual([{ machineId: 'local', type: 'reclaimAttachments' }])
    // INSTEAD OF, not before: this sample takes no session at all. The next one
    // re-reads real memory — if freeing the terminals was enough, no agent was
    // ever touched.
    expect(parked).toEqual([])
  })

  it('parks an agent on the NEXT sample when giving the terminals back was not enough', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked, toMachine } = harness({ sessions, maxIdleSessions: 10 })

    await service.onHostMetrics(asMachineId('local'), { ...sample(90), reclaimableAttachments: 1 })
    expect(parked).toEqual([])

    // The cooldown the reclaim spent has to pass, exactly as a park's would.
    vi.advanceTimersByTime(60_000)
    await service.onHostMetrics(asMachineId('local'), { ...sample(90), reclaimableAttachments: 0 })

    expect(toMachine).toHaveLength(1)
    expect(parked).toEqual(['one'])
  })

  it('parks as it always did when there is no client terminal to give back', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked, toMachine } = harness({ sessions, maxIdleSessions: 10 })

    // Nothing to give back: the pressure relief must not stall waiting for it.
    await service.onHostMetrics(asMachineId('local'), sample(90))

    expect(toMachine).toEqual([])
    expect(parked).toEqual(['one'])
  })

  it('hibernates for load pressure using load1/cores (not load5) at the default threshold', async () => {
    // POD-526-shaped host: load1 14 on 8 cores = 1.75× ≥ default 1.5×.
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: 10 })

    await service.onHostMetrics(asMachineId('local'), sample(10, { one: 14, cpuCount: 8 }))

    expect(parked).toEqual(['one'])
  })

  it('ignores load pressure when loadPerCore is null (off)', async () => {
    const sessions = [session(asSessionId('one'))]
    const { service, parked } = harness({
      sessions,
      maxIdleSessions: null,
      loadPerCore: null,
    })

    await service.onHostMetrics(asMachineId('local'), sample(10, { one: 100, cpuCount: 1 }))

    expect(parked).toEqual([])
  })

  it('ignores a sample with no load field (pre-field daemon)', async () => {
    const sessions = [session(asSessionId('one'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: null })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual([])
  })

  it('keeps load pressure independent of the count target and its limiter', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => session(asSessionId(`s${index}`)))
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))
    expect(parked).toHaveLength(4)

    // Count pressure has exhausted its burst, but load has its own budget
    // (shared with memory via the per-machine cooldown map).
    await service.onHostMetrics(asMachineId('local'), sample(10, { one: 20, cpuCount: 8 }))
    expect(parked).toHaveLength(5)
  })

  it('shares the memory cooldown map so dual pressure parks once per window', async () => {
    const sessions = [
      session(asSessionId('first')),
      session(asSessionId('second')),
      session(asSessionId('third')),
    ]
    const { service, parked } = harness({ sessions, maxIdleSessions: null })

    // Memory parks first and spends the shared cooldown; load must not double-park.
    await service.onHostMetrics(asMachineId('local'), sample(90, { one: 20, cpuCount: 8 }))
    expect(parked).toEqual(['first'])

    await service.onHostMetrics(asMachineId('local'), sample(90, { one: 20, cpuCount: 8 }))
    expect(parked).toEqual(['first'])
  })

  it('refuses sessions that are not ready to park', async () => {
    const sessions = [session(asSessionId('legacy')), session(asSessionId('proven'))]
    const { service, parked } = harness({
      sessions,
      maxIdleSessions: 1,
      proven: new Set(['proven']),
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['proven'])
    expect(sessions[0]?.status).toBe('live')
  })

  it('logs a terminal candidate rejected solely for not being ready to park once', async () => {
    const logs = captureLogs()
    const sessions = [session(asSessionId('legacy'))]
    const { service } = harness({
      sessions,
      maxIdleSessions: null,
      proven: new Set(),
    })

    await service.onHostMetrics(asMachineId('local'), sample(90))
    await service.onHostMetrics(asMachineId('local'), sample(90))

    // ONCE, and about THIS session. `legacy` is the session id: it used to be
    // pinned by sitting next to the reason in the sentence, and is now its own
    // field, which says the same thing without depending on the wording.
    const notReady = logs.at('info').filter((r) => r.msg.includes('not ready to park'))
    expect(notReady).toHaveLength(1)
    expect(notReady[0]).toMatchObject({
      msg: expect.stringContaining('not ready to park'),
      sessionId: 'legacy',
    })
    logs.restore()
  })

  it('runs count pressure even when the memory sample cannot produce a percentage', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: 1 })
    const invalidMemory = sample(10)
    invalidMemory.memory.totalBytes = 0
    invalidMemory.memory.availableBytes = 0

    await service.onHostMetrics(asMachineId('local'), invalidMemory)

    expect(parked).toEqual(['one'])
  })
  it('retries memory pressure after a race without spending the cooldown', async () => {
    const failures = new Set(['raced'])
    const sessions = [
      session(asSessionId('raced')),
      session(asSessionId('next')),
      session(asSessionId('later')),
    ]
    const { service, parked } = harness({
      sessions,
      maxIdleSessions: null,
      fail: failures,
    })

    await service.onHostMetrics(asMachineId('local'), sample(90))
    expect(parked).toEqual(['next'])

    failures.clear()
    await service.onHostMetrics(asMachineId('local'), sample(90))
    expect(parked).toEqual(['next'])
  })

  it('keeps count-pressure burst budgets independent per machine', async () => {
    const sessions = [
      ...Array.from({ length: 5 }, (_, index) =>
        session(asSessionId(`a${index}`), { machineId: asMachineId('a') }),
      ),
      ...Array.from({ length: 5 }, (_, index) =>
        session(asSessionId(`b${index}`), { machineId: asMachineId('b') }),
      ),
    ]
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('a'), sample(10))
    await service.onHostMetrics(asMachineId('b'), sample(10))

    expect(parked.filter((id) => id.startsWith('a'))).toHaveLength(4)
    expect(parked.filter((id) => id.startsWith('b'))).toHaveLength(4)
  })

  it('tries another eligible candidate after a hibernation race', async () => {
    const sessions = [session(asSessionId('raced')), session(asSessionId('next'))]
    const { service, parked } = harness({
      sessions,
      maxIdleSessions: 1,
      fail: new Set(['raced']),
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['next'])
  })

  it('reports the remaining overage when protected sessions prevent convergence', async () => {
    const logs = captureLogs()
    const sessions = [
      session(asSessionId('parkable')),
      session(asSessionId('no-resume'), { resume: undefined }),
      session(asSessionId('recent'), { lastActiveAt: new Date(NOW - 5 * 60_000).toISOString() }),
      session(asSessionId('question'), {
        agentState: {
          phase: 'needs_user',
          since: new Date(NOW - HOUR).toISOString(),
          nativeSubagentCount: 0,
        },
      }),
    ]
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['parkable'])
    expect(logs.at('info')).toContainEqual(
      expect.objectContaining({ msg: expect.stringContaining('cap unmet'), overage: 3 }),
    )
    logs.restore()
    expect(service.hostMetricsMessage()).toMatchObject({ hosts: [{ idleCapUnmet: 3 }] })
  })

  it('disables both memory and count pressure when hibernation is disabled', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: 0, enabled: false })

    await service.onHostMetrics(asMachineId('local'), sample(90))

    expect(parked).toEqual([])
  })

  it('leaves count pressure off when the target is unlimited', async () => {
    const sessions = [session(asSessionId('one')), session(asSessionId('two'))]
    const { service, parked } = harness({ sessions, maxIdleSessions: null })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual([])
  })

  // POD-568. Finished work is reaped first, and that is ALL the lifecycle tier
  // does — every case below keeps the safety gates deciding who may be parked.
  describe('lifecycle ordering', () => {
    it('reaps closed work first, then unbound sessions, then open work', async () => {
      // Idle age is deliberately INVERTED against the tiers: the open-issue
      // session is the oldest, so age alone would park it first.
      const sessions = [
        session(asSessionId('open'), {
          issueClosed: false,
          lastActiveAt: new Date(NOW - 5 * HOUR).toISOString(),
        }),
        session(asSessionId('unbound'), {
          lastActiveAt: new Date(NOW - 3 * HOUR).toISOString(),
        }),
        session(asSessionId('closed'), {
          issueClosed: true,
          lastActiveAt: new Date(NOW - HOUR).toISOString(),
        }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['closed', 'unbound', 'open'])
    })

    it('still breaks ties inside a tier by effective idle age', async () => {
      const sessions = [
        session(asSessionId('closed-newer'), {
          issueClosed: true,
          lastActiveAt: new Date(NOW - HOUR).toISOString(),
        }),
        session(asSessionId('closed-older'), {
          issueClosed: true,
          lastActiveAt: new Date(NOW - 4 * HOUR).toISOString(),
        }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['closed-older'])
    })

    // THE CASE THE OPERATOR RULED ON. An agent that marked its issue done and
    // kept writing must not be parked ahead of live work — being first in the
    // queue is not permission to skip the gates.
    it('refuses a closed-issue session that is still producing output', async () => {
      const sessions = [
        session(asSessionId('closed-but-writing'), {
          issueClosed: true,
          lastOutputAtMs: NOW - 10_000,
        }),
        session(asSessionId('open-and-quiet'), { issueClosed: false }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['open-and-quiet'])
    })

    it('refuses a closed-issue session that has not been idle long enough', async () => {
      const sessions = [
        session(asSessionId('closed-but-active'), {
          issueClosed: true,
          lastActiveAt: new Date(NOW - 5 * 60_000).toISOString(),
        }),
        session(asSessionId('open-and-idle'), { issueClosed: false }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['open-and-idle'])
    })

    it('refuses a closed-issue session with no resume ref rather than killing it', async () => {
      const sessions = [
        session(asSessionId('closed-no-resume'), { issueClosed: true, resume: undefined }),
        session(asSessionId('open-resumable'), { issueClosed: false }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['open-resumable'])
    })

    it('orders memory-pressure candidates the same way', async () => {
      const sessions = [
        session(asSessionId('open'), {
          issueClosed: false,
          lastActiveAt: new Date(NOW - 5 * HOUR).toISOString(),
        }),
        session(asSessionId('closed'), { issueClosed: true }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: null })

      await service.onHostMetrics(asMachineId('local'), sample(90))

      expect(parked).toEqual(['closed'])
    })
  })

  // POD-565. Unobserved sessions (phase unknown / no agentState) were invisible
  // to every pressure source. Count them after a long quiet window; act only
  // when a resume ref exists; shells get a separate opt-in policy.
  describe('unobserved phase (POD-565)', () => {
    it('counts a quiet unobserved agent that HAS a resume ref — it pays its own overage', async () => {
      // Cap 1: one known idle + one long-quiet unobserved holding a resume ref →
      // overage 1, and the unobserved session is itself eligible to pay it.
      const sessions = [
        session(asSessionId('known-idle')),
        unobserved(asSessionId('hookless-resumable')),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toHaveLength(1)
    })

    it('does NOT count an unobserved session nothing can park, so no observed agent pays', async () => {
      // THE REGRESSION THIS PINS. A session with no resume ref can never enter
      // hibernateSession, so counting it would raise an overage that only
      // OBSERVED agents could pay — a debt that never retires, leaving the loop
      // in cap-unmet forever. Cap 1, one known idle plus one unparkable
      // unobserved: the overage is 0 and nobody is parked.
      const sessions = [
        session(asSessionId('known-idle')),
        unobserved(asSessionId('hookless'), { resume: undefined }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
      expect(sessions[1]?.status).toBe('live')
    })

    it('does not count a recently-active unobserved session', async () => {
      const sessions = [
        session(asSessionId('known-idle')),
        unobserved(asSessionId('still-noisy'), {
          resume: undefined,
          lastActiveAt: new Date(NOW - HOUR).toISOString(),
          lastInputAtMs: NOW - HOUR,
          lastOutputAtMs: NOW - HOUR,
        }),
      ]
      const { service, parked } = harness({ sessions, maxIdleSessions: 1 })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      // Only known-idle is in the idle-live set → under the cap of 1.
      expect(parked).toEqual([])
    })

    it('logs when unobserved quiet sessions enter the idle-live set', async () => {
      const logs = captureLogs()
      const sessions = [
        unobserved(asSessionId('hookless-a'), { resume: undefined }),
        unobserved(asSessionId('hookless-b'), { resume: undefined }),
      ]
      const { service } = harness({ sessions, maxIdleSessions: 0 })

      await service.onHostMetrics(asMachineId('local'), sample(10))
      await service.onHostMetrics(asMachineId('local'), sample(10))

      const lines = logs
        .at('info')
        .filter((r) => r.msg.includes('counting') && r.msg.includes('unobserved'))
      expect(lines).toHaveLength(1)
      // BOTH numbers. Neither of these two can be parked (no resume ref), so the
      // cap counts none of them — but the log still has to name all 2, because
      // making this tail visible is what POD-565 is for. Reporting only the
      // counted number would re-hide it. They are separate FIELDS now, so the
      // claim is on the numbers themselves rather than on a rendered sentence,
      // and `unparkable` states outright what the prose used to imply.
      expect(lines[0]).toMatchObject({ counted: 0, quiet: 2, unparkable: 2 })
      logs.restore()
    })

    it('refuses a long-quiet unobserved agent that is not ready to park', async () => {
      const sessions = [unobserved(asSessionId('hookless-resumable'))]
      const { service, parked, hibernateRequireProof } = harness({
        sessions,
        maxIdleSessions: 0,
        // Not ready — an unobserved agent has no observation provider.
        proven: new Set(),
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
    })

    it('never parks an unobserved session without a resume ref', async () => {
      const sessions = [unobserved(asSessionId('no-resume'), { resume: undefined })]
      const { service, parked, hibernateRequireProof } = harness({
        sessions,
        maxIdleSessions: 0,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('a quiet shell does not inflate the cap while idleShellMinutes is off', async () => {
      // With the shell grace off, the reaper still runs but row 6 disables
      // itself — and this touched shell with an open issue is durable under
      // every other row too, so nothing on this host parks it. Counting it
      // would make the known-idle agent pay for a session no policy is acting
      // on. The POD-526 host had a shell quiet since Jul 21 sitting behind
      // exactly this.
      const sessions = [session(asSessionId('known-idle')), shell(asSessionId('old-shell'))]
      const { service, parked, shellParked } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(shellParked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
      expect(sessions[1]?.status).toBe('live')
    })

    it('the same shell DOES count once idleShellMinutes turns the policy on', async () => {
      // The predicate follows the policy rather than a constant: switch shell
      // reaping on and the shell becomes countable in the same breath. But the
      // policy — not the timer — decides now: a touched shell with an open
      // issue is durable, so the cap pressure falls on the agent instead.
      // Cap 1 with two sessions is an overage of 1; the shell is kept and the
      // agent is spared nothing.
      const sessions = [session(asSessionId('known-idle')), shell(asSessionId('old-shell'))]
      const { service, parked, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: 1,
        idleShellMinutes: 1,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual([])
      expect(shellKilled).toEqual([])
      expect(parked).toEqual(['known-idle'])
      expect(sessions[1]?.status).toBe('live')
    })

    it('keeps a touched shell with an open issue however long it sits quiet', async () => {
      // THE HEADLINE CHANGE (POD-4435): quiet time no longer parks shells. A
      // shell that received input stays while its issue is open — 48 hours of
      // quiet included — where the old timer parked it after idleShellMinutes.
      // (The backstop is raised out of the way so this pins the reaper row,
      // not the last resort; the backstop has its own test below.)
      const sessions = [
        shell(asSessionId('old-shell'), {
          lastActiveAt: new Date(NOW - 48 * HOUR).toISOString(),
          lastInputAtMs: NOW - 48 * HOUR,
          lastOutputAtMs: NOW - 48 * HOUR,
        }),
        shell(asSessionId('fresh-shell'), {
          lastActiveAt: new Date(NOW - 60_000).toISOString(),
          lastInputAtMs: NOW - 60_000,
          lastOutputAtMs: NOW - 60_000,
        }),
      ]
      const { service, parked, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 24,
        backstopMinutes: 30 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual([])
      expect(shellKilled).toEqual([])
      expect(parked).toEqual([])
      expect(sessions.every((item) => item.status === 'live')).toBe(true)
    })

    it('kills an untouched shell unheld past the idle grace', async () => {
      // No input ever, no tab holding it, unheld for longer than
      // idleShellMinutes: the release the server never saw (the browser closed
      // with the tab still open). The grace is measured in UNHELD time, not
      // quiet time.
      const sessions = [
        shell(asSessionId('abandoned'), {
          lastActiveAt: new Date(NOW - 48 * 60_000).toISOString(),
          lastInputAtMs: 0,
          lastOutputAtMs: NOW - 48 * 60_000,
          hasInput: false,
          heldByTab: false,
          watched: false,
          lastHeldAtMs: NOW - 48 * 60_000,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 24,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellKilled).toEqual(['abandoned'])
      expect(shellParked).toEqual([])
    })

    it('keeps an untouched shell unheld inside the grace: a blip is not a close', async () => {
      const sessions = [
        shell(asSessionId('blipped'), {
          lastActiveAt: new Date(NOW - 48 * 60_000).toISOString(),
          lastInputAtMs: 0,
          lastOutputAtMs: NOW - 48 * 60_000,
          hasInput: false,
          heldByTab: false,
          watched: false,
          lastHeldAtMs: NOW - 5 * 60_000,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 24,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellKilled).toEqual([])
      expect(shellParked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('parks a touched shell whose issue closed', async () => {
      // (Backstop raised out of the way as above, so this pins the
      // owner-gone row rather than the last resort.)
      const sessions = [
        shell(asSessionId('finished'), {
          lastActiveAt: new Date(NOW - 48 * HOUR).toISOString(),
          lastInputAtMs: NOW - 48 * HOUR,
          lastOutputAtMs: NOW - 48 * HOUR,
          issueClosed: true,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 24,
        backstopMinutes: 30 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual(['finished'])
      expect(shellKilled).toEqual([])
    })

    it('never parks a shell of a closed issue under the person typing in it (POD-9355)', async () => {
      const used = shell(asSessionId('in-use'), {
        lastActiveAt: new Date(NOW - 5_000).toISOString(),
        lastInputAtMs: NOW - 2_000,
        lastOutputAtMs: NOW - 2_000,
        issueClosed: true,
      })
      for (const heldByTab of [true, false]) {
        const { service, shellParked, shellKilled } = harness({
          sessions: [{ ...used, heldByTab, lastHeldAtMs: undefined }],
          maxIdleSessions: null,
          idleShellMinutes: 1,
          backstopMinutes: 2880,
        })
        await service.onHostMetrics(asMachineId('local'), sample(10))
        expect(shellParked).toEqual([])
        expect(shellKilled).toEqual([])
      }
    })

    it('parks a touched shell with a closed issue when idleShellMinutes is off', async () => {
      // THE HEADER IS RIGHT (this issue): a null grace disables only row 6,
      // so the reaper still evaluates rows 3 and 7 for shells. A touched
      // shell whose issue closed is parked by the reaper tick even with the
      // grace off (backstop raised out of the way to pin row 7).
      const sessions = [
        shell(asSessionId('finished-off'), {
          lastActiveAt: new Date(NOW - 48 * HOUR).toISOString(),
          lastInputAtMs: NOW - 48 * HOUR,
          lastOutputAtMs: NOW - 48 * HOUR,
          issueClosed: true,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 30 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual(['finished-off'])
      expect(shellKilled).toEqual([])
    })

    it('keeps a login shell past the backstop when idleShellMinutes is off', async () => {
      // Row 2 precedes row 3: the login exemption is one table line, so a
      // login pane is kept however long it sits — no protection flag beside
      // the table, and no grace needed.
      const sessions = [
        shell(asSessionId('login-past-backstop'), {
          purpose: 'login',
          lastActiveAt: new Date(NOW - 5 * 24 * HOUR).toISOString(),
          lastInputAtMs: NOW - 5 * 24 * HOUR,
          lastOutputAtMs: NOW - 5 * 24 * HOUR,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 2 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual([])
      expect(shellKilled).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('never auto-parks a native login shell', async () => {
      // The login exemption is one line in the policy table now (purpose), not
      // a skip beside it — same verdict, single decision point.
      const sessions = [
        shell(asSessionId('login-shell'), { purpose: 'login' }),
        shell(asSessionId('ordinary-shell')),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 1,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual([])
      expect(shellKilled).toEqual([])
      expect(sessions[0]?.status).toBe('live')
      expect(sessions[1]?.status).toBe('live')
    })

    it('does not make an idle agent pay for a protected login shell', async () => {
      const sessions = [
        session(asSessionId('known-idle')),
        shell(asSessionId('login-shell'), { purpose: 'login' }),
      ]
      const { service, parked, shellParked } = harness({
        sessions,
        maxIdleSessions: 1,
        idleShellMinutes: 1,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(shellParked).toEqual([])
      expect(sessions.every((item) => item.status === 'live')).toBe(true)
    })

    it('leaves shells alone when idleShellMinutes is explicitly off', async () => {
      // The reaper still evaluates with the grace off (row 6 disables
      // itself); this touched shell with an open issue is durable, so the
      // outcome is still "alone".
      const sessions = [shell(asSessionId('ancient-shell'))]
      const { service, shellParked } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellParked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('retires the oldest actionable shell first, one per sample', async () => {
      // Two untouched shells past the grace: oldest unheld goes, the other
      // waits for the next sample — the one-action discipline survives the
      // policy change.
      const untouched = (unheldMs: number) => ({
        lastInputAtMs: 0,
        lastOutputAtMs: NOW - unheldMs,
        lastActiveAt: new Date(NOW - unheldMs).toISOString(),
        hasInput: false,
        heldByTab: false,
        watched: false,
        lastHeldAtMs: NOW - unheldMs,
      })
      const sessions = [
        shell(asSessionId('newer'), untouched(30 * 60_000)),
        shell(asSessionId('older'), untouched(72 * 60_000)),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: 24,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellKilled).toEqual(['older'])
      expect(shellParked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })
  })

  /**
   * THE ATTACH-TUI WARM-PARK ROW (POD-4524, the daemon's since POD-7681). An
   * unwatched server-family session past its warm TTL gets its client terminal
   * closed — the viewer dropped, the agent untouched. Never a park or a retire.
   */
  describe('attach-TUI warm park (POD-4524)', () => {
    const attachTui = (sessionId: SessionId, overrides: Partial<TestSession> = {}): TestSession =>
      session(sessionId, {
        purpose: 'attach-tui',
        watched: false,
        heldByTab: false,
        lastUnwatchedAtMs: NOW - 31 * 60_000,
        ...overrides,
      })

    it('closes the client terminal of an unwatched TUI past its warm TTL, agent row untouched', async () => {
      const sessions = [attachTui(asSessionId('cold-tui'))]
      const { service, closedClientTerminals, parked, shellParked, shellKilled, toMachine } =
        harness({
          sessions,
          maxIdleSessions: null,
          idleShellMinutes: null,
        })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(closedClientTerminals).toEqual(['cold-tui'])
      expect(toMachine).toContainEqual({ machineId: 'local', type: 'closeClientTerminal' })
      // THE TRAP the review named: the server's park/kill verbs must not apply
      // here — the agent row stays live, nothing hibernated or tombstoned.
      expect(parked).toEqual([])
      expect(shellParked).toEqual([])
      expect(shellKilled).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('keeps a watched TUI: the window is held off while somebody renders native', async () => {
      const sessions = [
        attachTui(asSessionId('watched-tui'), {
          watched: true,
          heldByTab: true,
          lastUnwatchedAtMs: undefined,
        }),
      ]
      const { service, closedClientTerminals } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(closedClientTerminals).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('keeps a TUI inside its warm window', async () => {
      const sessions = [
        attachTui(asSessionId('fresh-tui'), { lastUnwatchedAtMs: NOW - 5 * 60_000 }),
      ]
      const { service, closedClientTerminals } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(closedClientTerminals).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('keeps a TUI never seen watched-then-unwatched: no client terminal, nothing to do', async () => {
      const sessions = [attachTui(asSessionId('never-watched'), { lastUnwatchedAtMs: undefined })]
      const { service, closedClientTerminals } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(closedClientTerminals).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('orders once per unwatched window, and re-arms when watched again', async () => {
      const id = asSessionId('flapping-tui')
      const sessions = [attachTui(id)]
      const { service, closedClientTerminals } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))
      await service.onHostMetrics(asMachineId('local'), sample(10))
      expect(closedClientTerminals).toEqual([id])

      // Watched again clears the one-shot; leaving once more orders again.
      sessions[0] = attachTui(id, { watched: true, heldByTab: true, lastUnwatchedAtMs: undefined })
      await service.onHostMetrics(asMachineId('local'), sample(10))
      expect(closedClientTerminals).toEqual([id])

      sessions[0] = attachTui(id)
      await service.onHostMetrics(asMachineId('local'), sample(10))
      expect(closedClientTerminals).toEqual([id, id])
    })
  })

  /**
   * The backstop's one guard on a later wake-up (`wakeAt`, an automation that
   * targets the session): a session it wakes later is spared.
   */
  describe('idle backstop', () => {
    const ancient = (sessionId: SessionId): TestSession =>
      session(sessionId, {
        agentState: undefined,
        lastActiveAt: new Date(NOW - 5 * 24 * HOUR).toISOString(),
        lastInputAtMs: NOW - 5 * 24 * HOUR,
        lastOutputAtMs: NOW - 5 * 24 * HOUR,
      })

    it('parks a session quiet past the backstop', async () => {
      const sessions = [ancient(asSessionId('forgotten'))]
      const { service, parked } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 2 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['forgotten'])
    })

    it('kills (not parks) a shell quiet past the backstop', async () => {
      // THE LAST RESORT (POD-4435): the backstop is the only quiet timer that
      // still decides for shells, and its verb is kill — a touched shell that
      // sat five days is tombstoned, not parked.
      const sessions = [
        shell(asSessionId('forgotten-shell'), {
          lastActiveAt: new Date(NOW - 5 * 24 * HOUR).toISOString(),
          lastInputAtMs: NOW - 5 * 24 * HOUR,
          lastOutputAtMs: NOW - 5 * 24 * HOUR,
        }),
      ]
      const { service, shellParked, shellKilled } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 2 * 24 * 60,
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(shellKilled).toEqual(['forgotten-shell'])
      expect(shellParked).toEqual([])
    })

    it.each([
      'proof',
      'resume',
      'working',
      'unknown floor',
    ] as const)('cannot bypass %s at the backstop', async (missing) => {
      const target = ancient(asSessionId('unsafe'))
      if (missing === 'resume') target.resume = undefined
      if (missing === 'working')
        target.agentState = { phase: 'working', since: target.lastActiveAt, nativeSubagentCount: 0 }
      if (missing === 'unknown floor') {
        target.lastActiveAt = new Date(NOW - 2 * HOUR).toISOString()
        target.lastInputAtMs = target.lastOutputAtMs = NOW - 2 * HOUR
      }
      const { service, parked, hibernateRequireProof } = harness({
        sessions: [target],
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 60,
        proven: missing === 'proof' ? new Set() : new Set(['unsafe']),
      })
      await service.onHostMetrics(asMachineId('local'), sample(10))
      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
      expect(target.status).toBe('live')
    })

    it('leaves a backstop-quiet session alone when a wake-up is already scheduled', async () => {
      const sessions = [ancient(asSessionId('forgotten'))]
      const { service, parked } = harness({
        sessions,
        maxIdleSessions: null,
        idleShellMinutes: null,
        backstopMinutes: 2 * 24 * 60,
        wakeAt: new Map([['forgotten', NOW + HOUR]]),
      })

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })
  })
})
/**
 * POD-4429 regression guard (`service-pod-4429.test.ts` before POD-7681): the idle-shell
 * default is 60 minutes, so an open dock shell sitting at its prompt is not parked one minute
 * after the last keystroke. These omit idleShellMinutes so the default applies.
 */
describe('POD-4429 idle-shell default', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  // Touched (typed quietMs ago), open issue, never seen held: the dock shell at its prompt.
  const dockShell = (sessionId: SessionId, quietMs: number): TestSession =>
    shell(sessionId, {
      lastActiveAt: new Date(NOW - quietMs).toISOString(),
      lastResumedAtMs: 0,
      lastInputAtMs: NOW - quietMs,
      lastOutputAtMs: NOW - quietMs,
    })

  it('defaults idleShellMinutes to 60', () => {
    expect(HibernationPolicy.parse({}).idleShellMinutes).toBe(60)
  })

  it('leaves a dock shell quiet for 59 minutes live under the default', async () => {
    const sessions = [dockShell(asSessionId('dock-59'), 59 * 60_000)]
    const { service, shellParked } = harness({
      sessions,
      maxIdleSessions: null,
      backstopMinutes: null,
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(shellParked).toEqual([])
    expect(sessions[0]?.status).toBe('live')
  })

  it('parks a dock shell quiet for 61 minutes under the default', async () => {
    // SUPERSEDED BY POD-4435: quiet time no longer parks shells at all. A
    // touched shell with an open issue is durable — it stays, where the old
    // timer parked it. Kept as the guard's second half: the default still
    // moves (60, asserted above) AND still does not touch a used shell.
    const sessions = [dockShell(asSessionId('dock-61'), 61 * 60_000)]
    const { service, shellParked } = harness({
      sessions,
      maxIdleSessions: null,
      backstopMinutes: null,
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(shellParked).toEqual([])
    expect(sessions[0]?.status).toBe('live')
  })
})

/**
 * Family-specific quiet policy selects candidates; readiness authorizes parking
 * (`service-contract-quiet.test.ts` before POD-7681). Synthetic readiness in these policy tests
 * does not imply a contract driver produces it.
 */
describe('contract sessions', () => {
  /** A codex-app-server session: resumed, never on a PTY. */
  const contractSession = (sessionId: SessionId, overrides: Partial<TestSession> = {}) =>
    session(sessionId, {
      agentKind: 'codex',
      resume: { kind: 'codex-thread', value: `thread-${sessionId}` },
      // Never moved: no PTY, so no output / PTY input / resume activity.
      lastResumedAtMs: 0,
      lastInputAtMs: 0,
      lastOutputAtMs: 0,
      ...overrides,
    })

  /** Same session before any state signal: phase unknown, last event hours old. */
  const unobservedContract = (sessionId: SessionId, overrides: Partial<TestSession> = {}) =>
    contractSession(sessionId, {
      agentState: {
        phase: 'unknown',
        since: new Date(NOW - 5 * HOUR).toISOString(),
        nativeSubagentCount: 0,
      },
      lastActiveAt: new Date(NOW - 5 * HOUR).toISOString(),
      ...overrides,
    })

  const contractHarness = (sessions: TestSession[], proven: Set<string>) =>
    harness({
      sessions,
      maxIdleSessions: 0,
      idleShellMinutes: null,
      backstopMinutes: null,
      proven,
    })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe('contract-session parking authorization', () => {
    it('parks an observed contract-shaped session on epoch terminal stamps when ready — the output-quiet overlay is vacuous', async () => {
      // lastOutputAtMs is 0 (1970): `now - 0` dwarfs OUTPUT_QUIET_MS, so the
      // "terminal quiet for a minute" check passes for a terminal that never
      // existed. effectiveIdleSinceMs likewise reads only lastActiveAt.
      const sessions = [contractSession(asSessionId('contract-idle'))]
      const { service, parked } = contractHarness(sessions, new Set(['contract-idle']))

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['contract-idle'])
    })

    it('leaves the same observed shape live when not ready — the production mask for contract sessions', async () => {
      const sessions = [contractSession(asSessionId('contract-idle'))]
      const { service, parked, hibernateRequireProof } = contractHarness(sessions, new Set())

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('keeps a long-quiet resumable contract session live when not ready', async () => {
      const sessions = [unobservedContract(asSessionId('contract-silent'))]
      const { service, parked, hibernateRequireProof } = contractHarness(sessions, new Set())
      await service.onHostMetrics(asMachineId('local'), sample(10))
      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('never parks an unobserved contract-shaped session without a resume ref — the audit caveat holds', async () => {
      const sessions = [unobservedContract(asSessionId('contract-noresume'), { resume: undefined })]
      const { service, parked, hibernateRequireProof } = contractHarness(sessions, new Set())

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })
  })

  describe('contract facts gate (fix)', () => {
    it('ignores a fresh terminal stamp for an observed contract-backed session — the output-quiet overlay is PTY-only', async () => {
      // Phase idle for an hour with a resume ref and readiness: the only thing
      // standing between this session and the park is a 10-second-old output
      // stamp on a session with no terminal.
      const sessions = [
        contractSession(asSessionId('contract-stale-stamp'), {
          driverFamily: 'server',
          lastOutputAtMs: NOW - 10_000,
        }),
      ]
      const { service, parked } = contractHarness(sessions, new Set(['contract-stale-stamp']))

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['contract-stale-stamp'])
    })

    it('reads unobserved contract quiet from event-time recency, not terminal stamps', async () => {
      // Last contract event five hours ago, but a 10-second-old output stamp
      // (stale PTY past from before the contract bind). The 4 h floor is
      // measured against lastActiveAt, so this parks.
      const sessions = [
        unobservedContract(asSessionId('contract-stale-stamp'), {
          driverFamily: 'server',
          lastOutputAtMs: NOW - 10_000,
        }),
      ]
      const { service, parked } = contractHarness(
        sessions,
        new Set(sessions.map((s) => s.sessionId)),
      )

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['contract-stale-stamp'])
    })

    it('pin: a PTY-backed session with a fresh output stamp stays protected', async () => {
      const sessions = [
        unobservedContract(asSessionId('pty-busy'), {
          driverFamily: 'terminal',
          lastOutputAtMs: NOW - 10_000,
        }),
      ]
      const { service, parked } = contractHarness(
        sessions,
        new Set(sessions.map((s) => s.sessionId)),
      )

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual([])
      expect(sessions[0]?.status).toBe('live')
    })

    it('parks a quiet ready contract-backed candidate', async () => {
      const sessions = [unobservedContract(asSessionId('contract-old'), { driverFamily: 'server' })]
      const { service, parked, hibernateRequireProof } = contractHarness(
        sessions,
        new Set(['contract-old']),
      )

      await service.onHostMetrics(asMachineId('local'), sample(10))

      expect(parked).toEqual(['contract-old'])
      expect(hibernateRequireProof).toEqual([{ sessionId: 'contract-old' }])
    })

    it.each([
      'terminal',
      'server',
    ] as const)('keeps the unknown-phase four-hour floor for %s even when ready', async (driverFamily) => {
      const sessions = [
        unobservedContract(asSessionId('recent'), {
          driverFamily,
          lastActiveAt: new Date(NOW - 3 * HOUR).toISOString(),
        }),
      ]
      const { service, parked, hibernateRequireProof } = contractHarness(
        sessions,
        new Set(['recent']),
      )
      await service.onHostMetrics(asMachineId('local'), sample(95))
      expect(parked).toEqual([])
      expect(hibernateRequireProof).toEqual([])
    })
  })
})

describe('children', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('never parks or retires a session whose children run (POD-7681)', async () => {
    const sessions = [
      session(asSessionId('parent'), { childrenRunning: true }),
      shell(asSessionId('parent-shell'), {
        childrenRunning: true,
        lastActiveAt: new Date(NOW - 5 * 24 * HOUR).toISOString(),
        lastInputAtMs: NOW - 5 * 24 * HOUR,
        lastOutputAtMs: NOW - 5 * 24 * HOUR,
      }),
    ]
    const { service, parked, shellParked, shellKilled } = harness({
      sessions,
      maxIdleSessions: 0,
      backstopMinutes: 2 * 24 * 60,
    })

    await service.onHostMetrics(asMachineId('local'), sample(95))

    expect(parked).toEqual([])
    expect(shellParked).toEqual([])
    expect(shellKilled).toEqual([])
  })
})

describe('the parking facts each rule reads (POD-7681)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const ancient = (sessionId: SessionId, overrides: Partial<TestSession> = {}) =>
    session(sessionId, {
      lastActiveAt: new Date(NOW - 5 * 24 * HOUR).toISOString(),
      lastInputAtMs: NOW - 5 * 24 * HOUR,
      lastOutputAtMs: NOW - 5 * 24 * HOUR,
      ...overrides,
    })

  it('a wake-up ahead spares a session from the backstop only: memory, load and count pressure park it', async () => {
    for (const pressure of ['backstop', 'memory', 'load', 'count'] as const) {
      vi.setSystemTime(NOW)
      const sessions = [ancient(asSessionId('woken-later'), { wakeAtMs: NOW + HOUR })]
      const { service, parked } = harness({
        sessions,
        maxIdleSessions: pressure === 'count' ? 0 : null,
        loadPerCore: pressure === 'load' ? 1.5 : null,
        idleShellMinutes: null,
        backstopMinutes: 2 * 24 * 60,
      })
      await service.onHostMetrics(
        asMachineId('local'),
        sample(
          pressure === 'memory' ? 90 : 10,
          pressure === 'load' ? { one: 20, cpuCount: 8 } : undefined,
        ),
      )
      expect({ pressure, parked }).toEqual({
        pressure,
        parked: pressure === 'backstop' ? [] : ['woken-later'],
      })
    }
  })

  it('an agent with a device on it is parked like any other', async () => {
    const sessions = [session(asSessionId('shown'), { heldByTab: true, watched: true })]
    const { service, parked } = harness({ sessions, maxIdleSessions: 0 })

    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(parked).toEqual(['shown'])
  })

  it('an untouched shell with a device on it is not retired, even with its issue closed', async () => {
    const sessions = [
      shell(asSessionId('held-untouched'), {
        lastInputAtMs: 0,
        hasInput: false,
        heldByTab: true,
        issueClosed: true,
        lastHeldAtMs: NOW,
      }),
      shell(asSessionId('unheld-untouched'), {
        lastInputAtMs: 0,
        hasInput: false,
        heldByTab: false,
        issueClosed: true,
        lastHeldAtMs: NOW - 48 * 60_000,
      }),
    ]
    const { service, shellKilled, shellParked } = harness({
      sessions,
      maxIdleSessions: null,
      idleShellMinutes: 24,
      backstopMinutes: null,
    })

    await service.onHostMetrics(asMachineId('local'), sample(10))
    await service.onHostMetrics(asMachineId('local'), sample(10))

    expect(shellKilled).toEqual(['unheld-untouched'])
    expect(shellParked).toEqual([])
  })
})
