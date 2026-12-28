/**
 * THE SESSIONS THIS DAEMON HOLDS (POD-7684; ADR 15 D2, D4, D5), on a real daemon database.
 *
 * A "restart" here is a second connection to the same database directory and a new
 * `HeldSessions` over it, as a daemon process that started again would build. The recovery
 * itself (`recoverHeldSession`: the binding transition, the durable host, the engine adopt) is
 * stood in for by a function that records what it was asked and answers as the session would.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { type DaemonMessage, MACHINE_REPORT_KINDS } from '@podium/protocol/daemon'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AccessMarker, SessionAccessStore } from '../control/access'
import {
  type DaemonDatabase,
  type HeldSessionStore,
  machineReportsOf,
  openDaemonDatabase,
  openHeldSessionStore,
  openObservationCheckpointStore,
  openReportStore,
  type ReportStore,
  SESSION_ENDED,
} from '../db'
import { MachineReportSender } from '../machine-reports'
import type { ReattachControl, SpawnControl } from '../session-observers'
import { HeldSessions, RECOVERING_AFTER_RESTART, WAITING_FOR_ACCESS } from '.'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

let guard: InstanceGuardHandle | undefined
function heldGuard(): InstanceGuardHandle {
  guard ??= acquireStateRootLock({
    stateDir: mkdtempSync(join(tmpdir(), 'daemon-held-state-')),
    instanceUuid: randomUUID(),
  })
  return guard
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-held-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const AGENT = asSessionId('held-agent')
const SHELL = asSessionId('held-shell')
const ENGINE = asSessionId('held-engine')
const label = (id: string) => `podium-${id}`

interface Daemon {
  db: DaemonDatabase
  reports: ReportStore
  store: HeldSessionStore
  checkpoints: ReturnType<typeof openObservationCheckpointStore>
  access: SessionAccessStore
  markers: Map<string, AccessMarker>
  held: HeldSessions
  /** The daemon's one report sender (POD-7725). */
  reportSender: MachineReportSender
  sent: DaemonMessage[]
  recovered: ReattachControl[]
  linked: { up: boolean }
  /** The sessions whose terminal host keeps its screen. */
  screens: Set<SessionId>
}

/**
 * One daemon process over `dir`. `recover` answers each recovery; by default it binds, as a
 * session whose process survived does.
 */
function daemon(
  dir: string,
  opts: {
    linked?: boolean
    markers?: Map<string, AccessMarker>
    labels?: string[]
    bindings?: string[]
    alive?: (id: SessionId) => boolean
    now?: () => number
    recover?: (d: Daemon, msg: ReattachControl) => Promise<void>
    reports?: (reports: ReportStore) => ReportStore
    /** A park the previous daemon began, finished at start (POD-7681). */
    finishParked?: (d: Daemon, sessionId: SessionId) => Promise<void>
  } = {},
): Daemon {
  const db = openDaemonDatabase({ dir, guard: heldGuard() })
  cleanups.push(() => db.close())
  const raw = openReportStore(db)
  const reports = opts.reports ? opts.reports(raw) : raw
  const store = openHeldSessionStore(db, reports)
  const checkpoints = openObservationCheckpointStore(db, raw)
  const markers = opts.markers ?? new Map<string, AccessMarker>()
  const sent: DaemonMessage[] = []
  const linked = { up: opts.linked ?? false }
  const d = {
    db,
    reports: raw,
    store,
    checkpoints,
    markers,
    sent,
    recovered: [] as ReattachControl[],
    linked,
    screens: new Set<SessionId>(),
  } as unknown as Daemon
  d.access = new SessionAccessStore({
    markers: {
      read: (id) => markers.get(id),
      write: (entry) => markers.set(entry.sessionId, entry),
      clear: (id) => markers.delete(id),
    },
    onAwaiting: (id) => d.held.awaitingAccess(id),
  })
  const send = (message: DaemonMessage) => {
    if (linked.up) sent.push(message)
  }
  d.reportSender = new MachineReportSender({
    store: machineReportsOf(raw).store,
    databaseId: 'held-sessions-test',
    send,
    linked: () => linked.up,
  })
  cleanups.push(() => d.reportSender.close())
  const recover = opts.recover ?? bindOnRecover
  d.held = new HeldSessions({
    store,
    checkpoints,
    bindingGeneration: async () => undefined,
    durableLabels: async () => opts.labels ?? [],
    boundSessionIds: async () => opts.bindings ?? [],
    alive: async (id) => opts.alive?.(id) ?? false,
    labelFor: (id) => label(id),
    access: d.access,
    recover: async (msg) => {
      d.recovered.push(msg)
      await recover(d, msg)
    },
    send,
    ...(opts.now ? { now: opts.now } : {}),
    // As `picturesActive`: only a connected server can have accepted pictures.
    picturesActive: (id) => linked.up && d.screens.has(id),
    ...(opts.finishParked
      ? { finishParked: (id: SessionId) => opts.finishParked?.(d, id) ?? Promise.resolve() }
      : {}),
  })
  return d
}

