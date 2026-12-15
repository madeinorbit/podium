import { addSink, createRingBufferSink, useHostedLogging } from '@podium/logger'
import { asMachineId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { feedTestPlumbing } from '../gateway/feed-test-plumbing'
import { OrderedClientSend, OrderedSendBudget } from '../gateway/ordered-client-send'
import { createJobKinds, NO_PAYLOAD } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import { ProcessRuntimeHealth, RuntimeCounters, runtimeCounters } from '../runtime-health'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { fleetDb } from './executor/sync-drizzle'
import { jobDatabaseNow } from './job-clock'
import { wakeUpPollOf } from './wake-up-reads'
import { WakeUpHub } from './workspace-wake-up'

const opened: Array<{ close(): void | Promise<void> }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const resource of opened.splice(0).reverse()) await resource.close()
})

async function stores() {
  const [a, b] = await openWorkspaceStores(['ws_health_a', 'ws_health_b'], { path: ':memory:' })
  opened.push(a)
  return [a, b] as const
}

async function command(store: SessionStore, kind: string, ageMs: number, machine = 'offline') {
  await store.transact(async () => {
    await store.machineCommands.insert({
      id: `${kind}-${machine}`,
      machineId: asMachineId(machine),
      seq: 1,
      kind,
      partition: 'health',
      bodyJson: '{}',
      onBehalfOf: null,
      startBy: null,
      runIfJson: null,
      now: Date.now() - ageMs,
    })
  })
}

