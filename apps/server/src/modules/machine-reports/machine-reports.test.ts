/**
 * THE ONE WAY A MACHINE'S REPORTS ARE SAVED (POD-7725), on the store of the lane (SQLite by
 * default, Postgres in `server-store-pg`).
 *
 * Most tests drive {@link MachineReportService} with kinds of their own over a bare store: a
 * `test.note` writes a WITNESS row in the batch's transaction (a parked-report row of the kind
 * `witness`, which nothing else writes), so what was applied, and how often, is read back from
 * the database and vanishes with a rolled-back transaction. The ownership test runs every kind
 * of the production registry against the real session side.
 */
import { addSink, type LogRecord } from '@podium/logger'
import {
  type AgentRuntimeState,
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  MACHINE_REPORT_KINDS,
  type MachineReportKindSpec,
  type MachineReportsMessage,
  type MachineReportsStateMessage,
  machineReportKind,
} from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { agentStateBody } from '../../test-support/agent-state-body'
import { attachHostDaemon } from '../../test-support/host-daemon'
import {
  seedTestItem,
  TEST_ITEM,
  type TestItemCalls,
  testItemCalls,
  testItemDefinition,
  testItems,
} from '../../test-support/machine-report-items'
import {
  reportBatchToServer,
  reportHandshake,
  reportToServer,
} from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { countRoundTrips } from '../../test-support/round-trip-count'
import { seedRows } from '../../test-support/seed-rows'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { machineReportKinds } from './definitions'
import { createReportKindRegistry, defineReportKind, type ReportKindDefinition } from './registry'
import {
  MACHINE_REPORT_FRAMES_WAITING_MAX,
  MachineReportService,
  type MachineReportSessions,
  newEpochReason,
} from './service'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0).reverse()) await close()
})

describe('the test daemon report sender', () => {
  it('shares one history between concurrent first reports and a handshake', async () => {
    const store = await openTestStore(':memory:')
    closers.push(() => store.close())
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => registry.dispose())
    await attachHostDaemon(registry, () => {}, { caps: [CAP_MACHINE_REPORTS_V1] })
    const machineId = store.hostMachine?.id
    if (!machineId) throw new Error('the test store has no host machine')
    const frames = vi.spyOn(registry.gateway, 'routeDaemonFrame')

    await Promise.all([
      reportHandshake(registry, machineId),
      reportToServer(registry, machineId, 'machineHarnessDescriptors', { descriptors: [] }),
      reportBatchToServer(registry, machineId, [
        { kind: 'machineHarnessDescriptors', body: { descriptors: [] } },
      ]),
    ])

    const sent = frames.mock.calls.map(([, frame]) => frame)
    expect(sent.filter((frame) => frame.type === 'machineReportsState')).toHaveLength(1)
    expect(
      sent.flatMap((frame) =>
        frame.type === 'machineReports' ? frame.items.map((item) => item.seq) : [],
      ),
    ).toEqual([1, 2])
    expect(registry.machineReports.counters().kinds.machineHarnessDescriptors).toMatchObject({
      received: 2,
      applied: 2,
      repeated: 0,
      parked: 0,
      refused: {},
    })
    expect(await store.machineReports.heads(machineId, Date.now())).toMatchObject({
      epoch: 1,
      savedThrough: 2,
    })
  })

  it('lets concurrent callers retry after their shared handshake fails', async () => {
    const store = await openTestStore(':memory:')
    closers.push(() => store.close())
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => registry.dispose())
    await attachHostDaemon(registry, () => {}, { caps: [CAP_MACHINE_REPORTS_V1] })
    const machineId = store.hostMachine?.id
    if (!machineId) throw new Error('the test store has no host machine')
    const failure = new Error('the report handshake failed')
    vi.spyOn(registry.gateway, 'routeDaemonFrame').mockRejectedValueOnce(failure)

    expect(
      await Promise.allSettled([
        reportHandshake(registry, machineId),
        reportHandshake(registry, machineId),
      ]),
    ).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ])

    await reportToServer(registry, machineId, 'machineHarnessDescriptors', { descriptors: [] })
    expect(registry.machineReports.counters().kinds.machineHarnessDescriptors).toMatchObject({
      applied: 1,
      repeated: 0,
    })
    expect(await store.machineReports.heads(machineId, Date.now())).toMatchObject({
      epoch: 1,
      savedThrough: 1,
    })
  })
})

// ---- test kinds -----------------------------------------------------------------------------

const NOTE = machineReportKind({
  kind: 'test.note',
  form: 'event',
  body: z.object({ n: z.number() }),
})
const SMALL = machineReportKind({
  kind: 'test.small',
  form: 'event',
  body: z.object({ text: z.string() }),
  maxBytes: 64,
})
const BOOM = machineReportKind({
  kind: 'test.boom',
  form: 'event',
  body: z.object({ n: z.number() }),
})
const ABOUT_SESSION = machineReportKind({
  kind: 'test.session',
  form: 'event',
  body: z.object({ sessionId: z.string(), n: z.number() }),
})

const WITNESS = 'witness'
const WITNESS_EPOCH = 1_000_000

interface Bare {
  readonly store: SessionStore
  readonly machineId: MachineId
  /** `true`: `test.boom` throws in its apply. */
  boom: boolean
  /** How many times each kind's apply ran, rolled back or not. */
  readonly calls: Map<string, number>
  /** The report numbers whose witness rows are in the database, in the order written. */
  witnessed(): Promise<number[]>
  /** A service over the store, as one server process holds it. */
  service(): ServiceProbe
}

interface ServiceProbe {
  readonly svc: MachineReportService<unknown>
  readonly sent: ControlMessage[]
  state(
    message: Omit<MachineReportsStateMessage, 'type' | 'waiting'> & { waiting?: number },
  ): Promise<Extract<ControlMessage, { type: 'machineReportsResume' }>>
  batch(
    epoch: number,
    items: MachineReportsMessage['items'],
  ): Promise<Extract<ControlMessage, { type: 'machineReportsSaved' | 'machineReportsResume' }>>
}

/** A store, and the test kinds whose applies write witness rows into it. */
async function bare(owned: ReadonlySet<string> = new Set()): Promise<Bare> {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  const machineId = store.hostMachine!.id
  let witnessSeq = 0
  const calls = new Map<string, number>()
  const f: Bare = {
    store,
    machineId,
    boom: false,
    calls,
    async witnessed() {
      const rows = await store.machineReports.parkedOfKind(WITNESS, 100_000)
      return rows
        .sort((a, b) => a.seq - b.seq)
        .map((row) => (JSON.parse(row.body) as { seq: number }).seq)
    },
    service: () => probe(store, registry, sessions),
  }
  const witness = async (kind: string, seq: number, now: number) => {
    calls.set(kind, (calls.get(kind) ?? 0) + 1)
    witnessSeq += 1
    await store.machineReports.park(
      {
        machineId,
        epoch: WITNESS_EPOCH,
        seq: witnessSeq,
        kind: WITNESS,
        body: JSON.stringify({ seq, kind }),
        error: '',
      },
      now,
    )
  }
  const registry = createReportKindRegistry<unknown>([
    defineReportKind({
      kind: NOTE,
      subject: 'machine',
      apply: (_body, ctx) => witness(NOTE.kind, ctx.seq, ctx.now),
    }),
    defineReportKind({
      kind: SMALL,
      subject: 'machine',
      apply: (_body, ctx) => witness(SMALL.kind, ctx.seq, ctx.now),
    }),
    defineReportKind({
      kind: BOOM,
      subject: 'machine',
      apply: async (_body, ctx) => {
        if (f.boom) {
          calls.set(BOOM.kind, (calls.get(BOOM.kind) ?? 0) + 1)
          throw new Error('boom: the kind is broken')
        }
        await witness(BOOM.kind, ctx.seq, ctx.now)
      },
    }),
    defineReportKind({
      kind: ABOUT_SESSION,
      subject: 'session',
      apply: (_body, ctx) => witness(ABOUT_SESSION.kind, ctx.seq, ctx.now),
    }),
  ])
  const sessions: MachineReportSessions = {
    owned: async (_machine, ids) =>
      new Map(ids.filter((id) => owned.has(id)).map((id) => [id, { status: 'live' }])),
    hold: async (_load, _write, inTurns, afterTurns) => {
      await afterTurns(await inTurns())
    },
    freshen: () => {},
  }
  return f
}