/** The frame sink's last step: what the held sessions make of an outbound frame. */
function emit(d: Daemon, message: DaemonMessage): void {
  const out = d.held.intercept(message)
  if (out && d.linked.up) d.sent.push(out)
}

function bindFrame(sessionId: SessionId, extra: Record<string, unknown> = {}): DaemonMessage {
  return {
    type: 'bind',
    sessionId,
    cmd: 'podium-host attach',
    cwd: '/w',
    agentKind: 'claude-code',
    geometry: { cols: 100, rows: 30 },
    ...extra,
  } as DaemonMessage
}

/** A recovered session whose process survived: it binds under the recovery's generation. */
async function bindOnRecover(d: Daemon, msg: ReattachControl): Promise<void> {
  emit(d, bindFrame(msg.sessionId, { observerGeneration: msg.observationGeneration }))
}

/** A recovery whose durable host is gone. */
async function goneOnRecover(d: Daemon, msg: ReattachControl): Promise<void> {
  emit(d, { type: 'reattachFailed', sessionId: msg.sessionId, reason: 'the durable host is gone' })
}

function spawn(sessionId: SessionId, extra: Record<string, unknown> = {}): SpawnControl {
  return {
    type: 'spawn',
    sessionId,
    durableLabel: label(sessionId),
    agentKind: 'claude-code',
    cwd: '/w',
    geometry: { cols: 100, rows: 30 },
    ...extra,
  } as unknown as SpawnControl
}

const endReports = (d: Daemon) =>
  d.reports
    .listOf([SESSION_ENDED])
    .map((report) => ({ type: report.type, ...JSON.parse(report.body) }))

/** Three sessions held and running: a terminal agent, a shell and a journalled engine. */
function threeRunning(dir: string): void {
  const d = daemon(dir, { linked: true })
  d.held.holdSpawn(spawn(AGENT, { observationGeneration: 3 }))
  emit(d, bindFrame(AGENT, { observerGeneration: 3 }))
  d.checkpoints.fence({
    sessionId: AGENT,
    provider: 'claude-code',
    providerSessionId: 'provider-agent',
    bindingVersion: 2,
    observerGeneration: 3,
    checkpoint: null,
  })
  d.held.holdSpawn(spawn(SHELL, { agentKind: 'shell' }))
  emit(d, bindFrame(SHELL, { agentKind: 'shell', cmd: 'bash' }))
  d.held.holdSpawn(
    spawn(ENGINE, {
      agentKind: 'codex',
      requestedDriverId: 'codex-app-server',
      resume: { kind: 'codex-thread', value: 'thread-1' },
      observationGeneration: 7,
    }),
  )
  emit(
    d,
    bindFrame(ENGINE, { agentKind: 'codex', driverId: 'codex-app-server', observerGeneration: 7 }),
  )
}