describe('runtime queue health', () => {
  it.each(['worker', 'identity'] as const)('ages immediate %s jobs per scope', async (lane) => {
    const [a, b] = await stores()
    const database = a.database
    const kind = 'test.immediate'
    await database.jobs.scheduleMany(
      [
        { workspace: a.workspaceId, key: 'old' },
        { workspace: a.workspaceId, key: 'recent' },
        { workspace: a.workspaceId, key: 'seed' },
        { workspace: b.workspaceId, key: 'outside' },
      ].map((row) => ({ ...row, lane, kind, dueAt: 0, payloadJson: null })),
    )
    // A recurring row can have existed for an hour before becoming runnable again.
    // The timestamp-free seed must not hide that known waiting time or invent an age.
    const now = jobDatabaseNow(database.queries.rootDb)
    await database.queries.rootDb.run(sql`
      UPDATE jobs SET
        created_at = CASE WHEN job_key = 'seed' THEN 0 ELSE ${now} - 3600000 END,
        updated_at = CASE
          WHEN job_key = 'seed' THEN 0
          WHEN workspace_id = ${b.workspaceId} THEN ${now} - 600100
          WHEN job_key = 'old' THEN ${now} - 5100
          ELSE ${now} - 100 END
      WHERE kind = ${kind}`)

    const scoped = await countStatements(a, () => database.jobs.lag(lane, [a.workspaceId]))
    expect(scoped.statements).toBe(1)
    const local = scoped.result.find((row) => row.kind === kind)
    expect(local).toEqual({ lane, kind, depth: 3, lagMs: expect.any(Number) })
    expect(local?.lagMs).toBeGreaterThanOrEqual(5000)
    expect(local?.lagMs).toBeLessThan(30_000)
    const all = await countStatements(a, () => database.jobs.lag(lane))
    expect(all.statements).toBe(1)
    expect(all.result.find((row) => row.kind === kind)).toEqual({
      lane,
      kind,
      depth: 4,
      lagMs: expect.any(Number),
    })
    expect(all.result.find((row) => row.kind === kind)?.lagMs).toBeGreaterThanOrEqual(600_000)
    expect(all.result.find((row) => row.kind === kind)?.lagMs).toBeLessThan(630_000)
  })

  it.each(['worker', 'identity'] as const)('handles missing %s job timestamps', async (lane) => {
    const [a] = await stores()
    const database = a.database
    const kind = 'test.seed'
    await database.jobs.schedule({
      workspace: a.workspaceId,
      key: '',
      lane,
      kind,
      dueAt: 0,
      payloadJson: null,
    })
    const now = jobDatabaseNow(database.queries.rootDb)
    await database.queries.rootDb.run(sql`
      UPDATE jobs SET created_at = ${now} - 5100, updated_at = 0 WHERE kind = ${kind}`)
    for (const workspaces of [undefined, [a.workspaceId]]) {
      const row = (await database.jobs.lag(lane, workspaces)).find((row) => row.kind === kind)
      expect(row?.lagMs).toBeGreaterThanOrEqual(5000)
      expect(row?.lagMs).toBeLessThan(30_000)
    }
    await database.queries.rootDb.run(sql`
      UPDATE jobs SET created_at = 0 WHERE kind = ${kind}`)
    for (const workspaces of [undefined, [a.workspaceId]]) {
      expect((await database.jobs.lag(lane, workspaces)).find((row) => row.kind === kind)).toEqual({
        lane,
        kind,
        depth: 1,
        lagMs: 0,
      })
    }
  })

  it('reports at least five seconds of due lag per kind/lane and an offline command age', async () => {
    const [a, b] = await stores()
    const database = a.database
    await database.jobs.schedule({
      workspace: a.workspaceId,
      lane: 'worker',
      kind: 'test.delayed',
      key: '',
      dueAt: Date.now() - 5100,
      payloadJson: null,
    })
    await database.jobs.schedule({
      workspace: b.workspaceId,
      lane: 'identity',
      kind: 'test.other',
      key: '',
      dueAt: Date.now() - 10_000,
      payloadJson: null,
    })
    await command(a, 'test.waiting', 5100)
    await command(b, 'test.unrelated', 10_000)
    const lag = await database.jobs.lag('worker')
    expect(lag.find((row) => row.kind === 'test.delayed')?.lagMs).toBeGreaterThanOrEqual(5000)
    expect(lag.find((row) => row.kind === 'test.delayed')?.depth).toBe(1)
    expect(lag.every((row) => row.lane === 'worker')).toBe(true)
    expect(await database.jobs.lag('identity', [a.workspaceId])).toEqual([])
    expect((await database.jobs.lag('identity', [b.workspaceId]))[0]?.depth).toBe(1)
    const age = await database.runtimeCommandAge([a.workspaceId])
    expect(age).toEqual([
      {
        kind: 'test.waiting',
        oldestUndeliveredAgeMs: expect.any(Number),
        undelivered: 1,
        waitingForOfflineMachine: 1,
      },
    ])
    expect(age[0]?.oldestUndeliveredAgeMs).toBeGreaterThanOrEqual(5000)
    await a.transact(
      async () =>
        await a.machineLinks.hold(
          asMachineId('offline'),
          'holder',
          'unix:/tmp/holder.sock',
          Date.now(),
        ),
    )
    expect((await database.runtimeCommandAge([a.workspaceId]))[0]?.waitingForOfflineMachine).toBe(0)
    const both = await database.runtimeCommandAge([a.workspaceId, b.workspaceId])
    expect(both).toHaveLength(2)
    expect(JSON.stringify({ lag, age, both })).not.toMatch(/ws_health_|offline|holder/)
    const empty = await countStatements(a, () => database.runtimeCommandAge([]))
    expect(empty.statements).toBe(0)
  })

  it('combines held queues once per workspace and excludes finished commands', async () => {
    const [a, b] = await stores()
    await command(a, 'test.shared', 5100, 'common')
    await command(b, 'test.shared', 10_100, 'common')
    await command(a, 'test.shared', 100_000, 'history')
    await command(a, 'test.future', -60_000, 'future')
    await command(b, 'test.unrelated', 100_000)
    await a.transact(async () => {
      await a.machineCommands.endUnsent('test.shared-history', {
        state: 'expired',
        reason: 'start-by-passed',
        now: Date.now(),
      })
      await a.machineLinks.hold(
        asMachineId('common'),
        'holder',
        'unix:/tmp/holder.sock',
        Date.now(),
      )
    })

    const one = await countStatements(a, () =>
      a.database.runtimeCommandAge([a.workspaceId, a.workspaceId]),
    )
    expect(one.statements).toBe(1)
    expect(one.result).toEqual([
      {
        kind: 'test.future',
        oldestUndeliveredAgeMs: 0,
        undelivered: 1,
        waitingForOfflineMachine: 1,
      },
      {
        kind: 'test.shared',
        oldestUndeliveredAgeMs: expect.any(Number),
        undelivered: 1,
        waitingForOfflineMachine: 0,
      },
    ])
    const both = await countStatements(a, () =>
      a.database.runtimeCommandAge([b.workspaceId, a.workspaceId, b.workspaceId]),
    )
    expect(both.statements).toBe(1)
    expect(both.result.map((row) => row.kind)).toEqual([
      'test.future',
      'test.shared',
      'test.unrelated',
    ])
    expect(both.result.find((row) => row.kind === 'test.shared')).toEqual({
      kind: 'test.shared',
      oldestUndeliveredAgeMs: expect.any(Number),
      undelivered: 2,
      waitingForOfflineMachine: 1,
    })
    expect(
      both.result.find((row) => row.kind === 'test.shared')?.oldestUndeliveredAgeMs,
    ).toBeGreaterThanOrEqual(10_000)
  })

  it('keeps lag visible while every execution slot is occupied', async () => {
    const [a] = await stores()
    const kinds = createJobKinds()
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => {
      finish = resolve
    })
    kinds.define({
      kind: 'test.blocked',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        await blocked
        return 'done'
      },
    })
    const runner = new JobRunner({ database: a.database, lane: 'worker', kinds, concurrency: 1 })
    opened.push(runner)
    await a.database.jobs.schedule({
      workspace: a.workspaceId,
      lane: 'worker',
      kind: 'test.blocked',
      key: 'first',
      delayMs: 0,
      payloadJson: null,
    })
    await runner.pollOnce()
    await a.database.jobs.schedule({
      workspace: a.workspaceId,
      lane: 'worker',
      kind: 'test.blocked',
      key: 'second',
      dueAt: Date.now() - 5100,
      payloadJson: null,
    })
    try {
      await runner.pollOnce()
      expect(
        runner.diagnostics().lag.find((row) => row.kind === 'test.blocked')?.lagMs,
      ).toBeGreaterThanOrEqual(5000)
    } finally {
      finish()
      await runner.settled()
    }
  })
})

