/**
 * THE DAEMON'S HIBERNATION, END TO END ON A REAL DAEMON DATABASE (POD-7681; design D1, D5, D7,
 * D9, D11). The settings arrive as the server sends them (`machineSettingSet` frames), with no
 * link: nothing here sends the server anything, and the process end is a stand-in. A "restart"
 * is a second connection to the same database and a new hibernation over it.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import { type AgentState, asSessionId, type SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDaemonDatabase, openHeldSessionStore, openReportStore, SESSION_ENDED } from '../db'
import { HeldSessions } from '../held-sessions'
import type { SpawnControl } from '../session-observers'
import { createDaemonSettings } from '../settings'
import { createHibernation, HIBERNATION_SAMPLE_INTERVAL_MS, RESUMABLE_RECHECK_MS } from '.'

const MACHINE = 'machine-hibernation'
const T0 = new Date('2026-07-17T12:00:00.000Z').getTime()

const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(T0)
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.useRealTimers()
})

let guard: InstanceGuardHandle | undefined
function heldGuard(): InstanceGuardHandle {
  guard ??= acquireStateRootLock({
    stateDir: mkdtempSync(join(tmpdir(), 'daemon-hibernation-state-')),
    instanceUuid: randomUUID(),
  })
  return guard
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-hibernation-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const POLICY = {
  enabled: true,
  memoryPct: 80,
  loadPerCore: null,
  maxIdleSessions: 0,
  idleMinutes: 1,
  idleShellMinutes: 60,
  backstopMinutes: null,
}

const FACTS = { issue: 'none', heldByDevice: false, wakeAt: null, childrenRunning: false } as const

const IDLE: AgentState = {
  state: 'idle',
  since: new Date(T0 - 60 * 60_000).toISOString(),
  outcome: 'done',
}

const OBSERVED_IDLE = {
  phase: 'idle',
  since: IDLE.since,
  nativeSubagentCount: 0,
  idle: { kind: 'done' },
} as const

/** An idle turn behind a terminal fence that is not closing: what readiness asks of a checkpoint. */
function fenced(sessionId: SessionId): SessionObservationCheckpointV1 {
  const cursor = { segmentId: 'segment-1' }
  return {
    schemaVersion: 1,
    podiumSessionId: sessionId,
    provider: 'claude-code',
    providerSessionId: 'provider-1',
    bindingVersion: 1,
    lifecycleObservationGeneration: 1,
    providerCursor: cursor,
    bootstrapCursor: null,
    lastAcceptedLiveCursor: cursor,
    turnEpoch: 1,
    providerTurnId: null,
    providerPromptId: null,
    turnState: OBSERVED_IDLE,
    terminalFence: { turnEpoch: 1, providerCursor: cursor, verdict: 'done', transitionId: 't-1' },
    providerAt: null,
    acceptedAt: new Date(T0).toISOString(),
    lastLiveReceiptAt: null,
    lastTransitionId: 't-1',
  } as SessionObservationCheckpointV1
}