describe('a daemon restart with no link', () => {
  it('recovers a terminal agent, a shell and a journalled engine under higher generations, and sends nothing', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: false })
    await d.held.recoverAll()

    expect(d.recovered.map((msg) => msg.sessionId).sort()).toEqual([AGENT, ENGINE, SHELL].sort())
    const by = new Map(d.recovered.map((msg) => [msg.sessionId, msg]))
    // The observer continues from its stored lease, one generation on.
    expect(by.get(AGENT)).toMatchObject({
      type: 'reattach',
      durableLabel: label(AGENT),
      cwd: '/w',
      observationGeneration: 4,
      observationBindingVersion: 2,
      observationProviderSessionId: 'provider-agent',
    })
    expect(by.get(SHELL)?.observationGeneration).toBe(1)
    // The engine is adopted under the driver it bound, from its own resume reference.
    expect(by.get(ENGINE)).toMatchObject({
      agentKind: 'codex',
      requestedDriverId: 'codex-app-server',
      resume: { kind: 'codex-thread', value: 'thread-1' },
      observationGeneration: 8,
    })
    expect(d.sent).toEqual([])
    expect(d.store.list().map((row) => [row.sessionId, row.state, row.observerGeneration])).toEqual(
      expect.arrayContaining([
        [AGENT, 'running', 4],
        [SHELL, 'running', 1],
        [ENGINE, 'running', 8],
      ]),
    )
  })

  it('takes the most recently active first', async () => {
    const dir = tempDir()
    const first = daemon(dir)
    let now = 0
    const store = openHeldSessionStore(first.db, first.reports, { now: () => now })
    for (const id of [SHELL, AGENT, ENGINE]) {
      now += 10
      store.hold({
        sessionId: id,
        durableLabel: label(id),
        agentKind: 'shell',
        cwd: '/w',
        state: 'starting',
      })
    }
    const d = daemon(dir)
    await d.held.recoverAll()
    expect(d.recovered.map((msg) => msg.sessionId)).toEqual([ENGINE, AGENT, SHELL])
  })
})

describe('a link that drops and returns while the daemon runs', () => {
  it('recovers nothing again, and the list names the same sessions as running', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: true })
    // No recoverAll: only a daemon start runs it.
    d.linked.up = false
    d.linked.up = true
    const list = await d.held.list('request-1')
    expect(d.recovered).toEqual([])
    expect(list.requestId).toBe('request-1')
    expect(list.sessions.map((entry) => [entry.sessionId, entry.state]).sort()).toEqual(
      [
        [AGENT, 'running'],
        [ENGINE, 'running'],
        [SHELL, 'running'],
      ].sort(),
    )
    const agent = list.sessions.find((entry) => entry.sessionId === AGENT)
    expect(agent).toMatchObject({
      observerGeneration: 3,
      bind: { cmd: 'podium-host attach', cwd: '/w', agentKind: 'claude-code' },
    })
    // The answer goes out off the connect path, once.
    d.held.answer('request-2')
    await vi.waitFor(() => expect(d.sent.map((m) => m.type)).toEqual(['machineSessionsHeld']))
  })
})

describe('whether a session’s output carries pictures (POD-9264)', () => {
  /** A bind as `sendBind` states it: pictures only while the server is known to take them. */
  const bindNow = async (d: Daemon, msg: ReattachControl) =>
    emit(
      d,
      bindFrame(msg.sessionId, {
        ...(d.linked.up && d.screens.has(msg.sessionId) ? { pictures: true } : {}),
      }),
    )
  const picturesIn = async (d: Daemon) =>
    Object.fromEntries(
      (await d.held.list('request-1')).sessions.map((entry) => [
        entry.sessionId,
        entry.bind?.pictures,
      ]),
    )

  it('a session picked up before the link is back is listed with pictures once it is', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: false, recover: bindNow })
    d.screens.add(SHELL).add(AGENT)
    await d.held.recoverAll()
    d.linked.up = true
    // Without it the server serves a device that attaches no screen, only later output.
    expect(await picturesIn(d)).toEqual({ [SHELL]: true, [AGENT]: true, [ENGINE]: undefined })
  })

  it('a terminal that no longer has a screen host is not listed with the pictures it had', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: true, recover: bindNow })
    d.screens.add(SHELL)
    emit(d, bindFrame(SHELL, { agentKind: 'shell', cmd: 'bash', pictures: true }))
    d.screens.delete(SHELL)
    expect((await picturesIn(d))[SHELL]).toBeUndefined()
  })
})