function probe(
  store: SessionStore,
  kinds: ReturnType<typeof createReportKindRegistry<unknown>>,
  sessions: MachineReportSessions,
): ServiceProbe {
  const sent: ControlMessage[] = []
  const svc = new MachineReportService<unknown>({
    store,
    kinds,
    ports: {},
    sessions,
    send: (_machine, message) => sent.push(message),
    answerRetryMs: 1,
  })
  const machineId = store.hostMachine!.id
  const lastOf = <T extends ControlMessage['type']>(...types: T[]) => {
    const last = sent.at(-1)
    if (!last || !types.includes(last.type as T)) {
      throw new Error(`expected ${types.join(' or ')}, got ${JSON.stringify(last)}`)
    }
    return last as Extract<ControlMessage, { type: T }>
  }
  return {
    svc,
    sent,
    async state(message) {
      await svc.onState(machineId, { type: 'machineReportsState', waiting: 0, ...message })
      return lastOf('machineReportsResume')
    },
    async batch(epoch, items) {
      await svc.onBatch(machineId, { type: 'machineReports', epoch, items })
      return lastOf('machineReportsSaved', 'machineReportsResume')
    },
  }
}

const notes = (...seqs: number[]) => seqs.map((seq) => ({ seq, kind: NOTE.kind, body: { n: seq } }))

// ---- the chain (POD-8714) -------------------------------------------------------------------

describe("one machine's chain of report frames", () => {
  it('stays bounded when a link sends batches faster than the store saves them', async () => {
    const f = await bare()
    const one = f.service()
    await one.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    // Twenty batches at once, none answered first: a daemon that does not wait.
    const frames = Array.from({ length: 20 }, (_, i) =>
      one.svc.onBatch(f.machineId, { type: 'machineReports', epoch: 1, items: notes(i + 1) }),
    )
    expect(one.svc.refusedOverChain).toBe(20 - MACHINE_REPORT_FRAMES_WAITING_MAX)
    await Promise.all(frames)
    // The first ones were saved, in order; the rest refused unread, never queued.
    expect(await f.witnessed()).toEqual(
      Array.from({ length: MACHINE_REPORT_FRAMES_WAITING_MAX }, (_, i) => i + 1),
    )
    // Answered, the daemon sends what is unsaved again, and the chain takes it.
    expect(await one.batch(1, notes(MACHINE_REPORT_FRAMES_WAITING_MAX + 1))).toMatchObject({
      through: MACHINE_REPORT_FRAMES_WAITING_MAX + 1,
      refused: [],
    })
  })
})

// ---- the kinds ------------------------------------------------------------------------------

describe('the kinds', () => {
  it('a kind that names no subject cannot be defined or registered (6)', () => {
    const noSubject = { kind: NOTE, apply: async () => {} } as unknown as ReportKindDefinition
    expect(() => defineReportKind(noSubject)).toThrow(/names no subject/)
    expect(() => createReportKindRegistry([noSubject])).toThrow(/names no subject/)
    const twice = defineReportKind({ kind: NOTE, subject: 'machine', apply: async () => {} })
    expect(() => createReportKindRegistry([twice, twice])).toThrow(/defined twice/)
  })

  it('every kind of the shared list has a server definition with its shape and limit (16)', () => {
    const registry = machineReportKinds()
    expect(registry.names()).toEqual(Object.keys(MACHINE_REPORT_KINDS).sort())
    for (const [name, spec] of Object.entries(MACHINE_REPORT_KINDS)) {
      const definition = registry.get(name)
      // The very spec the wire checks: the same shape and the same largest body.
      expect(definition?.kind, name).toBe(spec as MachineReportKindSpec)
      expect(spec.maxBytes, name).toBeGreaterThan(0)
      expect(['session', 'machine']).toContain(definition?.subject)
    }
  })
})

// ---- numbers and transactions ---------------------------------------------------------------

describe('a batch', () => {
  it('is applied once when delivered twice, and once when sent again to another process (2)', async () => {
    const f = await bare()
    const one = f.service()
    expect(await one.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })).toEqual({
      type: 'machineReportsResume',
      epoch: 1,
      through: 0,
      kinds: [BOOM.kind, NOTE.kind, ABOUT_SESSION.kind, SMALL.kind],
    })
    expect(await one.batch(1, notes(1, 2, 3))).toEqual({
      type: 'machineReportsSaved',
      epoch: 1,
      through: 3,
      refused: [],
    })
    // Delivered twice: every number is at or below "saved through", nothing is applied again.
    expect(await one.batch(1, notes(1, 2, 3))).toMatchObject({ through: 3, refused: [] })
    expect(await f.witnessed()).toEqual([1, 2, 3])
    expect(one.svc.counters().kinds[NOTE.kind]).toMatchObject({ applied: 3, repeated: 3 })

    // The answer was lost; the daemon reconnects to ANOTHER process (a second service over the
    // same database) and sends the batch again, with one new report.
    const two = f.service()
    expect(
      await two.state({ databaseId: 'disk-1', epoch: 1, issued: 4, confirmed: 0 }),
    ).toMatchObject({
      epoch: 1,
      through: 3,
    })
    expect(await two.batch(1, notes(1, 2, 3, 4))).toMatchObject({ through: 4, refused: [] })
    expect(await f.witnessed()).toEqual([1, 2, 3, 4])
    expect(two.svc.counters().kinds[NOTE.kind]).toMatchObject({ applied: 1, repeated: 3 })
  })

  it('applies nothing another process saved while it waited for the write lock (2)', async () => {
    const f = await bare()
    const one = f.service()
    const two = f.service()
    await one.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    // Both processes read "saved through" 0 before either commits: the second finds it moved when
    // it writes it under the lock, gives its transaction up and handles the batch again, as
    // repeats.
    const [a, b] = await Promise.all([one.batch(1, notes(1, 2)), two.batch(1, notes(1, 2))])
    expect(a).toMatchObject({ through: 2 })
    expect(b).toMatchObject({ through: 2 })
    expect(await f.witnessed()).toEqual([1, 2])
  })

  it('saves its reports and "saved through" in one transaction: a failure keeps neither (3)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    // The database fails in the middle of the batch's transaction, after the applies of two
    // reports, and stays down: the per-report retry and the parking fail too.
    f.boom = true
    const move = f.store.machineReports.moveSavedThrough.bind(f.store.machineReports)
    let moves = 0
    const down = vi
      .spyOn(f.store.machineReports, 'moveSavedThrough')
      .mockImplementation(async (...args) => {
        moves += 1
        if (moves === 1) return await move(...args)
        throw new Error('the database refused the write')
      })
    const batch = [...notes(1, 2), { seq: 3, kind: BOOM.kind, body: { n: 3 } }]
    expect(await p.batch(1, batch)).toMatchObject({ through: 0, refused: [] })
    // The applies ran and were rolled back with "saved through": nothing is kept or confirmed.
    expect(f.calls.get(NOTE.kind)).toBe(2)
    expect(await f.witnessed()).toEqual([])
    expect((await f.store.machineReports.heads(f.machineId, Date.now())).savedThrough).toBe(0)
    expect((await p.svc.parked()).filter((row) => row.kind !== WITNESS)).toEqual([])
    // The database is back: the daemon's next send applies everything once.
    down.mockRestore()
    f.boom = false
    expect(await p.batch(1, batch)).toMatchObject({ through: 3, refused: [] })
    expect(await f.witnessed()).toEqual([1, 2, 3])
  })

  // Live, 2026-12-29: the database was away for half a minute; the answer to the batch in flight
  // failed with it, and the machine kept every later report until its link dropped.
  it('answers a batch and a handshake once the database is back, without a new link', async () => {
    const f = await bare()
    const p = f.service()
    const away = new Error('the database system is not yet accepting connections')
    const heads = vi.spyOn(f.store.machineReports, 'heads')
    heads.mockRejectedValueOnce(away).mockRejectedValueOnce(away)
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 }),
    ).toMatchObject({
      epoch: 1,
      through: 0,
    })
    heads.mockRejectedValueOnce(away).mockRejectedValueOnce(away).mockRejectedValueOnce(away)
    expect(await p.batch(1, notes(1, 2))).toMatchObject({
      type: 'machineReportsResume',
      through: 0,
    })
    expect(await p.batch(1, notes(1, 2))).toMatchObject({ type: 'machineReportsSaved', through: 2 })
    expect(await f.witnessed()).toEqual([1, 2])
  })

  it('stops reading for a machine whose socket closed', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const heads = vi
      .spyOn(f.store.machineReports, 'heads')
      .mockRejectedValue(new Error('the database is away'))
    const answered = p.sent.length
    const batch = p.svc.onBatch(f.machineId, { type: 'machineReports', epoch: 1, items: notes(1) })
    await vi.waitFor(() => expect(heads.mock.calls.length).toBeGreaterThan(3))
    p.svc.onDisconnected(f.machineId)
    await batch
    expect(p.sent).toHaveLength(answered)
  })

  it('takes the workspace write lock once and commits once, however many reports it holds (4)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const measure = async (from: number, count: number) => {
      const seqs = Array.from({ length: count }, (_, i) => from + i)
      const { byCall, statements } = await countRoundTrips(f.store, () =>
        p.batch(1, notes(...seqs)),
      )
      const calls = (prefix: string) =>
        [...byCall].filter(([line]) => line.startsWith(prefix)).reduce((sum, [, n]) => sum + n, 0)
      return { begins: calls('begin'), commits: calls('commit'), statements }
    }
    const small = await measure(1, 2)
    const large = await measure(3, 256)
    expect(small).toMatchObject({ begins: 1, commits: 1 })
    expect(large).toMatchObject({ begins: 1, commits: 1 })
    // Beside the kinds' own writes (one witness row each), the mechanism's statements do not grow.
    expect(large.statements - 256).toBe(small.statements - 2)
    // Under load, reports collect: 1,000 reports in batches of the most a batch carries are four
    // commits (the daemon's side of it is `apps/daemon/src/machine-reports/sender.test.ts`).
    let commits = 0
    let next = 259
    while (next < 1_259) {
      const count = Math.min(256, 1_259 - next)
      commits += (await measure(next, count)).commits
      next += count
    }
    expect(commits).toBeLessThanOrEqual(4)
    expect(await f.witnessed()).toHaveLength(1_258)
  })
})