/** One daemon process over `dir`, with no link. */
function daemon(dir: string) {
  const db = openDaemonDatabase({ dir, guard: heldGuard() })
  const reports = openReportStore(db)
  const store = openHeldSessionStore(db, reports)
  const settings = createDaemonSettings({ database: db, send: () => {}, canSend: () => false })
  const ended: string[] = []
  const endConfirms = { value: true }
  let samples = 0
  const sample = { usedPct: 10, reclaimable: 0 }
  const states = new Map<string, AgentState>()
  const readAgent = vi.fn((id: SessionId) => states.get(id))
  let changed: ((id: SessionId) => void) | undefined
  const unsent = new Set<string>()
  const inputHeld = vi.fn(async (id: SessionId) => unsent.has(id))
  const conversations = { gone: new Set<string>(), looks: 0, fail: false }
  let reclaimed = 0
  const held: HeldSessions = new HeldSessions({
    store,
    bindingGeneration: async () => undefined,
    durableLabels: async () => [],
    boundSessionIds: async () => [],
    alive: async () => false,
    labelFor: (id) => `podium-${id}`,
    access: { needsAccess: () => false, beginRecovery: () => {}, endRecovery: () => {} },
    picturesActive: () => false,
    // A recovered session whose process survived binds again.
    recover: async (msg) => {
      held.intercept({
        type: 'bind',
        sessionId: msg.sessionId,
        cmd: 'claude',
        cwd: '/w',
        agentKind: msg.agentKind,
        geometry: { cols: 100, rows: 30 },
      } as DaemonMessage)
    },
    send: () => {},
    finishParked: async (id) => await hibernation.finishParked(id),
  })
  const beyond = new Map<string, boolean>()
  const asked: string[] = []
  const hibernation = createHibernation({
    settings,
    machineId: () => MACHINE,
    held,
    agentState: {
      readAgent,
      onChange(listener) {
        changed = (id) => listener(id, OBSERVED_IDLE, false)
        return () => {
          changed = undefined
        }
      },
    },
    // A protocol-driven session has no observer, so no checkpoint.
    checkpointOf: (id) =>
      states.has(id) && !store.read(id)?.requestedDriverId ? fenced(id) : undefined,
    deliveriesInFlight: () => reports.sessionsWithDeliveriesInFlight(),
    sample: () => {
      samples += 1
      return {
        hostname: 'box',
        memory: { totalBytes: 100, availableBytes: 100 - sample.usedPct },
        reclaimableAttachments: sample.reclaimable,
      }
    },
    endProcess: async (id) => {
      ended.push(id)
      return endConfirms.value
    },
    inputHeld,
    resumable: async ({ sessionId }) => {
      conversations.looks += 1
      if (conversations.fail) throw new Error('EMFILE')
      return !conversations.gone.has(sessionId)
    },
    workBeyondTurn: async (id) => {
      asked.push(id)
      return beyond.get(id)
    },
    clientTerminals: {
      close: async () => {},
      reclaimUnwatched: () => {
        reclaimed += 1
      },
    },
  })
  settings.start()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    hibernation.close()
    settings.close()
    db.close()
  }
  cleanups.push(close)

  let revision = 0
  const d = {
    db,
    store,
    held,
    hibernation,
    settings,
    ended,
    endConfirms,
    sample,
    states,
    readAgent,
    inputHeld,
    changeState(id: SessionId, state: AgentState) {
      states.set(id, state)
      changed?.(id)
    },
    /** Sessions whose input box holds sends never submitted (POD-9033). */
    unsent,
    /** Sessions whose transcript is gone (POD-9290), and how often one was looked for. */
    conversations,
    /** What each protocol driver says of work beyond its turn; missing: it cannot tell. */
    beyond,
    /** Every such question asked. */
    asked,
    close,
    samples: () => samples,
    reclaimed: () => reclaimed,
    /** The server's `hibernation` setting for this machine. */
    async policy(value: Record<string, unknown>) {
      revision += 1
      settings.receive({
        type: 'machineSettingSet',
        scope: 'machine',
        scopeId: MACHINE,
        key: 'hibernation',
        revision,
        value,
      } as never)
      await settings.idle()
    },
    /** The server's `hibernation-session` setting for one session. */
    async facts(sessionId: SessionId, value: Record<string, unknown> = FACTS) {
      revision += 1
      settings.receive({
        type: 'machineSettingSet',
        scope: 'session',
        scopeId: sessionId,
        key: 'hibernation-session',
        revision,
        value,
      } as never)
      await settings.idle()
    },
    /** A session started and bound. An agent gets a resume reference and an idle state. */
    run(sessionId: SessionId, agentKind = 'claude-code', driverId?: string) {
      held.holdSpawn({
        type: 'spawn',
        sessionId,
        durableLabel: `podium-${sessionId}`,
        agentKind,
        cwd: '/w',
        geometry: { cols: 100, rows: 30 },
        ...(driverId ? { requestedDriverId: driverId } : {}),
        ...(agentKind === 'shell' ? {} : { resume: { kind: 'claude-session', value: sessionId } }),
      } as unknown as SpawnControl)
      held.intercept({
        type: 'bind',
        sessionId,
        cmd: agentKind === 'shell' ? 'bash' : 'claude',
        cwd: '/w',
        agentKind,
        geometry: { cols: 100, rows: 30 },
      } as DaemonMessage)
      if (agentKind !== 'shell') states.set(sessionId, IDLE)
    },
    /** The observer looks twice, a second apart, at each of these sessions. */
    async lookTwice(ids: SessionId[]) {
      for (const id of ids) hibernation.look(id, `sig-${id}`)
      await vi.advanceTimersByTimeAsync(1000)
      for (const id of ids) hibernation.look(id, `sig-${id}`)
      await vi.advanceTimersByTimeAsync(1000)
    },
    endReports() {
      return reports
        .listOf([SESSION_ENDED])
        .map((report) => JSON.parse(report.body) as { sessionId: string; end: unknown })
    },
  }
  return d
}