describe('a kill of the daemon around a start and around an exit', () => {
  it('a start held before its launch is judged again after the restart, and its end reported once', async () => {
    const dir = tempDir()
    daemon(dir).held.holdSpawn(spawn(AGENT))
    // The daemon died before anything was launched; the durable host has nothing.
    const d = daemon(dir, { recover: goneOnRecover })
    await d.held.recoverAll()
    expect(d.store.list()).toEqual([])
    expect(endReports(d)).toEqual([
      expect.objectContaining({
        type: 'sessionEnded',
        sessionId: AGENT,
        end: { kind: 'recovery-failed', reason: 'the durable host is gone' },
      }),
    ])
    // Another restart: nothing is held, nothing is reported again.
    const again = daemon(dir, { recover: goneOnRecover })
    await again.held.recoverAll()
    expect(again.recovered).toEqual([])
    expect(endReports(again)).toHaveLength(1)
  })

  it('an exit whose report did not commit leaves the row, and the restart ends it once', async () => {
    const dir = tempDir()
    threeRunning(dir)
    // The daemon dies inside the exit's transaction, between the row's removal and its report:
    // the end report is a numbered machine report (POD-7725), written by `insertNumbered`.
    const killed = () => {
      throw new Error('killed')
    }
    const dying = daemon(dir, {
      linked: true,
      reports: (reports) =>
        ({
          ...reports,
          transaction: reports.transaction.bind(reports),
          enqueueDurable: killed,
          insertNumbered: killed,
        }) as ReportStore,
    })
    emit(dying, { type: 'agentExit', sessionId: SHELL, code: 0 })
    expect(dying.store.read(SHELL)?.state).toBe('running')
    expect(endReports(dying)).toEqual([])

    // After the restart the durable host has no shell any more.
    const d = daemon(dir, {
      recover: (daemon, msg) =>
        msg.sessionId === SHELL ? goneOnRecover(daemon, msg) : bindOnRecover(daemon, msg),
    })
    await d.held.recoverAll()
    expect(d.store.read(SHELL)).toBeUndefined()
    expect(endReports(d).map((report) => report.sessionId)).toEqual([SHELL])
  })

  it('an agent’s own error within seconds of its start is a failed start with its words', () => {
    let now = 1_000_000
    const d = daemon(tempDir(), { now: () => now })
    const start = (id: SessionId, extra = {}) => {
      d.held.holdSpawn(spawn(id, extra))
      emit(d, bindFrame(id))
    }
    start(AGENT)
    start(SHELL, { agentKind: 'shell' })
    start(ENGINE, { agentKind: 'codex' })
    now += 6_000
    expect(d.held.failsItsStart(AGENT, 1, 1_000_100)).toBe(true)
    // A clean end, a signal, and a shell the person looks at are ends like any other.
    expect(d.held.failsItsStart(AGENT, 0, 1_000_100)).toBe(false)
    expect(d.held.failsItsStart(AGENT, 143, 1_000_100)).toBe(false)
    expect(d.held.failsItsStart(SHELL, 1, 1_000_100)).toBe(false)
    // The process a restart replaced, whose exit comes after the new start was held.
    expect(d.held.failsItsStart(AGENT, 1, 999_000)).toBe(false)
    d.held.startFailed(AGENT, 1, 'Error: 401')
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 1 })
    d.held.startFailed(ENGINE, 2, undefined)
    emit(d, { type: 'agentExit', sessionId: ENGINE, code: 2 })
    now += 60_000
    d.held.holdReattach({ ...spawn(AGENT), type: 'reattach', createdAtMs: 1_000_000 } as never)
    expect(d.held.failsItsStart(AGENT, 1, 1_000_100)).toBe(false)
    expect(endReports(d).map((report) => report.end)).toEqual([
      { kind: 'start-failed', message: 'Error: 401' },
      {
        kind: 'start-failed',
        message: 'it ended with code 2 right after its start and said nothing',
      },
    ])
  })

  it('an exit that committed is reported exactly once, however often its frame comes', () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: false })
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 3 })
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 3 })
    expect(d.store.read(SHELL)).toBeUndefined()
    const after = daemon(dir)
    expect(endReports(after)).toEqual([
      expect.objectContaining({ sessionId: SHELL, end: { kind: 'exited', code: 3 } }),
    ])
  })

  it('sends the waiting end reports once the server answered the handshake, and drops each once saved', () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: false })
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 0 })
    expect(d.sent).toEqual([])
    d.linked.up = true
    d.reportSender.linkUp()
    // The handshake goes first, and no report before the server answers it (POD-7725).
    expect(d.sent.map((m) => m.type)).toEqual(['machineReportsState'])
    d.reportSender.onResume({
      type: 'machineReportsResume',
      epoch: 1,
      through: 0,
      kinds: Object.keys(MACHINE_REPORT_KINDS),
    })
    const batch = d.sent.find(
      (m): m is Extract<DaemonMessage, { type: 'machineReports' }> => m.type === 'machineReports',
    )
    const ends = batch?.items.filter((item) => item.kind === SESSION_ENDED) ?? []
    expect(ends).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ sessionId: SHELL }) }),
    ])
    d.reportSender.onSaved({
      type: 'machineReportsSaved',
      epoch: 1,
      through: batch!.items.at(-1)!.seq,
      refused: [],
    })
    expect(endReports(d)).toEqual([])
  })
})