// ---- refusals and ownership -----------------------------------------------------------------

describe('refusals', () => {
  it('keeps 10,000 distinct unknown kinds in one counter, including repeats', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    for (let from = 1; from <= 10_000; from += 256) {
      const items = Array.from({ length: Math.min(256, 10_001 - from) }, (_, i) => ({
        seq: from + i,
        kind: `test.unknown.${from + i}`,
        body: {},
      }))
      expect(await p.batch(1, items)).toEqual({
        type: 'machineReportsSaved',
        epoch: 1,
        through: from + items.length - 1,
        refused: items.map(({ seq }) => ({ seq, reason: 'unknown-kind' })),
      })
    }
    expect(Object.keys(p.svc.counters().kinds)).toHaveLength(1)
    expect(p.svc.counters().kinds.unknown).toEqual({
      received: 10_000,
      bytes: 20_000,
      applied: 0,
      repeated: 0,
      parked: 0,
      refused: { 'unknown-kind': 10_000 },
    })
    // Even fresh kind names on already-saved report numbers cannot grow the counters.
    expect(
      await p.batch(
        1,
        Array.from({ length: 256 }, (_, i) => ({
          seq: i + 1,
          kind: `test.repeated.${i}`,
          body: {},
        })),
      ),
    ).toMatchObject({ through: 10_000, refused: [] })
    await p.batch(1, notes(10_001))
    expect(Object.keys(p.svc.counters().kinds).sort()).toEqual([NOTE.kind, 'unknown'])
    expect(p.svc.counters().kinds.unknown).toMatchObject({
      received: 10_256,
      bytes: 20_512,
      repeated: 256,
      refused: { 'unknown-kind': 10_000 },
    })
    expect(p.svc.counters().kinds[NOTE.kind]).toMatchObject({ received: 1, applied: 1 })
  })

  it('logs one refusal summary for a full batch and none for repeats or accepted reports', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const warnings: LogRecord[] = []
    const remove = addSink({
      name: 'machine-report-refusals',
      minLevel: 'warn',
      write: (record) => {
        if (record.ns === 'server:machine-reports') warnings.push(record)
      },
    })
    try {
      const items = Array.from({ length: 256 }, (_, i) => {
        const seq = i + 1
        switch (i % 4) {
          case 0:
            return { seq, kind: `test.unknown.${seq}`, body: {} }
          case 1:
            return { seq, kind: NOTE.kind, body: { n: 'invalid' } }
          case 2:
            return { seq, kind: SMALL.kind, body: { text: 'x'.repeat(100) } }
          default:
            return { seq, kind: ABOUT_SESSION.kind, body: { sessionId: 's-other', n: seq } }
        }
      })
      const saved = await p.batch(1, items)
      expect(saved).toMatchObject({ through: 256 })
      expect(saved.type === 'machineReportsSaved' && saved.refused).toHaveLength(256)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({
        level: 'warn',
        machineId: f.machineId,
        epoch: 1,
        refused: 256,
        reasons: { 'unknown-kind': 64, invalid: 64, 'too-large': 64, 'not-yours': 64 },
      })
      expect(await p.batch(1, items)).toMatchObject({ through: 256, refused: [] })
      expect(await p.batch(1, notes(257))).toMatchObject({ through: 257, refused: [] })
      expect(warnings).toHaveLength(1)
      expect(
        await p.batch(1, [{ seq: 258, kind: 'test.another-unknown', body: {} }]),
      ).toMatchObject({
        through: 258,
        refused: [{ seq: 258, reason: 'unknown-kind' }],
      })
      expect(warnings).toHaveLength(2)
      expect(warnings[1]).toMatchObject({ refused: 1, reasons: { 'unknown-kind': 1 } })
    } finally {
      remove()
    }
  })

  it('refuses an unknown kind, a body of the wrong shape and one too large by number, and saves the rest (7)', async () => {
    const f = await bare(new Set(['s-mine']))
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const saved = await p.batch(1, [
      { seq: 1, kind: 'test.never-heard-of', body: { n: 1 } },
      { seq: 2, kind: NOTE.kind, body: { n: 'two' } },
      { seq: 3, kind: SMALL.kind, body: { text: 'x'.repeat(100) } },
      { seq: 4, kind: ABOUT_SESSION.kind, body: { n: 4 } },
      { seq: 5, kind: SMALL.kind, body: { text: 'fits' } },
      { seq: 6, kind: NOTE.kind, body: { n: 6 } },
    ])
    expect(saved).toEqual({
      type: 'machineReportsSaved',
      epoch: 1,
      through: 6,
      refused: [
        { seq: 1, reason: 'unknown-kind' },
        { seq: 2, reason: 'invalid' },
        { seq: 3, reason: 'too-large' },
        // A session kind whose body names no session is not of its shape either.
        { seq: 4, reason: 'invalid' },
      ],
    })
    expect(await f.witnessed()).toEqual([5, 6])
    const kinds = p.svc.counters().kinds
    expect(kinds.unknown?.refused).toEqual({ 'unknown-kind': 1 })
    expect(kinds[NOTE.kind]?.refused).toEqual({ invalid: 1 })
    expect(kinds[SMALL.kind]?.refused).toEqual({ 'too-large': 1 })
    expect(kinds[ABOUT_SESSION.kind]?.refused).toEqual({ invalid: 1 })
  })

  it("refuses a report about a session that is not the machine's before its apply runs (6)", async () => {
    const f = await bare(new Set(['s-mine']))
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const saved = await p.batch(1, [
      { seq: 1, kind: ABOUT_SESSION.kind, body: { sessionId: 's-other', n: 1 } },
      { seq: 2, kind: ABOUT_SESSION.kind, body: { sessionId: 's-mine', n: 2 } },
    ])
    expect(saved).toMatchObject({ through: 2, refused: [{ seq: 1, reason: 'not-yours' }] })
    expect(await f.witnessed()).toEqual([2])
    expect(f.calls.get(ABOUT_SESSION.kind)).toBe(1)
  })
})