const agents = (n: number) => Array.from({ length: n }, (_, i) => asSessionId(`agent-${i}`))

/** Sessions bound now and quiet two minutes, with their facts, and looked at twice. */
async function readyAgents(d: ReturnType<typeof daemon>, ids: SessionId[]) {
  for (const id of ids) {
    d.run(id)
    await d.facts(id)
  }
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  await d.lookTwice(ids)
}

describe("the daemon's hibernation", () => {
  it('holds no policy: parks and retires nothing, and the timer does not run (acceptance 7)', async () => {
    const d = daemon(tempDir())
    await readyAgents(d, agents(2))
    await vi.advanceTimersByTimeAsync(10 * HIBERNATION_SAMPLE_INTERVAL_MS)
    await d.hibernation.pass()
    expect(d.samples()).toBe(0)
    expect(d.ended).toEqual([])
    expect(d.endReports()).toEqual([])
  })

  it('disabled: does nothing, shells included, and its timer stops (acceptance 11)', async () => {
    const d = daemon(tempDir())
    await d.policy(POLICY)
    await readyAgents(d, agents(1))
    const shell = asSessionId('untouched-shell')
    d.run(shell, 'shell')
    await d.facts(shell, { ...FACTS, issue: 'closed' })
    await d.policy({ ...POLICY, enabled: false })
    const before = d.samples()
    await vi.advanceTimersByTimeAsync(10 * HIBERNATION_SAMPLE_INTERVAL_MS)
    await d.hibernation.pass()
    expect(d.samples()).toBe(before)
    expect(d.ended).toEqual([])
    expect(d.endReports()).toEqual([])
  })

  it('samples and parks on its own timer with the link down, from the settings alone (acceptance 19, 26)', async () => {
    const d = daemon(tempDir())
    const id = asSessionId('agent-0')
    await readyAgents(d, [id])
    await d.policy(POLICY)
    await vi.advanceTimersByTimeAsync(HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.samples()).toBe(1)
    expect(d.ended).toEqual([id])
    expect(d.store.read(id)).toBeUndefined()
    expect(d.endReports()).toEqual([{ sessionId: id, end: { kind: 'parked', because: 'count' } }])
    await vi.advanceTimersByTimeAsync(2 * HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.samples()).toBe(3)
    expect(d.endReports()).toHaveLength(1)
  })

  it.each([
    'commands',
    'agents',
    'timers',
  ] as const)('spares an idle agent waiting on %s under pressure until the quiet backstop', async (kind) => {
    const d = daemon(tempDir())
    const id = asSessionId('waiting')
    await readyAgents(d, [id])
    d.states.set(id, { ...IDLE, waitingOn: { commands: 0, agents: 0, timers: 0, [kind]: 1 } })
    d.sample.usedPct = 90
    await d.policy({ ...POLICY, backstopMinutes: 60 })
    vi.setSystemTime(T0 + 60 * 60_000 - 1)
    await d.hibernation.pass()
    expect(d.ended).toEqual([])
    expect(d.hibernation.idleCapUnmet()).toBeUndefined()
    expect(d.conversations.looks).toBe(0)
    vi.setSystemTime(T0 + 60 * 60_000)
    await d.hibernation.pass()
    expect(d.ended).toEqual([id])
    expect(d.endReports()).toEqual([
      { sessionId: id, end: { kind: 'parked', because: 'backstop' } },
    ])
  })

  it.each([
    'terminal',
    'protocol',
  ])('parks an unknown %s session only after four hours of quiet, even with a shorter backstop', async (driver) => {
    const d = daemon(tempDir())
    const id = asSessionId('gap')
    d.run(id, 'claude-code', driver === 'protocol' ? 'claude-sdk' : undefined)
    d.states.set(id, { state: 'unknown', since: new Date(T0).toISOString() })
    d.beyond.set(id, false)
    await d.facts(id)
    vi.setSystemTime(T0 + 1_000)
    if (driver === 'terminal') await d.lookTwice([id])
    d.sample.usedPct = 90
    await d.policy({ ...POLICY, backstopMinutes: 60 })
    vi.setSystemTime(T0 + 4 * 60 * 60_000 - 1)
    await d.hibernation.pass()
    expect(d.ended).toEqual([])
    vi.setSystemTime(T0 + 4 * 60 * 60_000)
    await d.hibernation.pass()
    expect(d.ended).toEqual([id])
  })

  it('logs the reason and counts once without logging command text, then parks when work clears', async () => {
    const d = daemon(tempDir())
    const id = asSessionId('background')
    await readyAgents(d, [id])
    const waitingOn = { agents: 0, commands: 1, timers: 0, commandText: 'private-command' }
    d.states.set(id, { ...IDLE, waitingOn })
    const records: LogRecord[] = []
    cleanups.push(
      addSink({
        name: 'parking-test',
        minLevel: 'info',
        write(record) {
          if (record.ns === 'daemon:hibernation') records.push(record)
        },
      }),
    )
    await d.policy(POLICY)
    await d.hibernation.pass()
    await d.hibernation.pass()
    expect(d.ended).toEqual([])
    expect(records.filter((r) => r.sessionId === id)).toMatchObject([
      { msg: expect.stringContaining('work remains'), agents: 0, commands: 1, timers: 0 },
    ])
    expect(JSON.stringify(records)).not.toContain(waitingOn.commandText)
    d.changeState(id, IDLE)
    vi.setSystemTime(Date.now() + 60_000)
    await d.lookTwice([id])
    await d.hibernation.pass()
    expect(d.endReports()).toEqual([{ sessionId: id, end: { kind: 'parked', because: 'count' } }])
  })

  it('shares each owner read across the pass and adds no timers for waiting sessions', async () => {
    const d = daemon(tempDir())
    const ids = agents(5)
    await readyAgents(d, ids)
    for (const id of ids.slice(1)) {
      d.states.set(id, { ...IDLE, waitingOn: { agents: 0, commands: 1, timers: 0 } })
    }
    const timers = vi.getTimerCount()
    await d.policy(POLICY)
    await d.hibernation.pass()
    expect(d.ended).toEqual([ids[0]])
    expect(d.readAgent).toHaveBeenCalledTimes(ids.length)
    expect(vi.getTimerCount()).toBe(timers + 1)
  })

  it('cancels a park if a command starts during the final input check', async () => {
    const d = daemon(tempDir())
    const id = asSessionId('late')
    await readyAgents(d, [id])
    d.inputHeld.mockImplementationOnce(async () => {
      d.changeState(id, { ...IDLE, waitingOn: { commands: 1, agents: 0, timers: 0 } })
      return false
    })
    await d.policy(POLICY)
    await d.hibernation.pass()
    expect(d.inputHeld).toHaveBeenCalledWith(id)
    expect(d.ended).toEqual([])
  })

  it('does not park a session whose box holds a send that never submitted (POD-9033)', async () => {
    const d = daemon(tempDir())
    const id = asSessionId('agent-0')
    await readyAgents(d, [id])
    d.unsent.add(id)
    await d.policy(POLICY)
    await vi.advanceTimersByTimeAsync(HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.ended).toEqual([])
    d.unsent.delete(id)
    await vi.advanceTimersByTimeAsync(HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.ended).toEqual([id])
  })

  it('keeps a session running whose conversation is gone, and parks the next one (POD-9290)', async () => {
    const d = daemon(tempDir())
    const [gone, kept] = [asSessionId('agent-0'), asSessionId('agent-1')]
    await readyAgents(d, [gone, kept])
    d.conversations.gone.add(gone)
    await d.policy(POLICY)
    await vi.advanceTimersByTimeAsync(HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.ended).toEqual([kept])
    expect(d.store.read(gone)?.state).toBe('running')
    expect(d.hibernation.idleCapUnmet()).toBe(1)
    // It is not searched for at every pass: once more after the recheck time, not before.
    const looks = d.conversations.looks
    await vi.advanceTimersByTimeAsync(RESUMABLE_RECHECK_MS / 2)
    expect(d.conversations.looks).toBe(looks)
    // The file is back (its next turn wrote one): the session can be parked again.
    d.conversations.gone.delete(gone)
    await vi.advanceTimersByTimeAsync(RESUMABLE_RECHECK_MS)
    expect(d.ended).toEqual([kept, gone])
  })

  it('does not park on a look that failed', async () => {
    const d = daemon(tempDir())
    const id = asSessionId('agent-0')
    await readyAgents(d, [id])
    d.conversations.fail = true
    await d.policy(POLICY)
    await vi.advanceTimersByTimeAsync(2 * HIBERNATION_SAMPLE_INTERVAL_MS)
    expect(d.ended).toEqual([])
  })

  it('one that must keep running does not hold back the backstop (POD-9290)', async () => {
    const d = daemon(tempDir())
    const [gone, kept] = [asSessionId('agent-0'), asSessionId('agent-1')]
    await readyAgents(d, [gone, kept])
    d.conversations.gone.add(gone)
    await d.policy({ ...POLICY, maxIdleSessions: null, idleMinutes: 24 * 60, backstopMinutes: 60 })
    await vi.advanceTimersByTimeAsync(61 * 60_000)
    expect(d.ended).toEqual([kept])
  })

  describe('a session behind a protocol driver (POD-9322)', () => {
    const id = asSessionId('chat')
    /** Idle two minutes, never seen by an observer. */
    const chat = async (driverId = 'claude-sdk') => {
      const d = daemon(tempDir())
      d.run(id, 'claude-code', driverId)
      await d.facts(id)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      return d
    }

    it('is parked once idle, with no checkpoint and no looks', async () => {
      const d = await chat()
      d.beyond.set(id, false)
      await d.policy(POLICY)
      await d.hibernation.pass()
      expect(d.ended).toEqual([id])
      expect(d.endReports()).toMatchObject([
        { sessionId: id, end: { kind: 'parked', because: 'count' } },
      ])
    })

    it('is left alone while it works beyond its turn, and asked again only later', async () => {
      const d = await chat()
      d.beyond.set(id, true)
      await d.policy(POLICY)
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      expect(d.ended).toEqual([])
      expect(d.asked).toEqual([id])
      d.beyond.set(id, false)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(d.ended).toEqual([id])
    })

    it('checks the driver too, but a confirmed background command cannot hold the session forever', async () => {
      const d = await chat()
      d.states.set(id, { ...IDLE, waitingOn: { commands: 1, agents: 0, timers: 0 } })
      d.beyond.set(id, true)
      await d.policy({ ...POLICY, backstopMinutes: 60 })
      await d.hibernation.pass()
      expect(d.ended).toEqual([])
      vi.setSystemTime(T0 + 60 * 60_000)
      await d.hibernation.pass()
      expect(d.asked).toEqual([id])
      expect(d.endReports()).toEqual([
        { sessionId: id, end: { kind: 'parked', because: 'backstop' } },
      ])
    })

    it('is parked only after four quiet hours when its driver cannot tell', async () => {
      const d = await chat('codex-app-server')
      await d.policy(POLICY)
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
      expect(d.ended).toEqual([])
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(d.ended).toEqual([id])
    })

    it('that keeps no process between turns is not parked', async () => {
      const d = await chat('headless')
      d.beyond.set(id, false)
      await d.policy(POLICY)
      await d.hibernation.pass()
      expect(d.ended).toEqual([])
    })
  })

  it('protects a session whose parking facts have not arrived', async () => {
    const d = daemon(tempDir())
    await d.policy(POLICY)
    const id = asSessionId('no-facts')
    d.run(id)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await d.lookTwice([id])
    await d.hibernation.pass()
    expect(d.ended).toEqual([])
    expect(d.store.read(id)?.state).toBe('running')
  })

  it('reclaims client terminals under memory pressure, parks nothing, and spends the cooldown (acceptance 12)', async () => {
    const d = daemon(tempDir())
    await readyAgents(d, agents(2))
    await d.policy({ ...POLICY, maxIdleSessions: null })
    d.sample.usedPct = 90
    d.sample.reclaimable = 2
    await d.hibernation.pass()
    expect(d.reclaimed()).toBe(1)
    expect(d.ended).toEqual([])
    // Nothing left to give back, but the cooldown the reclaim spent still holds.
    d.sample.reclaimable = 0
    await d.hibernation.pass()
    expect(d.ended).toEqual([])
    // The timer's own passes go on; the one a minute after the reclaim parks one agent.
    await vi.advanceTimersByTimeAsync(60_000)
    await d.hibernation.pass()
    expect(d.ended).toHaveLength(1)
  })

  it('a process that did not confirm its end stays parking, and a restart ends it and reports once (acceptance 20)', async () => {
    const dir = tempDir()
    const d = daemon(dir)
    const id = asSessionId('agent-0')
    await readyAgents(d, [id])
    await d.policy(POLICY)
    d.endConfirms.value = false
    await d.hibernation.pass()
    expect(d.ended).toEqual([id])
    expect(d.store.read(id)?.state).toBe('parking')
    expect(d.endReports()).toEqual([])
    d.close()

    const after = daemon(dir)
    await after.held.recoverAll()
    expect(after.ended).toEqual([id])
    expect(after.store.read(id)).toBeUndefined()
    expect(after.endReports()).toEqual([
      { sessionId: id, end: { kind: 'parked', because: 'count' } },
    ])
    await after.held.recoverAll()
    expect(after.endReports()).toHaveLength(1)
  })

  it('a shell typed into before a restart is parked, not retired, when its owner is gone (acceptance 18)', async () => {
    const dir = tempDir()
    const d = daemon(dir)
    const typed = asSessionId('typed-shell')
    const untouched = asSessionId('untouched-shell')
    d.run(typed, 'shell')
    d.run(untouched, 'shell')
    d.hibernation.input(typed)
    d.close()

    const after = daemon(dir)
    await after.policy({ ...POLICY, maxIdleSessions: null })
    await after.facts(typed, { ...FACTS, issue: 'closed' })
    await after.facts(untouched, { ...FACTS, issue: 'closed' })
    // One shell action per pass. The typed one was just used: it waits out the grace (POD-9355).
    await after.hibernation.pass()
    await after.hibernation.pass()
    expect(after.endReports().map((report) => report.sessionId)).toEqual([untouched])
    await vi.advanceTimersByTimeAsync(POLICY.idleShellMinutes * 60_000)
    await after.hibernation.pass()
    expect(
      Object.fromEntries(
        after
          .endReports()
          .map((report) => [report.sessionId, (report.end as { kind: string }).kind]),
      ),
    ).toEqual({ [typed]: 'parked', [untouched]: 'retired' })
  })

  it('after a restart the count bucket starts fresh and the first pass obeys it (acceptance 24)', async () => {
    const dir = tempDir()
    const ids = agents(10)
    const d = daemon(dir)
    await d.policy(POLICY)
    await readyAgents(d, ids)
    await d.hibernation.pass()
    expect(d.ended).toHaveLength(4)
    await d.hibernation.pass()
    expect(d.ended).toHaveLength(4)
    d.close()

    const after = daemon(dir)
    const remaining = ids.filter((id) => !d.ended.includes(id))
    // The agents report their (idle) state again after the restart.
    for (const id of remaining) after.states.set(id, IDLE)
    await after.held.recoverAll()
    // A restart forgets the looks and starts the clocks at the bind: quiet again, looked at twice.
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await after.lookTwice(remaining)
    await after.hibernation.pass()
    expect(after.ended).toHaveLength(4)
  })
})