describe('the ends the server has not saved yet (POD-9264)', () => {
  it('are named in the list until the server saved them', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: false })
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 7 })
    const list = async () => await d.held.list('request-1')
    expect((await list()).sessions.map((entry) => entry.sessionId).sort()).toEqual(
      [AGENT, ENGINE].sort(),
    )
    expect((await list()).endsWaiting).toEqual([SHELL])
    // Sent but not confirmed: still on its way.
    d.linked.up = true
    d.reportSender.linkUp()
    d.reportSender.onResume({
      type: 'machineReportsResume',
      epoch: 1,
      through: 0,
      kinds: Object.keys(MACHINE_REPORT_KINDS),
    })
    expect((await list()).endsWaiting).toEqual([SHELL])
    const batch = d.sent.findLast((message) => message.type === 'machineReports')
    if (batch?.type !== 'machineReports') throw new Error('no batch went out')
    d.reportSender.onSaved({
      type: 'machineReportsSaved',
      epoch: batch.epoch,
      through: batch.items.at(-1)!.seq,
      refused: [],
    })
    expect(await list()).not.toHaveProperty('endsWaiting')
  })
})

describe('a recovery that must start a process without its credential', () => {
  it('waits in recovering, starts nothing, and continues when the credential arrives', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const markers = new Map<string, AccessMarker>([
      [ENGINE, { sessionId: ENGINE, credentialId: 'cred-1', delivery: 'env', agentKind: 'codex' }],
    ])
    const started: string[] = []
    const d = daemon(dir, {
      markers,
      recover: async (daemon, msg) => {
        if (msg.sessionId === ENGINE) {
          // The engine's adopt starts a fresh app server: it needs the credential first.
          await daemon.access.awaitAccess(msg.sessionId)
          started.push(msg.sessionId)
        }
        await bindOnRecover(daemon, msg)
      },
    })
    const recovering = d.held.recoverAll()
    await vi.waitFor(() => expect(d.access.awaitingAccess(ENGINE)).toBe(true))
    expect(started).toEqual([])
    expect(d.store.read(ENGINE)).toMatchObject({ state: 'recovering', reason: WAITING_FOR_ACCESS })
    const list = await d.held.list('request-1')
    expect(list.sessions.find((entry) => entry.sessionId === ENGINE)).toMatchObject({
      state: 'recovering',
      needsAccess: true,
    })
    // No time limit: still waiting well past the bounded wait of a normal start.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toEqual([])

    d.access.remember(ENGINE, {
      credentialId: 'cred-1',
      delivery: { kind: 'env', variable: 'OPENAI_API_KEY', secret: 'secret' },
    })
    await recovering
    expect(started).toEqual([ENGINE])
    expect(d.store.read(ENGINE)?.state).toBe('running')
    expect((await d.held.list('request-2')).sessions.some((entry) => entry.needsAccess)).toBe(false)
  })

  it('marks every held session recovering before any recovery runs', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const states: string[] = []
    const d = daemon(dir, {
      recover: async (daemon, msg) => {
        states.push(
          `${daemon.store.read(msg.sessionId)?.state}:${daemon.store.read(msg.sessionId)?.reason}`,
        )
      },
    })
    await d.held.recoverAll()
    expect(new Set(states)).toEqual(new Set([`recovering:${RECOVERING_AFTER_RESTART}`]))
  })
})