describe('ownership over the whole registry (6)', () => {
  /** A valid body of each session kind, about `sessionId`. */
  const bodyOf = (kind: string, sessionId: string): unknown => {
    const state: AgentRuntimeState = {
      phase: 'idle',
      since: '2026-12-01T00:00:00.000Z',
      nativeSubagentCount: 0,
    }
    switch (kind) {
      case 'sessionAgentState':
        return agentStateBody({ sessionId: asSessionId(sessionId), state })
      case 'sessionObserverIdentity':
        return {
          sessionId,
          provider: 'claude-code',
          providerSessionId: 'provider-1',
          bindingVersion: 1,
          observerGeneration: 1,
        }
      case 'sessionProviderRebound':
        return {
          sessionId,
          provider: 'claude-code',
          priorProviderSessionId: null,
          nextProviderSessionId: 'next',
          resumeKind: 'claude-session',
          bindingVersion: 1,
          observerGeneration: 1,
        }
      case 'sessionEnded':
        return { sessionId, end: { kind: 'exited', code: 0 } }
      case 'sessionTitle':
        return { sessionId, title: 'Fixing the parser', source: 'osc' }
      case 'sessionActivity':
        return {
          sessionId,
          active: true,
          busy: true,
          lastInputAt: null,
          lastHumanInputAt: null,
          lastOutputAt: null,
          activityAt: null,
          submittedAt: null,
          personSubmittedAt: null,
          observedAt: '2999-01-01T00:00:00.000Z',
        }
      case 'sessionContextUse':
        return {
          sessionId,
          usedTokens: 42_000,
          capacityTokens: 100_000,
          percent: 42,
          measuredAt: '2999-01-01T00:00:00.000Z',
          observedAt: '2999-01-01T00:00:00.000Z',
        }
      case 'sessionModel':
        return { sessionId, model: 'claude-opus-5', effort: 'high' }
      case 'sessionMode':
        return { sessionId, mode: 'plan' }
      case 'sessionColor':
        return { sessionId, color: 'blue' }
      case 'sessionAuth':
        return { sessionId, method: 'subscription', identity: { fingerprint: 'fp-login' } }
      case 'sessionCwd':
        return { sessionId, cwd: '/w/.worktrees/x', kind: 'worktree', repoRoot: '/w' }
      default:
        throw new Error(`no test body for the session kind '${kind}'`)
    }
  }

  it('refuses every session kind about another machine, another workspace or no session as not-yours, before apply', async () => {
    const [store, otherWorkspace] = await openWorkspaceStores(['ws_a', 'ws_b'], {
      path: ':memory:',
    })
    closers.push(() => store.close())
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => reg.dispose())
    const machineId = store.hostMachine!.id
    const otherMachine = asMachineId('machine-other')
    // Fixture rows, written below the change log (`seedRows`).
    const machineRow = (target: SessionStore, id: MachineId) =>
      seedRows(target, () =>
        target.machines.upsertMachine({
          id,
          name: id,
          hostname: id,
          tokenHash: `${id}-token-hash`,
          ownerUserId: null,
          assignment: { server: false, agentExecution: true },
        }),
      )
    await machineRow(store, otherMachine)
    // The reporting machine's id is known in the other workspace too.
    await machineRow(otherWorkspace, machineId)
    const row = async (target: SessionStore, id: string, machine: MachineId) => {
      await seedRows(target, () =>
        seedSessionRow(target, fixtureWriteScope(), {
          id: id as SessionId,
          ownerUserId: asUserId('user-test-owner'),
          agentKind: 'claude-code',
          cwd: '/w',
          title: 'session',
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: `podium-${id}`,
          createdAt: '2026-12-01T00:00:00.000Z',
          finalActivityAt: '2026-12-01T00:00:00.000Z',
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId: machine,
        }),
      )
    }
    await row(store, 's-other-machine', otherMachine)
    // The same machine id, in another workspace of the same database.
    await row(otherWorkspace, 's-other-workspace', machineId)

    const applied: string[] = []
    const production = machineReportKinds()
    const spied = createReportKindRegistry<unknown>(
      production.names().map((name) => {
        const definition = production.get(name)!
        return {
          ...definition,
          applyMany: undefined,
          apply: async () => {
            applied.push(name)
          },
          afterCommit: undefined,
        } as ReportKindDefinition<MachineReportKindSpec, unknown>
      }),
    )
    const p = probe(store, spied, reg.live.sessions.machineReports)
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const sessionKinds = production
      .names()
      .filter((name) => production.get(name)?.subject === 'session')
    expect(sessionKinds.length).toBeGreaterThanOrEqual(4)
    let seq = 0
    for (const kind of sessionKinds) {
      for (const sessionId of ['s-other-machine', 's-other-workspace', 's-none']) {
        seq += 1
        const saved = await p.batch(1, [{ seq, kind, body: bodyOf(kind, sessionId) }])
        expect(saved, `${kind} about ${sessionId}`).toMatchObject({
          through: seq,
          refused: [{ seq, reason: 'not-yours' }],
        })
      }
    }
    expect(applied).toEqual([])
    // A machine kind is about the reporting machine, which the transport authenticated: the
    // mechanism hands its apply that machine, never one the body names.
    expect(
      production.names().filter((name) => production.get(name)?.subject === 'machine'),
    ).toEqual([
      'conversationScanDiagnostics',
      'foundConversation',
      'gitRefTip',
      'idleSleepDue',
      'machineCommandProgress',
      'machineCommandResult',
      'machineCommandStarted',
      'machineDiagnostic',
      'machineHarnessDescriptors',
      'machineHarnessVersion',
      'machineInventory',
      'machineModels',
      'machineQuota',
      'machineQuotaHistory',
      'repositoryCheckouts',
    ])
  })
})

// ---- parking ----------------------------------------------------------------------------------

