/** Saved quota reads, custody and report transactions, on either store engine. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentQuotaWire,
  asMachineId,
  asUserId,
  firstAdminMemberId,
  machineAccessRowId,
} from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localRefreshOf } from './modules/local-refresh'
import { AccountQuotaTopic } from './modules/quota-history/quota-topic'
import { QuotaReports } from './modules/quota-history/reports'
import { SessionRegistry } from './relay'
import { memberFacts } from './store/fixtures/test-support'
import { serverRecordBuilders } from './sync/record-builders'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'

const AT = '2026-12-10T00:00:00.000Z'
const agent = (percent = 20): AgentQuotaWire => ({
  agent: 'codex',
  status: 'ok',
  account: { email: 'person@example.com' },
  fetchedAt: AT,
  windows: [
    {
      key: 'weekly',
      label: 'Weekly',
      usedPercent: percent,
      resetsAt: '2026-12-17T00:00:00.000Z',
      windowMinutes: 10080,
    },
  ],
})
const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0).reverse()) await close()
})

async function regWithTwoDaemons(path = ':memory:') {
  const store = await openTestStore(path)
  for (const id of ['m1', 'm2'])
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: id,
      ownerUserId: firstAdminMemberId(),
    })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  closers.push(async () => {
    await reg.dispose()
    await store.close()
  })
  const m1Out: ControlMessage[] = [],
    m2Out: ControlMessage[] = []
  await reg.gateway.attachDaemon('m1', (msg) => m1Out.push(msg), [CAP_MACHINE_QUERIES_V1])
  await reg.gateway.attachDaemon('m2', (msg) => m2Out.push(msg), [CAP_MACHINE_QUERIES_V1])
  return { reg, store, m1Out, m2Out }
}

it('serves offline readings with their report age, and reads never fold again', async () => {
  const f = await regWithTwoDaemons()
  await reportToServer(f.reg, 'm1', 'machineQuota', { agents: [agent()], sampledAt: AT })
  f.reg.gateway.detachDaemon('m1')
  f.m1Out.length = 0
  f.m2Out.length = 0
  const record = vi.spyOn(f.store.quotaHistory, 'record')
  const reports = new QuotaReports(f.store)
  const value = await reports.forUser(firstAdminMemberId())
  expect(value).toEqual([
    expect.objectContaining({ machineId: 'm1', agents: [agent()], reportedAt: expect.any(String) }),
  ])
  expect(Date.parse(value[0]!.reportedAt!)).toBeGreaterThan(0)
  expect((await f.store.quotaHistory.list(0, Date.parse(AT)))[0]?.sampleCount).toBe(1)
  expect(record).not.toHaveBeenCalled()
  expect(f.m1Out).toEqual([])
  expect(f.m2Out).toEqual([])
})

it('a repeated batch folds once and stores its reading in the same transaction', async () => {
  const f = await regWithTwoDaemons()
  const body = { agents: [agent()], sampledAt: AT }
  await f.reg.machineReports.onState(asMachineId('m1'), {
    type: 'machineReportsState',
    databaseId: 'quota-disk',
    epoch: 0,
    issued: 0,
    confirmed: 0,
    waiting: 0,
  })
  const heads = await f.store.machineReports.heads(asMachineId('m1'), Date.now())
  const batch = {
    type: 'machineReports' as const,
    epoch: heads.epoch,
    items: [{ seq: 1, kind: 'machineQuota', body }],
  }
  await f.reg.machineReports.onBatch(asMachineId('m1'), batch)
  await f.reg.machineReports.onBatch(asMachineId('m1'), batch)
  const before = await f.store.quotaHistory.list(0, Date.parse(AT))
  expect(before[0]?.sampleCount).toBe(1)
  const record = vi
    .spyOn(f.store.quotaHistory, 'record')
    .mockRejectedValue(new Error('ledger unavailable'))
  await f.reg.machineReports.onBatch(asMachineId('m1'), {
    ...batch,
    items: [{ seq: 2, kind: 'machineQuota', body: { ...body, agents: [agent(30)] } }],
  })
  record.mockRestore()
  expect(
    (await f.store.quotaHistory.readings([asMachineId('m1')]))[0]?.agents[0]?.windows[0]
      ?.usedPercent,
  ).toBe(20)
  expect(await f.store.quotaHistory.list(0, Date.parse(AT))).toEqual(before)
  expect(await f.reg.machineReports.parked()).toHaveLength(1)
})

it('a reopened server gives a new holder its saved quota before any machine reconnects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-server-'))
  const path = join(dir, 'server.sqlite')
  const first = await regWithTwoDaemons(path)
  await reportToServer(first.reg, 'm1', 'machineQuota', { agents: [agent()], sampledAt: AT })
  await first.reg.dispose()
  await first.store.close()
  closers.pop()
  const store = await openTestStore(path)
  const publish = vi.fn()
  const topic = new AccountQuotaTopic({
    readQuota: (user) => new QuotaReports(store).forUser(user),
    publish,
  })
  try {
    expect((await topic.snapshot(firstAdminMemberId())).machines[0]?.agents).toEqual([agent()])
    expect(await store.quotaHistory.countAll()).toBe(1)
  } finally {
    topic.dispose()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('custody filters both the first snapshot and publications from saved readings', async () => {
  const f = await regWithTwoDaemons()
  const other = asUserId('another-member')
  await memberFacts(f.store).create(
    { id: other, displayName: 'Another member', role: 'admin', createdAt: AT, disabledAt: null },
    'hash',
  )
  await f.store.machines.setMachineOwner(asMachineId('m2'), other)
  await reportToServer(f.reg, 'm1', 'machineQuota', { agents: [agent()], sampledAt: AT })
  await reportToServer(f.reg, 'm2', 'machineQuota', { agents: [agent(60)], sampledAt: AT })
  const records = serverRecordBuilders()
  const ids = [
    machineAccessRowId(firstAdminMemberId(), asMachineId('m1')),
    machineAccessRowId(other, asMachineId('m1')),
  ]
  const access = await records.build(
    { store: f.store, now: Date.now, effectExecutors: { get: () => undefined } },
    'machineAccess',
    ids,
  )
  expect(access.find((row) => row.id === ids[0])?.value).toHaveProperty('machineQuota.agents')
  expect(access.find((row) => row.id === ids[1])?.value).not.toHaveProperty('machineQuota')
  const publish = vi.fn()
  const topic = new AccountQuotaTopic({
    readQuota: (user) => new QuotaReports(f.store).forUser(user),
    refresh: localRefreshOf(f.store),
    publish,
  })
  try {
    expect((await topic.snapshot(firstAdminMemberId())).machines.map((m) => m.machineId)).toEqual([
      'm1',
    ])
    expect((await topic.snapshot(other)).machines.map((m) => m.machineId)).toEqual(['m2'])
    topic.start(firstAdminMemberId())
    topic.start(other)
    await topic.pass(undefined, ['m2'])
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish.mock.calls[0]?.[0]).toBe(other)
  } finally {
    topic.dispose()
  }
})

it('history events use the authenticated machine for fallback identity and fold as backfill once', async () => {
  const f = await regWithTwoDaemons()
  await reportToServer(f.reg, 'm1', 'machineQuotaHistory', {
    samples: [
      {
        agent: 'codex',
        machineId: 'forged',
        windowKey: 'weekly',
        label: 'Weekly',
        usedPercent: 12,
        resetsAtMs: Date.parse(AT) + 86400000,
        windowMinutes: 10080,
        atMs: Date.parse(AT),
      },
    ],
  })
  const rows = await f.store.quotaHistory.list(0, Date.parse(AT))
  expect(rows).toHaveLength(1)
  expect(rows[0]?.source).toBe('backfill')
  expect(rows[0]?.accountKey).toContain('m1')
  expect(rows[0]?.accountKey).not.toContain('forged')
})

describe('SessionRegistry.memoryBreakdown(roots, machineId)', () => {
  it('routes the breakdown request to the requested machine', async () => {
    const { reg, m1Out, m2Out } = await regWithTwoDaemons()
    const pending = reg.modules.machineQueries
      .ask(MACHINE_QUERY_KINDS.hostMemoryBreakdown, asMachineId('m2'), {})
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(m2Out.some((m) => m.type === 'machineQuery')).toBe(true))
    expect(m2Out.some((m) => m.type === 'machineQuery')).toBe(true)
    expect(m1Out.some((m) => m.type === 'machineQuery')).toBe(false)
    reg.modules.machineQueries.close()
    await pending
  })
})