describe('the labels alive here that belong to no held session', () => {
  it('lists a durable label and a live binding the daemon does not hold', async () => {
    const dir = tempDir()
    threeRunning(dir)
    const stray = asSessionId('held-stray')
    const dead = asSessionId('held-dead')
    const d = daemon(dir, {
      labels: [label(AGENT), 'podium-nobody'],
      bindings: [AGENT, stray, dead],
      alive: (id) => id === stray,
    })
    const list = await d.held.list('request-1')
    expect(list.otherDurableLabels.sort()).toEqual(['podium-nobody', label(stray)].sort())
  })

  // The upgrade across POD-7684 (and any lost record): the daemon's held record is empty while a
  // terminal agent lives in the durable host and a journalled engine's binding is alive. Both
  // are named, the server orders each picked up again, the reattach is held, and the next list
  // holds them. A binding whose process probe says dead is not named, so the server ends it.
  it('after an upgrade with no record, names the survivors and holds them once reattached', async () => {
    const term = asSessionId('upgrade-term')
    const engine = asSessionId('upgrade-engine')
    const gone = asSessionId('upgrade-gone')
    const d = daemon(tempDir(), {
      linked: true,
      labels: [label(term)],
      bindings: [term, engine, gone],
      alive: (id) => id === term || id === engine,
    })
    const first = await d.held.list('request-1')
    expect(first.sessions).toEqual([])
    expect(first.otherDurableLabels.sort()).toEqual([label(term), label(engine)].sort())

    // The server's reattach for each: held at once, and bound to the living process.
    const reattach = (sessionId: SessionId, agentKind: string, extra = {}) =>
      ({
        type: 'reattach',
        sessionId,
        durableLabel: label(sessionId),
        agentKind,
        cwd: '/w',
        lastKnownGeometry: { cols: 100, rows: 30 },
        observationGeneration: 5,
        ...extra,
      }) as unknown as ReattachControl
    d.held.holdReattach(reattach(term, 'claude-code'))
    d.held.holdReattach(reattach(engine, 'codex', { requestedDriverId: 'codex-app-server' }))
    emit(d, bindFrame(term, { observerGeneration: 5 }))
    emit(
      d,
      bindFrame(engine, {
        agentKind: 'codex',
        driverId: 'codex-app-server',
        observerGeneration: 5,
      }),
    )
    // Holding a reattach starts no recovery of its own: the one the server ordered is the only one.
    expect(d.recovered).toEqual([])

    const next = await d.held.list('request-2')
    expect(next.sessions.map((entry) => [entry.sessionId, entry.state]).sort()).toEqual([
      [engine, 'running'],
      [term, 'running'],
    ])
    expect(next.otherDurableLabels).toEqual([])
    expect(next.otherDurableLabels).not.toContain(label(gone))
  })
})

/**
 * A PARK THE DAEMON DECIDED (POD-7681; design D9). The row is marked `parking` with its end, the
 * process is ended, and the row's removal and the `parked` or `retired` report land in one
 * transaction. The exit frame of a process the daemon ended itself is not an `exited` end.
 */