describe('parking', () => {
  it('parks a report whose apply throws, saves the ones around it, and applies it again after a fix (8)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    const saved = await p.batch(1, [
      ...notes(1),
      { seq: 2, kind: BOOM.kind, body: { n: 2 } },
      ...notes(3),
    ])
    expect(saved).toMatchObject({ through: 3, refused: [] })
    expect(await f.witnessed()).toEqual([1, 3])
    const parked = (await p.svc.parked()).filter((row) => row.kind === BOOM.kind)
    expect(parked).toEqual([
      expect.objectContaining({
        machineId: f.machineId,
        epoch: 1,
        seq: 2,
        kind: BOOM.kind,
        body: JSON.stringify({ n: 2 }),
        error: expect.stringContaining('boom'),
      }),
    ])
    expect(p.svc.counters().kinds[BOOM.kind]).toMatchObject({ parked: 1 })
    // Still broken: it stays parked.
    expect(await p.svc.reapplyParked(BOOM.kind)).toEqual({ applied: 0, failed: 1, dropped: 0 })
    // Fixed: applied once, and no longer parked.
    f.boom = false
    expect(await p.svc.reapplyParked(BOOM.kind)).toEqual({ applied: 1, failed: 0, dropped: 0 })
    expect(await f.witnessed()).toEqual([1, 3, 2])
    expect((await p.svc.parked()).filter((row) => row.kind === BOOM.kind)).toEqual([])
  })

  it('confirms nothing past the last saved report when the parking write fails (8)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    const park = f.store.machineReports.park.bind(f.store.machineReports)
    const parking = vi
      .spyOn(f.store.machineReports, 'park')
      .mockImplementation(async (report, now) => {
        if (report.kind === WITNESS) return await park(report, now)
        throw new Error('the database is gone')
      })
    const saved = await p.batch(1, [
      ...notes(1),
      { seq: 2, kind: BOOM.kind, body: { n: 2 } },
      ...notes(3),
    ])
    expect(saved).toMatchObject({ through: 1 })
    expect(await f.witnessed()).toEqual([1])
    expect((await f.store.machineReports.heads(f.machineId, Date.now())).savedThrough).toBe(1)
    // The daemon sends the rest again once the database is back.
    parking.mockRestore()
    f.boom = false
    expect(
      await p.batch(1, [{ seq: 2, kind: BOOM.kind, body: { n: 2 } }, ...notes(3)]),
    ).toMatchObject({
      through: 3,
    })
    expect(await f.witnessed()).toEqual([1, 2, 3])
  })
})

// ---- epochs -----------------------------------------------------------------------------------

describe('epochs', () => {
  it('a daemon with another database id starts a new epoch, applied from its first number (9)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, notes(1, 2, 3))
    expect(
      await p.state({ databaseId: 'disk-2', epoch: 1, issued: 2, confirmed: 0 }),
    ).toMatchObject({
      epoch: 2,
      through: 0,
    })
    expect(await p.batch(2, notes(1, 2))).toMatchObject({ epoch: 2, through: 2 })
    expect(await f.witnessed()).toEqual([1, 2, 3, 1, 2])
  })

  it('a daemon restored from a backup (issued below saved-through) starts a new epoch (10)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, notes(1, 2, 3, 4, 5))
    // The backup was taken after report 3 was issued: the daemon says 3 now.
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 1, issued: 3, confirmed: 3 }),
    ).toMatchObject({
      epoch: 2,
      through: 0,
    })
    // What waits and every current value come again from number 1, nothing is skipped as a
    // repeat of the old history.
    expect(await p.batch(2, notes(1, 2, 3, 4))).toMatchObject({ through: 4, refused: [] })
    expect(await f.witnessed()).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4])
  })

  it('a server restored from a backup (confirmed above saved-through, or a higher epoch) starts a new epoch (11)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, notes(1, 2))
    // The daemon was told "saved through 5" by a server whose database went back to 2.
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 1, issued: 7, confirmed: 5 }),
    ).toMatchObject({
      epoch: 2,
      through: 0,
    })
    // The daemon holds an epoch the server never reached.
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 9, issued: 7, confirmed: 0 }),
    ).toMatchObject({
      epoch: 10,
      through: 0,
    })
    expect(await p.batch(10, notes(1))).toMatchObject({ epoch: 10, through: 1 })
  })

  it('does not apply a batch of an old epoch and answers with the current one (12)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, notes(1))
    await p.state({ databaseId: 'disk-2', epoch: 1, issued: 0, confirmed: 0 })
    expect(await p.batch(1, notes(2, 3))).toEqual({
      type: 'machineReportsResume',
      epoch: 2,
      through: 0,
      kinds: expect.any(Array),
    })
    expect(await f.witnessed()).toEqual([1])
  })

  it('keeps the history when the daemon states the same one', () => {
    const held = { machineId: asMachineId('m'), databaseId: 'd', epoch: 3, savedThrough: 10 }
    expect(
      newEpochReason(held, { databaseId: 'd', epoch: 3, issued: 12, confirmed: 10 }),
    ).toBeUndefined()
    expect(
      newEpochReason(held, { databaseId: 'd', epoch: 3, issued: 10, confirmed: 4 }),
    ).toBeUndefined()
    expect(
      newEpochReason({ ...held, epoch: 0 }, { databaseId: 'd', epoch: 0, issued: 0, confirmed: 0 }),
    ).toBe('first-handshake')
  })
})

// ---- counters ---------------------------------------------------------------------------------

describe('counters (17)', () => {
  it('reads per kind what arrived, was saved, repeated, refused and parked, and per machine what waits', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({
      databaseId: 'disk-1',
      epoch: 0,
      issued: 0,
      confirmed: 0,
      waiting: 7,
      oldestWaitingMs: 1_234,
    })
    f.boom = true
    await p.batch(1, [...notes(1, 2), { seq: 3, kind: BOOM.kind, body: { n: 3 } }])
    await p.batch(1, [...notes(2), { seq: 4, kind: NOTE.kind, body: { n: 'bad' } }])
    const counters = p.svc.counters()
    expect(counters.kinds[NOTE.kind]).toEqual({
      received: 4,
      bytes: expect.any(Number),
      applied: 2,
      repeated: 1,
      parked: 0,
      refused: { invalid: 1 },
    })
    expect(counters.kinds[NOTE.kind]!.bytes).toBeGreaterThan(0)
    expect(counters.kinds[BOOM.kind]).toMatchObject({ received: 1, parked: 1, applied: 0 })
    expect(counters.machines[f.machineId]).toMatchObject({ waiting: 7, oldestWaitingMs: 1_234 })
    expect(() => p.svc.logCounters()).not.toThrow()
  })
})

// ---- removals, the restated mark and runs (POD-8012) ----------------------------------------

/** A value kind with removal whose `applyMany` takes runs; it logs each call. */
const MANY = machineReportKind({
  kind: 'test.many',
  form: 'value',
  body: z.object({ n: z.number() }),
  removal: z.object({ n: z.number() }),
})

interface Marked {
  readonly store: SessionStore
  readonly machineId: MachineId
  /** `true`: `test.many`'s applyMany throws for a run holding n = 99. */
  boom: boolean
  /** Every call of a `test.many` member and of `test.note`, rolled back or not. */
  readonly log: string[]
  readonly calls: TestItemCalls
  service(): ServiceProbe
}

/** A store with `test.item` (stamps the epoch), `test.many` (runs) and `test.note` (an event). */
async function marked(itemKey?: (body: { key: number }) => string): Promise<Marked> {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  const calls = testItemCalls()
  const log: string[] = []
  const f = {
    store,
    machineId: store.hostMachine!.id,
    boom: false,
    log,
    calls,
    service: () => probe(store, registry, sessions),
  } as Marked
  const registry = createReportKindRegistry<unknown>([
    { ...testItemDefinition(store, calls), ...(itemKey ? { key: itemKey } : {}) },
    defineReportKind({
      kind: MANY,
      subject: 'machine',
      key: (body) => String(body.n),
      applyMany: async (bodies, ctx) => {
        log.push(`many ${bodies.map((b) => b.n).join(',')} @${ctx.seq}/${ctx.epoch}`)
        if (f.boom && bodies.some((b) => b.n === 99)) throw new Error('boom: the run is broken')
      },
      remove: async (body) => {
        log.push(`remove ${body.n}`)
      },
    }),
    defineReportKind({
      kind: NOTE,
      subject: 'machine',
      apply: async (body) => {
        log.push(`note ${body.n}`)
      },
    }),
  ])
  const sessions: MachineReportSessions = {
    owned: async () => new Map(),
    hold: async (_load, _write, inTurns, afterTurns) => {
      await afterTurns(await inTurns())
    },
    freshen: () => {},
  }
  return f
}