describe('runtime delivery health', () => {
  it('counts an actual socket delivery healed by the safety poll after a dropped signal', async () => {
    const store = await openTestStore(':memory:')
    opened.push(store)
    const hub = new WakeUpHub({
      transport: {
        kind: 'in-process',
        listen(_receive, ready) {
          ready()
        },
        async send() {},
        async close() {},
      },
      read: async (ids, machines) =>
        await wakeUpPollOf(fleetDb(store.database.queries), ids, machines),
      pollIntervalMs: 0,
    })
    opened.push(hub)
    const writer = await feedTestPlumbing({ store })
    const reader = await feedTestPlumbing({ store, wakeUps: hub })
    const sent: ServerMessage[] = []
    const sink = new OrderedClientSend(
      {
        readyState: 1,
        bufferedAmount: 0,
        send(data) {
          sent.push(JSON.parse(data))
          return data.length
        },
        terminate() {},
      },
      { sendBufferLimitBytes: 1_000_000, lossySendBufferLimitBytes: 1_000_000 },
      new OrderedSendBudget(),
    )
    const peer = {
      id: 'health-peer',
      wireVersion: CLIENT_WIRE_VERSION,
      acceptsDelta: true,
      send: sink.send,
    }
    reader.serving.attach(peer, DEVICE_GRADE_PRINCIPAL, reader.routingPrincipal(peer.id))
    await reader.serving.admissionSettled()
    await hub.poll()
    await reader.serving.logTail().settled()
    await reader.serving.flushPending()
    const before = runtimeCounters.figures().wakeUps
    await testLedgerWriter(writer.ledger).commit(
      writer.ledger.modelOperation({
        write: async () => {},
        rows: () => [
          {
            entity: 'session',
            id: 'health-session',
            op: 'upsert',
            value: { sessionId: 'health-session' },
          },
        ],
      }),
    )
    await writer.authority.settled()
    const rows = await store.sync.changesInRange(0, Number.MAX_SAFE_INTEGER, 1000)
    expect(rows[0]?.eventTime).toBe(1000)
    expect(JSON.stringify(rows)).not.toContain('eventTime')
    expect((await reader.authority.committedAfter(0, 1000)).oldestCommittedAt).toBe(1000)
    expect(sent.filter((message) => message.type === 'feedDelta')).toHaveLength(0)
    await hub.poll()
    await reader.serving.logTail().settled()
    await reader.serving.flushPending()
    expect(sent.filter((message) => message.type === 'feedDelta')).toHaveLength(1)
    expect(runtimeCounters.figures().wakeUps.pollHealedDeliveries).toBe(
      before.pollHealedDeliveries + 1,
    )
    expect(runtimeCounters.figures().wakeUps.latencyMs.count).toBe(before.latencyMs.count + 1)
    expect(runtimeCounters.figures().wakeUps.latencyMs.maxMs).toBeGreaterThanOrEqual(
      Date.now() - 2000,
    )
    await hub.poll()
    await reader.serving.logTail().settled()
    await reader.serving.flushPending()
    expect(runtimeCounters.figures().wakeUps.pollHealedDeliveries).toBe(
      before.pollHealedDeliveries + 1,
    )
    reader.serving.detach(peer.id)
    sink.dispose()
  })
})