describe('a park the daemon decided', () => {
  it('marks the row parking, swallows the exit, and stores one parked report', () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: true })
    expect(d.held.beginParking(AGENT, { kind: 'parked', because: 'count' })).toBe(true)
    expect(d.store.read(AGENT)).toMatchObject({
      state: 'parking',
      reason: 'parking: count',
      parking: { kind: 'parked', because: 'count' },
    })
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 0 })
    expect(d.sent.filter((m) => m.type === 'agentExit')).toEqual([])
    expect(d.store.read(AGENT)).toBeUndefined()
    expect(endReports(d)).toEqual([
      expect.objectContaining({ sessionId: AGENT, end: { kind: 'parked', because: 'count' } }),
    ])
  })

  it('a park finished before the exit frame came does not report the exit as exited', () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: true })
    d.held.beginParking(SHELL, { kind: 'retired', because: 'shell-owner-gone' })
    expect(d.held.finishParking(SHELL)).toBe(true)
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 143 })
    expect(d.sent.filter((m) => m.type === 'agentExit')).toEqual([])
    expect(endReports(d)).toEqual([
      expect.objectContaining({
        sessionId: SHELL,
        end: { kind: 'retired', because: 'shell-owner-gone' },
      }),
    ])
  })

  it('a daemon killed between the mark and the end finishes the park at start, never recovers it', async () => {
    const dir = tempDir()
    threeRunning(dir)
    daemon(dir).held.beginParking(AGENT, { kind: 'parked', because: 'memory' })
    const finished: string[] = []
    const d = daemon(dir, {
      finishParked: async (daemon, sessionId) => {
        finished.push(sessionId)
        daemon.held.finishParking(sessionId)
      },
    })
    await d.held.recoverAll()
    expect(finished).toEqual([AGENT])
    expect(d.recovered.map((msg) => msg.sessionId).sort()).toEqual([ENGINE, SHELL].sort())
    expect(d.store.read(AGENT)).toBeUndefined()
    expect(endReports(d)).toEqual([
      expect.objectContaining({ sessionId: AGENT, end: { kind: 'parked', because: 'memory' } }),
    ])
  })

  it('marks only a running row parking', () => {
    const dir = tempDir()
    const d = daemon(dir)
    d.held.holdSpawn(spawn(AGENT))
    expect(d.held.beginParking(AGENT, { kind: 'parked', because: 'count' })).toBe(false)
    expect(d.store.read(AGENT)?.state).toBe('starting')
    expect(d.held.finishParking(AGENT)).toBe(false)
    expect(endReports(d)).toEqual([])
  })

  it('a new start of a session clears what a park left in memory', () => {
    const dir = tempDir()
    threeRunning(dir)
    const d = daemon(dir, { linked: true })
    d.held.beginParking(AGENT, { kind: 'parked', because: 'count' })
    d.held.finishParking(AGENT)
    // Woken again: the next exit is a real one.
    d.held.holdSpawn(spawn(AGENT))
    emit(d, bindFrame(AGENT))
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 1 })
    expect(endReports(d).map((report) => report.end)).toEqual([
      { kind: 'parked', because: 'count' },
      { kind: 'exited', code: 1 },
    ])
  })
})

describe('what the hibernation keeps with a held row (POD-7681)', () => {
  it('stores the login purpose at start and whether a person typed, across a restart', () => {
    const dir = tempDir()
    const d = daemon(dir)
    d.held.holdSpawn(spawn(SHELL, { agentKind: 'shell', loginHarness: 'claude-code' }))
    expect(d.store.read(SHELL)).toMatchObject({ purpose: 'login', everTyped: false })
    d.held.markTyped(SHELL)
    const after = daemon(dir)
    expect(after.store.read(SHELL)).toMatchObject({ purpose: 'login', everTyped: true })
  })
})