const itemOf = (seq: number, key: number, v: number) => ({
  seq,
  kind: TEST_ITEM.kind,
  body: { key, v },
})
const itemGone = (seq: number, key: number) => ({
  seq,
  kind: TEST_ITEM.kind,
  body: { key },
  removed: true as const,
})
const restatedOf = (seq: number, kind: string = TEST_ITEM.kind) => ({
  seq,
  kind,
  restated: true as const,
})
const many = (seq: number, n = seq) => ({ seq, kind: MANY.kind, body: { n } })
const manyGone = (seq: number, n = seq) => ({
  seq,
  kind: MANY.kind,
  body: { n },
  removed: true as const,
})
const plainItems = async (f: Marked) =>
  (await testItems(f.store, f.machineId)).map(({ key, v }) => ({ key, v }))

describe('parked value replay', () => {
  it.each([
    { status: 'live', saved: true },
    { status: 'starting', saved: true },
    { status: 'hibernated', saved: false },
    { status: 'exited', saved: false },
  ] as const)('replays a parked reading for a $status session', async ({ status, saved }) => {
    const store = await openTestStore(':memory:')
    closers.push(() => store.close())
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    closers.push(() => registry.dispose())
    await attachHostDaemon(registry, () => {}, { caps: [CAP_MACHINE_REPORTS_V1] })
    const machineId = store.hostMachine?.id
    if (!machineId) throw new Error('the test store has no host machine')
    const sessionId = 's-parked-context' as SessionId
    await seedRows(store, () =>
      seedSessionRow(store, fixtureWriteScope(), {
        id: sessionId,
        ownerUserId: asUserId('user-test-owner'),
        agentKind: 'claude-code',
        cwd: '/w',
        title: 'session',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: `podium-${sessionId}`,
        createdAt: '2026-12-01T00:00:00.000Z',
        finalActivityAt: '2026-12-01T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      }),
    )
    const observedAt = '2026-12-15T00:00:00.000Z'
    const value = {
      usedTokens: 42_000,
      capacityTokens: 100_000,
      percent: 42,
      measuredAt: observedAt,
    }
    expect(await registry.live.sessions.machineReports.owned(machineId, [sessionId])).toEqual(
      new Map([[sessionId, { status: 'live' }]]),
    )
    const save = vi
      .spyOn(store.savedReadings, 'saveSessionContextUse')
      .mockRejectedValueOnce(new Error('the reading store is unavailable'))
      .mockRejectedValueOnce(new Error('the reading store is unavailable'))
    expect(
      await reportToServer(registry, machineId, 'sessionContextUse', {
        sessionId,
        ...value,
        observedAt,
      }),
    ).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(2)
    save.mockRestore()
    expect(await store.machineReports.parkedOfKind('sessionContextUse', 10)).toMatchObject([
      { machineId, epoch: 1, seq: 1 },
    ])
    expect(await store.savedReadings.sessionContextUses([sessionId])).toEqual(new Map())

    await seedRows(store, () =>
      store.sessions.updateColumns(fixtureWriteScope(), sessionId, { status }),
    )
    expect(await registry.live.sessions.machineReports.owned(machineId, [sessionId])).toEqual(
      new Map([[sessionId, { status }]]),
    )
    // No newer value arrives: replay saves readings only for sessions that still run.
    const replay = await registry.machineReports.reapplyParked('sessionContextUse')
    expect({
      replay,
      parked: await store.machineReports.parkedOfKind('sessionContextUse', 10),
      reading: (await store.savedReadings.sessionContextUses([sessionId])).get(sessionId),
    }).toMatchObject({
      replay: { applied: 1, failed: 0, dropped: 0 },
      parked: [],
      reading: saved ? { sessionId, machineId, observedAt, value } : undefined,
    })
  })

  const parkItem = async (
    f: Marked,
    p: ServiceProbe,
    epoch: number,
    item: MachineReportsMessage['items'][number],
  ) => {
    const unpark = vi
      .spyOn(f.store.machineReports, 'unpark')
      .mockRejectedValueOnce(new Error('the value store is unavailable'))
      .mockRejectedValueOnce(new Error('the value store is unavailable'))
    try {
      expect(await p.batch(epoch, [item])).toMatchObject({ through: item.seq, refused: [] })
    } finally {
      unpark.mockRestore()
    }
    expect(await f.store.machineReports.parkedOfKind(TEST_ITEM.kind, 10)).toMatchObject([
      { epoch, seq: item.seq },
    ])
  }

  it('keeps a newer value accepted by another process when an older parked value is replayed', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    const unpark = vi
      .spyOn(f.store.machineReports, 'unpark')
      .mockRejectedValueOnce(new Error('the value store is unavailable'))
      .mockRejectedValueOnce(new Error('the value store is unavailable'))
    expect(await p.batch(1, [itemOf(2, 1, 1)])).toMatchObject({ through: 2, refused: [] })
    unpark.mockRestore()
    expect(await f.store.machineReports.parkedOfKind(TEST_ITEM.kind, 10)).toMatchObject([
      { epoch: 1, seq: 2 },
    ])

    expect(await f.service().batch(1, [itemOf(3, 1, 2)])).toMatchObject({ through: 3 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
    const replay = await p.svc.reapplyParked(TEST_ITEM.kind)
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
    expect(replay).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await f.store.machineReports.parkedOfKind(TEST_ITEM.kind, 10)).toEqual([])
  })

  it.each([
    ['a diagnostic key with a NUL separator', 'diagnostic\0version'],
    ['a long path key', `/repo/${'深'.repeat(3_000)}`],
  ])('supports %s on either engine', async (_label, key) => {
    const f = await marked(() => key)
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, itemOf(2, 1, 1))
    expect(await f.service().batch(1, [itemOf(3, 1, 2)])).toMatchObject({ through: 3 })

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
  })

  it.each([
    'value',
    'removal',
  ] as const)('drops a parked %s after a newer removal', async (mark) => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, mark === 'value' ? itemOf(2, 1, 1) : itemGone(2, 1))
    await f.service().batch(1, [itemGone(3, 1)])

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await plainItems(f)).toEqual([])
  })

  it('keeps a recreated value when an older parked removal is replayed', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, itemGone(2, 1))
    await f.service().batch(1, [itemOf(3, 1, 2)])

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
  })

  it('replays an owed value when only another key received a newer report', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0), itemOf(2, 2, 0)])
    await parkItem(f, p, 1, itemOf(3, 1, 1))
    await f.service().batch(1, [itemOf(4, 2, 2)])

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 1, failed: 0, dropped: 0 })
    expect(await plainItems(f)).toEqual([
      { key: 1, v: 1 },
      { key: 2, v: 2 },
    ])
  })

  it.each([
    'value',
    'removal',
  ] as const)('drops a parked %s from a previous epoch', async (mark) => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, mark === 'value' ? itemOf(2, 1, 1) : itemGone(2, 1))
    const other = f.service()
    await other.state({ databaseId: 'disk-2', epoch: 1, issued: 0, confirmed: 0 })
    await other.batch(2, [itemOf(1, 1, 2)])

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await testItems(f.store, f.machineId)).toEqual([{ key: 1, v: 2, epoch: 2 }])
  })

  it('checks freshness after taking the write lock, even when the parked list is already read', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, itemOf(2, 1, 1))
    const transact = f.store.transact.bind(f.store)
    let beforeLock = true
    vi.spyOn(f.store, 'transact').mockImplementation(async <T>(run: () => T | Promise<T>) => {
      if (beforeLock) {
        beforeLock = false
        await f.service().batch(1, [itemOf(3, 1, 2)])
      }
      return await transact(run)
    })

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
  })

  it('rolls a value receipt back with the failed value write, leaving it replayable', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    const mark = f.store.machineReports.markValuesApplied.bind(f.store.machineReports)
    const broken = vi
      .spyOn(f.store.machineReports, 'markValuesApplied')
      .mockImplementation(async (...args) => {
        await mark(...args)
        throw new Error('the transaction failed after writing its receipt')
      })
    await p.batch(1, [itemOf(2, 1, 1)])
    broken.mockRestore()
    expect(await plainItems(f)).toEqual([{ key: 1, v: 0 }])

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 1, failed: 0, dropped: 0 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 1 }])
  })

  it('protects every key in an applyMany run and keeps the remaining parked keys owed', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    await p.batch(1, [many(1, 1), many(2, 99), many(3, 3)])
    await f.service().batch(1, [many(4, 1), many(5, 1)])
    f.boom = false

    expect(await p.svc.reapplyParked(MANY.kind)).toEqual({ applied: 2, failed: 0, dropped: 1 })
    expect(f.log.slice(-2)).toEqual(['many 99 @2/1', 'many 3 @3/1'])
  })

  it('records an applyMany run with a constant statement count, including duplicate keys', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    for (const [from, count] of [
      [1, 2],
      [3, 256],
    ] as const) {
      const { statements, result } = await countRoundTrips(f.store, () =>
        p.batch(
          1,
          Array.from({ length: count }, (_, i) => many(from + i, Math.floor(i / 2))),
        ),
      )
      expect(result).toMatchObject({ through: from + count - 1, refused: [] })
      // One heads read, the saved-through write, and one upsert for all distinct value keys.
      expect(statements).toBe(3)
    }
    expect(
      await f.store.machineReports.valueAppliedAtOrAfter(f.machineId, MANY.kind, '127', 1, 258),
    ).toBe(true)
  })

  it('still replays an owed event after newer reports and a new epoch', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    await p.batch(1, [{ seq: 1, kind: BOOM.kind, body: { n: 1 } }, ...notes(2)])
    await f.service().state({ databaseId: 'disk-2', epoch: 1, issued: 0, confirmed: 0 })
    f.boom = false

    expect(await p.svc.reapplyParked(BOOM.kind)).toEqual({ applied: 1, failed: 0, dropped: 0 })
    expect(await f.witnessed()).toEqual([2, 1])
  })

  it('drops legacy parked values and restates current values once when upgrading to receipts', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 0)])
    await parkItem(f, p, 1, itemOf(2, 1, 1))
    await p.batch(1, [itemOf(3, 1, 2)])
    // As the migration leaves an existing machine: only its saved-through boundary is known.
    await f.store.transact(async () => {
      await f.store.machineReports.clearValuesApplied(f.machineId)
      await f.store.machineReports.markValuesApplied(f.machineId, '', 1, [{ key: '', seq: 3 }])
    })

    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 1, issued: 3, confirmed: 3 }),
    ).toMatchObject({ epoch: 2, through: 0 })
    await p.batch(2, [itemOf(1, 1, 2), restatedOf(2)])
    expect(
      await p.state({ databaseId: 'disk-1', epoch: 2, issued: 2, confirmed: 2 }),
    ).toMatchObject({ epoch: 2, through: 2 })
    expect(await testItems(f.store, f.machineId)).toEqual([{ key: 1, v: 2, epoch: 2 }])
  })

  it('keeps legacy event reports owed across the value-receipt upgrade', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    await p.batch(1, [{ seq: 1, kind: BOOM.kind, body: { n: 1 } }, ...notes(2)])
    await f.store.transact(() =>
      f.store.machineReports.markValuesApplied(f.machineId, '', 1, [{ key: '', seq: 2 }]),
    )
    f.boom = false

    expect(await p.svc.reapplyParked(BOOM.kind)).toEqual({ applied: 1, failed: 0, dropped: 0 })
    expect(await f.witnessed()).toEqual([2, 1])
  })

  it('does not reapply an event that another process removed after the parked list was read', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    await p.batch(1, [{ seq: 1, kind: BOOM.kind, body: { n: 1 } }])
    f.boom = false
    const transact = f.store.transact.bind(f.store)
    let beforeLock = true
    vi.spyOn(f.store, 'transact').mockImplementation(async <T>(run: () => T | Promise<T>) => {
      if (beforeLock) {
        beforeLock = false
        expect(await f.service().svc.reapplyParked(BOOM.kind)).toEqual({
          applied: 1,
          failed: 0,
          dropped: 0,
        })
      }
      return await transact(run)
    })

    expect(await p.svc.reapplyParked(BOOM.kind)).toEqual({ applied: 0, failed: 0, dropped: 1 })
    expect(await f.witnessed()).toEqual([1])
  })
})

