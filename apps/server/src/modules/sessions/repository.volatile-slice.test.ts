import { asMachineId, asSessionId, firstAdminMemberId, type MachineId } from '@podium/model'
import { Ledger } from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openTestStore } from '../../test-support/open-test-store'
import { logStoreRecords } from '../../test-support/record-writer'
import { SessionRepository } from './repository'
import { Session } from './session'

const MACHINE = asMachineId('slice-machine')

/**
 * The timers the repository's slice scheduling uses, faked once its store is open. Not
 * `setImmediate`: a Postgres store's I/O resolves through it (POD-6994).
 */
const FAKED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const

function makeSession(index: number): Session {
  return new Session({
    ownerUserId: firstAdminMemberId(),
    sessionId: asSessionId(`slice-${index}`),
    durableLabel: `podium-slice-${index}`,
    agentKind: 'claude-code',
    cwd: `/work/${index}`,
    title: `title-${index}`,
    origin: { kind: 'spawn' },
    createdAt: '2026-08-18T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    machineId: MACHINE,
    toDaemon: vi.fn(),
  })
}

const stores: Awaited<ReturnType<typeof openTestStore>>[] = []

async function fixture(count: number) {
  const store = await openTestStore(':memory:')
  stores.push(store)
  const rows = Array.from({ length: count }, (_, index) => makeSession(index))
  const sessions = new Map(rows.map((session) => [session.sessionId, session]))
  const writer = testLedgerWriter(
    new Ledger({
      repo: store.sync,
      records: await logStoreRecords(store),
      now: () => Date.now(),
      transact: (fn) => store.transact(fn),
    }),
  )
  const commit = vi.fn(writer.commit)
  // A session with no row yet is inserted (POD-8153); one with a row gets its changed columns.
  const realInsert = store.sessions.insertSession.bind(store.sessions)
  const inserts = vi.spyOn(store.sessions, 'insertSession')
  const runScheduledBroadcast = vi.fn()
  const repo = new SessionRepository({
    sessions,
    store,
    writers: ((ledger) => ({ live: ledger, boot: ledger }))({ commit }),
    view: {},
    now: () => Date.now(),
    runScheduledBroadcast,
    broadcastSessions: vi.fn(),
    flushBroadcasts: vi.fn(),
    listSessions: vi.fn(async () => []),
  } as never)
  return { repo, rows, sessions, store, commit, inserts, realInsert, runScheduledBroadcast }
}

afterEach(() => {
  vi.useRealTimers()
  for (const store of stores.splice(0)) store.close()
  vi.restoreAllMocks()
})

describe('SessionRepository volatile capture slices [POD-2322]', () => {
  it('drains at most 32 candidates and reports deterministic progress', async () => {
    const { repo, rows, inserts } = await fixture(40)
    vi.useFakeTimers({ toFake: [...FAKED] })
    for (const row of rows) repo.markVolatileSessionDirty(row.sessionId)

    const first = await repo.drainVolatileCaptureSlice()
    expect(first.changes).toHaveLength(32)
    expect(first.remaining).toBe(8)
    expect(inserts).toHaveBeenCalledTimes(32)

    const second = await repo.drainVolatileCaptureSlice()
    expect(second.changes).toHaveLength(8)
    expect(second.remaining).toBe(0)
    expect(inserts).toHaveBeenCalledTimes(40)
  })

  it('stops on the CPU budget only between complete candidates', async () => {
    const { repo, rows, inserts } = await fixture(5)
    vi.useFakeTimers({ toFake: [...FAKED] })
    for (const row of rows) repo.markVolatileSessionDirty(row.sessionId)
    const ticks = [0, 5, 10]

    const result = await repo.drainVolatileCaptureSlice({
      maxItems: 32,
      maxCpuMs: 8,
      now: () => ticks.shift() ?? 10,
    })

    expect(inserts).toHaveBeenCalledTimes(2)
    expect(result.remaining).toBe(3)
  })

  it('keeps a same-slice mutation pending and persists its newest value next', async () => {
    const { repo, rows, store, inserts, realInsert } = await fixture(1)
    vi.useFakeTimers({ toFake: [...FAKED] })
    const row = rows[0]!
    const first = asMachineId('first-target')
    const latest = asMachineId('latest-target')
    // The field is read-only for session code (POD-8153); this stands in for a write's install.
    const writable = row as { handoffTargetMachineId: MachineId | undefined }
    writable.handoffTargetMachineId = first
    inserts.mockImplementationOnce(async (scope, value) => {
      await realInsert(scope, value)
      writable.handoffTargetMachineId = latest
      repo.markVolatileSessionDirty(row.sessionId)
    })
    repo.markVolatileSessionDirty(row.sessionId)

    expect((await repo.drainVolatileCaptureSlice()).remaining).toBe(1)
    expect((await store.sessions.getSession(row.sessionId))?.handoffTargetMachineId).toBe(first)
    expect(row.handoffTargetMachineId).toBe(latest)
    expect((await repo.drainVolatileCaptureSlice()).remaining).toBe(0)
    expect((await store.sessions.getSession(row.sessionId))?.handoffTargetMachineId).toBe(latest)
  })

  it('keeps a failed slice pending and schedules the existing retry', async () => {
    const { repo, rows, commit, runScheduledBroadcast } = await fixture(2)
    vi.useFakeTimers({ toFake: [...FAKED] })
    for (const row of rows) repo.markVolatileSessionDirty(row.sessionId)
    // Enter the state the production timer has just before it drains: the
    // initial zero-delay handle is cleared, so a failure can arm the retry.
    vi.advanceTimersByTime(0)
    runScheduledBroadcast.mockClear()
    commit.mockImplementationOnce(() => {
      throw new Error('ledger unavailable')
    })

    await expect(repo.drainVolatileCaptureSlice()).rejects.toThrow('ledger unavailable')
    expect(repo.hasPendingVolatile()).toBe(true)
    vi.advanceTimersByTime(999)
    expect(runScheduledBroadcast).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(runScheduledBroadcast).toHaveBeenCalledTimes(1)
  })

  it('the synchronous barrier drains the complete backlog', async () => {
    const { repo, rows, inserts } = await fixture(100)
    vi.useFakeTimers({ toFake: [...FAKED] })
    for (const row of rows) repo.markVolatileSessionDirty(row.sessionId)

    const changes = await repo.flushVolatileSessionCaptures()

    expect(changes).toHaveLength(100)
    expect(inserts).toHaveBeenCalledTimes(100)
    expect(repo.hasPendingVolatile()).toBe(false)
  })
})