describe('whether a turn had ended when its process exited (POD-7757)', () => {
  /** The daemon's checkpoint of AGENT: its turn ended at `since`, or is still working. */
  function checkpoint(phase: 'idle' | 'working', since: string): SessionObservationCheckpointV1 {
    const cursor = { segmentId: 'segment-1', components: { file: 1 } }
    return {
      schemaVersion: 1,
      podiumSessionId: AGENT,
      provider: 'claude-code',
      providerSessionId: 'provider-agent',
      bindingVersion: 2,
      lifecycleObservationGeneration: 3,
      providerCursor: cursor,
      bootstrapCursor: null,
      lastAcceptedLiveCursor: cursor,
      turnEpoch: 1,
      providerTurnId: null,
      providerPromptId: null,
      turnState:
        phase === 'idle'
          ? { phase, since, nativeSubagentCount: 0, idle: { kind: 'done' } }
          : { phase, since, nativeSubagentCount: 0, workingMsTotal: 0 },
      terminalFence:
        phase === 'idle'
          ? { turnEpoch: 1, providerCursor: cursor, verdict: 'done', transitionId: 't-1' }
          : null,
      providerAt: null,
      acceptedAt: since,
      lastLiveReceiptAt: null,
      lastTransitionId: 't-1',
    } as SessionObservationCheckpointV1
  }

  /** AGENT held and running, its daemon checkpoint `held`. */
  function running(dir: string, held: SessionObservationCheckpointV1, linked = true): Daemon {
    const d = daemon(dir, { linked })
    d.held.holdSpawn(spawn(AGENT, { observationGeneration: 3 }))
    emit(d, bindFrame(AGENT, { observerGeneration: 3 }))
    d.checkpoints.fence({
      sessionId: AGENT,
      provider: 'claude-code',
      providerSessionId: 'provider-agent',
      bindingVersion: 2,
      observerGeneration: 3,
      checkpoint: held,
    })
    return d
  }

  const PAST = '2026-12-01T10:00:00.000Z'
  const exitOf = (d: Daemon) => endReports(d).find((report) => report.sessionId === AGENT)?.end

  it('flags an exit after the turn ended', () => {
    const d = running(tempDir(), checkpoint('idle', PAST))
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 0 })
    expect(exitOf(d)).toEqual({ kind: 'exited', code: 0, turnHadEnded: true })
  })

  it('flags no exit when a person typed after the turn ended', () => {
    const d = running(tempDir(), checkpoint('idle', PAST))
    d.held.typed(AGENT)
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 0 })
    expect(exitOf(d)).toEqual({ kind: 'exited', code: 0 })
  })

  it('still flags an exit when the typing came before the turn ended', () => {
    const future = new Date(Date.now() + 60_000).toISOString()
    const d = running(tempDir(), checkpoint('idle', future))
    d.held.typed(AGENT)
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 0 })
    expect(exitOf(d)).toEqual({ kind: 'exited', code: 0, turnHadEnded: true })
  })

  it('flags no exit in the middle of a turn', () => {
    const d = running(tempDir(), checkpoint('working', PAST))
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 1 })
    expect(exitOf(d)).toEqual({ kind: 'exited', code: 1 })
  })

  it('flags no exit of a session it observes no turns for', () => {
    const d = daemon(tempDir(), { linked: true })
    d.held.holdSpawn(spawn(SHELL, { agentKind: 'shell' }))
    emit(d, bindFrame(SHELL, { agentKind: 'shell', cmd: 'bash' }))
    emit(d, { type: 'agentExit', sessionId: SHELL, code: 0 })
    expect(endReports(d).find((report) => report.sessionId === SHELL)?.end).toEqual({
      kind: 'exited',
      code: 0,
    })
  })

  it.each([
    ['ended', checkpoint('idle', PAST), true],
    ['mid-turn', checkpoint('working', PAST), false],
  ] as const)('sends an exit made with the link down (%s) with its flag after the reconnect', (_name, held, flagged) => {
    const dir = tempDir()
    const d = running(dir, held, false)
    emit(d, { type: 'agentExit', sessionId: AGENT, code: 0 })
    expect(d.sent).toEqual([])
    // The daemon restarts and the link comes up: the waiting report keeps its flag.
    const after = daemon(dir, { linked: true })
    after.reportSender.linkUp()
    after.reportSender.onResume({
      type: 'machineReportsResume',
      epoch: 1,
      through: 0,
      kinds: Object.keys(MACHINE_REPORT_KINDS),
    })
    const batch = after.sent.find(
      (m): m is Extract<DaemonMessage, { type: 'machineReports' }> => m.type === 'machineReports',
    )
    const end = batch?.items.find((item) => item.kind === SESSION_ENDED)?.body
    expect(end).toMatchObject({
      sessionId: AGENT,
      end: flagged ? { kind: 'exited', code: 0, turnHadEnded: true } : { kind: 'exited', code: 0 },
    })
    expect((end as { end: object }).end).toEqual(
      flagged ? { kind: 'exited', code: 0, turnHadEnded: true } : { kind: 'exited', code: 0 },
    )
  })
})