describe('removals (POD-8012)', () => {
  it("runs the kind's remove once for a removal; the key is gone (1)", async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    expect(await p.batch(1, [itemOf(1, 1, 1), itemOf(2, 2, 1)])).toMatchObject({ through: 2 })
    expect(await p.batch(1, [itemGone(3, 1)])).toMatchObject({ through: 3, refused: [] })
    expect(f.calls.remove).toBe(1)
    expect(await plainItems(f)).toEqual([{ key: 2, v: 1 }])
  })

  it('applies set, remove, set of one key and remove, set, remove of another in number order (2)', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 2, 0)])
    // Out of order on the wire: the server applies by number.
    expect(
      await p.batch(1, [
        itemOf(7, 2, 3),
        itemGone(8, 2),
        itemOf(2, 1, 1),
        itemGone(3, 1),
        itemOf(4, 1, 2),
        itemGone(5, 2),
      ]),
    ).toMatchObject({ through: 8, refused: [] })
    expect(await plainItems(f)).toEqual([{ key: 1, v: 2 }])
  })

  it('a removal of a kind without removal is refused invalid; so is a mark of an event kind or with a body (8)', async () => {
    const f = await bare()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    expect(
      await p.batch(1, [
        { seq: 1, kind: NOTE.kind, body: { n: 1 }, removed: true },
        { seq: 2, kind: NOTE.kind, restated: true },
        ...notes(3),
      ]),
    ).toEqual({
      type: 'machineReportsSaved',
      epoch: 1,
      through: 3,
      refused: [
        { seq: 1, reason: 'invalid' },
        { seq: 2, reason: 'invalid' },
      ],
    })
    expect(await f.witnessed()).toEqual([3])
    const g = await marked()
    const q = g.service()
    await q.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    expect(
      await q.batch(1, [
        { seq: 1, kind: TEST_ITEM.kind, body: { key: 1 }, restated: true },
        { seq: 2, kind: TEST_ITEM.kind, body: { nokey: 1 }, removed: true },
        { seq: 3, kind: TEST_ITEM.kind, restated: true, removed: true },
      ]),
    ).toMatchObject({
      through: 3,
      refused: [
        { seq: 1, reason: 'invalid' },
        { seq: 2, reason: 'invalid' },
        { seq: 3, reason: 'invalid' },
      ],
    })
    expect(g.calls).toEqual({ apply: 0, remove: 0, restated: 0 })
  })

  it('the registry refuses a kind with removal and no remove, and the members a kind does not fit (8)', () => {
    const noRemove = { kind: TEST_ITEM, subject: 'machine', apply: async () => {} }
    expect(() => defineReportKind(noRemove as never)).toThrow(/declares a removal/)
    expect(() => createReportKindRegistry([noRemove as never])).toThrow(/declares a removal/)
    expect(() =>
      defineReportKind({
        kind: NOTE,
        subject: 'machine',
        apply: async () => {},
        remove: async () => {},
      } as never),
    ).toThrow(/declares no removal/)
    expect(() => defineReportKind({ kind: NOTE, subject: 'machine' } as never)).toThrow(
      /exactly one of apply and applyMany/,
    )
    expect(() =>
      defineReportKind({ kind: NOTE, subject: 'machine', applyMany: async () => {} } as never),
    ).toThrow(/only a value kind has applyMany/)
    expect(() =>
      defineReportKind({
        kind: NOTE,
        subject: 'machine',
        apply: async () => {},
        restated: async () => {},
      } as never),
    ).toThrow(/only a value kind has restated/)
    expect(() =>
      defineReportKind({
        kind: MANY,
        subject: 'machine',
        apply: async () => {},
        remove: async () => {},
      }),
    ).toThrow(/declares its key/)
    expect(() =>
      defineReportKind({ kind: NOTE, subject: 'machine', key: () => 'key', apply: async () => {} }),
    ).toThrow(/only a value kind has a key/)
  })
})