describe('runtime process health', () => {
  it('keeps the complete runtime summary through hosted sink scrubbing, once per minute', async () => {
    let now = 0
    const health = new ProcessRuntimeHealth({
      live: () => ({ liveWorkspaces: 2, sessionsInMemory: 3 }),
      jobLag: async () => [{ kind: 'test.delayed', lane: 'worker', lagMs: 5000, depth: 1 }],
      commandAge: async () => [
        {
          kind: 'test.waiting',
          oldestUndeliveredAgeMs: 5000,
          undelivered: 1,
          waitingForOfflineMachine: 1,
        },
      ],
      now: () => now,
      counters: new RuntimeCounters(),
    })
    opened.push(health)
    const ring = createRingBufferSink({ capacity: 8 })
    const removeSink = addSink(ring)
    const releaseHosted = useHostedLogging()
    try {
      const snapshot = await health.snapshot()
      now = 60_000
      await Promise.all([health.summary(snapshot), health.summary(snapshot)])
      const records = () =>
        ring
          .snapshot()
          .filter((record) => record.ns === 'server:runtime' && record.msg === 'runtime health')
      expect(records()).toHaveLength(1)
      expect(records()[0]?.process).toEqual({ load: snapshot.load })
      expect(records()[0]?.runtime).toEqual(snapshot.runtime)
      now += 59_999
      await health.summary(snapshot)
      expect(records()).toHaveLength(1)
      now += 1
      await health.summary(snapshot)
      expect(records()).toHaveLength(2)
    } finally {
      releaseHosted()
      removeSink()
    }
  })

  it('keeps reason counters and a bounded latency distribution without retaining ids', () => {
    const counters = new RuntimeCounters()
    counters.holderRefused('holder_not_answering')
    counters.holderTakenOver('gone')
    counters.pipeCall(25, 'busy')
    counters.pipeCall(50, 'timeout')
    counters.delivered(1000, true, 6000)
    expect(counters.figures()).toMatchObject({
      holderChecks: { refusals: { holder_not_answering: 1 }, takeovers: { gone: 1 } },
      pipe: { latencyMs: { count: 2, totalMs: 75, maxMs: 50, p99Ms: 50 }, busy: 1, timeouts: 1 },
      wakeUps: { latencyMs: { count: 1, maxMs: 5000 }, pollHealedDeliveries: 1 },
    })
  })

  it('provides all four load inputs, samples CPU without a timer and marks unavailable queue reads', async () => {
    let now = 100_000
    let cpu = 0
    const health = new ProcessRuntimeHealth({
      live: () => ({ liveWorkspaces: 2, sessionsInMemory: 3 }),
      jobLag: async () => [],
      commandAge: async () => {
        throw new Error('database away')
      },
      now: () => now,
      cpuUsage: () => ({ user: cpu, system: 0 }),
    })
    opened.push(health)
    now += 60_000
    cpu += 1_500_000
    const snapshot = await health.snapshot()
    expect(snapshot.load).toMatchObject({
      liveWorkspaces: 2,
      sessionsInMemory: 3,
      busyMsLastMinute: expect.any(Number),
      eventLoopDelayP99Ms: expect.any(Number),
      score: expect.any(Number),
    })
    expect(snapshot.load.busyMsLastMinute).toBeGreaterThan(1400)
    expect(snapshot.runtime.readErrors).toEqual({ jobLag: false, machineCommands: true })
  })
})