describe('runs given to applyMany (POD-8012)', () => {
  it('gets consecutive reports of its kind together and in order; a removal, a mark or another kind ends a run (7)', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    expect(
      await p.batch(1, [
        many(3),
        many(1),
        many(2),
        manyGone(4),
        many(5),
        many(6),
        restatedOf(7, MANY.kind),
        many(8),
        ...notes(9),
        many(10),
      ]),
    ).toMatchObject({ through: 10, refused: [] })
    // The mark of a kind without `restated` is saved and ignored.
    expect(f.log).toEqual([
      'many 1,2,3 @3/1',
      'remove 4',
      'many 5,6 @6/1',
      'many 8 @8/1',
      'note 9',
      'many 10 @10/1',
    ])
    expect(p.svc.counters().kinds[MANY.kind]).toMatchObject({ applied: 9 })
  })

  it('parks a whole run when applyMany throws, and applies the rest of the batch (7)', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    f.boom = true
    expect(await p.batch(1, [many(1), many(2, 99), many(3), ...notes(4), many(5)])).toMatchObject({
      through: 5,
      refused: [],
    })
    // The batch's transaction, then each unit in its own: the run fails again and is parked.
    expect(f.log).toEqual(['many 1,99,3 @3/1', 'many 1,99,3 @3/1', 'note 4', 'many 5 @5/1'])
    const parked = (await p.svc.parked()).filter((row) => row.kind === MANY.kind)
    expect(parked.map((row) => [row.seq, JSON.parse(row.body)])).toEqual([
      [1, { n: 1 }],
      [2, { n: 99 }],
      [3, { n: 3 }],
    ])
    expect(p.svc.counters().kinds[MANY.kind]).toMatchObject({ parked: 3, applied: 1 })
    // Fixed: each parked report is applied again, as a run of one.
    f.boom = false
    expect(await p.svc.reapplyParked(MANY.kind)).toEqual({ applied: 3, failed: 0, dropped: 0 })
    expect(f.log.slice(-3)).toEqual(['many 1 @1/1', 'many 99 @2/1', 'many 3 @3/1'])
  })

  it('parks a removal and a mark with their marks, and applies them again as such', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    await p.batch(1, [itemOf(1, 1, 1), itemOf(2, 2, 1)])
    const remove = vi.spyOn(f.store.machineReports, 'unpark').mockRejectedValueOnce(new Error('x'))
    // The removal's unpark fails twice (batch, then alone); the mark after it is saved.
    remove.mockRejectedValueOnce(new Error('x'))
    expect(await p.batch(1, [itemGone(3, 1), restatedOf(4)])).toMatchObject({ through: 4 })
    remove.mockRestore()
    const parked = (await p.svc.parked()).filter((row) => row.kind === TEST_ITEM.kind)
    expect(parked.map((row) => [row.seq, JSON.parse(row.body)])).toEqual([
      [3, { $mark: 'removed', body: { key: 1 } }],
    ])
    // The mark ran in the fallback; key 1 was written in this epoch, so it stays for now.
    expect(await plainItems(f)).toEqual([
      { key: 1, v: 1 },
      { key: 2, v: 1 },
    ])
    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({
      applied: 1,
      failed: 0,
      dropped: 0,
    })
    expect(await plainItems(f)).toEqual([{ key: 2, v: 1 }])
  })
})

describe('the restated mark (POD-8012)', () => {
  const causes = [
    'first handshake',
    'other database',
    'daemon restored from a backup',
    'server restored from a backup',
  ] as const
  for (const cause of causes) {
    it(`after a new epoch (${cause}), the values again and the mark leave exactly the daemon's set (5)`, async () => {
      const f = await marked()
      const p = f.service()
      if (cause === 'first handshake') {
        // Rows of a history this server no longer holds a record of.
        await seedTestItem(f.store, f.machineId, { key: 2, v: 1, epoch: 0 })
        await seedTestItem(f.store, f.machineId, { key: 3, v: 1, epoch: 0 })
      } else {
        await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
        await p.batch(1, [itemOf(1, 1, 1), itemOf(2, 2, 1), itemOf(3, 3, 1)])
      }
      const stated = {
        'first handshake': { databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 },
        'other database': { databaseId: 'disk-2', epoch: 0, issued: 0, confirmed: 0 },
        'daemon restored from a backup': {
          databaseId: 'disk-1',
          epoch: 1,
          issued: 1,
          confirmed: 1,
        },
        'server restored from a backup': {
          databaseId: 'disk-1',
          epoch: 1,
          issued: 9,
          confirmed: 9,
        },
      }[cause]
      const resumed = await p.state(stated)
      expect(resumed.through).toBe(0)
      const epoch = resumed.epoch
      expect(await p.batch(epoch, [itemOf(1, 1, 9), itemOf(2, 4, 1), restatedOf(3)])).toMatchObject(
        { through: 3, refused: [] },
      )
      expect(f.calls.restated).toBe(1)
      expect(await testItems(f.store, f.machineId)).toEqual([
        { key: 1, v: 9, epoch },
        { key: 4, v: 1, epoch },
      ])
    })
  }

  it('a repeated batch runs remove, applyMany and restated once each, also through another process (4)', async () => {
    const f = await marked()
    const one = f.service()
    await one.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const batch = [itemOf(1, 1, 1), many(2), many(3), manyGone(4), itemGone(5, 1), restatedOf(6)]
    expect(await one.batch(1, batch)).toMatchObject({ through: 6, refused: [] })
    // The confirmation was lost: the same batch to the same process, then to another.
    expect(await one.batch(1, batch)).toMatchObject({ through: 6, refused: [] })
    const two = f.service()
    await two.state({ databaseId: 'disk-1', epoch: 1, issued: 6, confirmed: 0 })
    expect(await two.batch(1, batch)).toMatchObject({ through: 6, refused: [] })
    expect(f.calls).toEqual({ apply: 1, remove: 1, restated: 1 })
    expect(f.log).toEqual(['many 2,3 @3/1', 'remove 4'])
    expect(two.svc.counters().kinds[TEST_ITEM.kind]).toMatchObject({ applied: 0, repeated: 3 })
  })

  it('a parked mark is not applied again in a later epoch', async () => {
    const f = await marked()
    const p = f.service()
    await p.state({ databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 })
    const unpark = vi.spyOn(f.store.machineReports, 'unpark')
    await p.batch(1, [itemOf(1, 1, 1)])
    await seedTestItem(f.store, f.machineId, { key: 7, v: 1, epoch: 0 })
    unpark.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x'))
    expect(await p.batch(1, [restatedOf(2)])).toMatchObject({ through: 2 })
    unpark.mockRestore()
    expect(
      (await p.svc.parked())
        .filter((row) => row.kind === TEST_ITEM.kind)
        .map((row) => JSON.parse(row.body)),
    ).toEqual([{ $mark: 'restated' }])
    await p.state({ databaseId: 'disk-2', epoch: 1, issued: 0, confirmed: 0 })
    expect(await p.svc.reapplyParked(TEST_ITEM.kind)).toEqual({
      applied: 0,
      failed: 0,
      dropped: 1,
    })
    // The row of epoch 0 is still there: the old mark dropped nothing in the new epoch.
    expect((await plainItems(f)).map((row) => row.key)).toEqual([1, 7])
  })
})
