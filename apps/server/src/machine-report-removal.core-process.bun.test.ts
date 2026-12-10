/**
 * Machine reports with removal across two server processes on one database (POD-8012, both
 * store engines): a removal and a restated mark saved through one process are read from the
 * other. Each process runs the report mechanism with the test kind `test.item`
 * (`test-support/machine-report-items.ts`), whose rows are stamped with the report epoch.
 */
import { expect, test } from 'bun:test'
import type { MachineReportItem } from '@podium/protocol/daemon'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreMachineReportsOp } from './test-support/core-test-machine-reports'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'

const MACHINE = 'core-test-report-machine'
const item = (seq: number, key: number, v: number): MachineReportItem => ({
  seq,
  kind: 'test.item',
  body: { key, v },
})

test.each([
  'sqlite',
  'pg',
] as const)('%s: a removal and a restated mark saved through one process are read from the other', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const other = cluster.size - 1
    expect(other).toBeGreaterThan(0)
    type Op = CoreMachineReportsOp extends infer O
      ? O extends { machineId: string }
        ? Omit<O, 'machineId'>
        : never
      : never
    const run = (index: number, op: Op) =>
      cluster.machineReports(index, { machineId: MACHINE, ...op } as CoreMachineReportsOp)

    expect(
      await run(0, { op: 'state', databaseId: 'disk-1', epoch: 0, issued: 0, confirmed: 0 }),
    ).toMatchObject({ type: 'machineReportsResume', epoch: 1, through: 0 })
    expect(
      await run(0, { op: 'batch', epoch: 1, items: [item(1, 1, 1), item(2, 2, 1), item(3, 3, 1)] }),
    ).toMatchObject({ type: 'machineReportsSaved', through: 3, refused: [] })
    expect(await run(other, { op: 'items' })).toEqual([
      { key: 1, v: 1, epoch: 1 },
      { key: 2, v: 1, epoch: 1 },
      { key: 3, v: 1, epoch: 1 },
    ])

    // The daemon reconnects to the other process and reports that key 2 is gone.
    expect(
      await run(other, { op: 'state', databaseId: 'disk-1', epoch: 1, issued: 4, confirmed: 3 }),
    ).toMatchObject({ epoch: 1, through: 3 })
    expect(
      await run(other, {
        op: 'batch',
        epoch: 1,
        items: [{ seq: 4, kind: 'test.item', body: { key: 2 }, removed: true }],
      }),
    ).toMatchObject({ type: 'machineReportsSaved', through: 4, refused: [] })
    expect(await run(0, { op: 'items' })).toEqual([
      { key: 1, v: 1, epoch: 1 },
      { key: 3, v: 1, epoch: 1 },
    ])

    // A new disk, through process 0: the daemon holds key 1 only; it reports it again, then the
    // mark, and the other process reads exactly that set.
    expect(
      await run(0, { op: 'state', databaseId: 'disk-2', epoch: 0, issued: 0, confirmed: 0 }),
    ).toMatchObject({ epoch: 2, through: 0 })
    expect(
      await run(0, {
        op: 'batch',
        epoch: 2,
        items: [item(1, 1, 5), { seq: 2, kind: 'test.item', restated: true }],
      }),
    ).toMatchObject({ type: 'machineReportsSaved', through: 2, refused: [] })
    expect(await run(other, { op: 'items' })).toEqual([{ key: 1, v: 5, epoch: 2 }])
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: found conversations and diagnostics survive another process, removal, and a cold index epoch', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  const holder = cluster.size - 1
  const first = await cluster.enrollDaemon(0)
  const second = await cluster.enrollDaemon(0)
  const one = await cluster.connectDaemon(holder, first, [CAP_MACHINE_REPORTS_V1])
  const two = await cluster.connectDaemon(holder, second, [CAP_MACHINE_REPORTS_V1])
  try {
    const reports = daemonReportHistory('found-disk-1')
    const otherReports = daemonReportHistory('found-disk-2')
    await reports.attach(socketReportLink(one))
    await otherReports.attach(socketReportLink(two))
    const value = (id: string) => ({
      kind: 'foundConversation',
      body: { id, agentKind: 'codex', providerId: 'codex-jsonl' },
    })
    const warning = (message: string) => ({ severity: 'warning', message })
    expect(
      await reports.send([
        value('stay'),
        value('gone'),
        value('stale'),
        { kind: 'conversationScanDiagnostics', body: { diagnostics: [warning('first machine')] } },
      ]),
    ).toMatchObject({ refused: [] })
    expect(
      await otherReports.send([
        value('other-machine'),
        { kind: 'conversationScanDiagnostics', body: { diagnostics: [warning('second machine')] } },
      ]),
    ).toMatchObject({ refused: [] })
    const rows = async () =>
      (await cluster.machineReports(0, { op: 'foundRows', machineId: first.machineId })) as {
        id: string
      }[]
    const diagnostics = (machineId: string) =>
      cluster.machineReports(0, { op: 'scanDiagnostics', machineId })
    expect((await rows()).map((r) => r.id).sort()).toEqual([
      'gone',
      'other-machine',
      'stale',
      'stay',
    ])
    expect(await diagnostics(first.machineId)).toEqual([warning('first machine')])
    expect(await diagnostics(second.machineId)).toEqual([warning('second machine')])
    expect(
      await reports.send([{ kind: 'foundConversation', body: { id: 'gone' }, removed: true }]),
    ).toMatchObject({ refused: [] })
    expect((await rows()).map((r) => r.id)).not.toContain('gone')

    const cold = daemonReportHistory('new-disk-history')
    expect(await cold.attach(socketReportLink(one))).toMatchObject({ epoch: 2 })
    expect(
      await cold.send([
        value('stay'),
        value('new'),
        { kind: 'foundConversation', restated: true },
        { kind: 'conversationScanDiagnostics', body: { diagnostics: [] } },
      ]),
    ).toMatchObject({ refused: [] })
    expect((await rows()).map((r) => r.id).sort()).toEqual(['new', 'other-machine', 'stay'])
    expect(await diagnostics(first.machineId)).toEqual([])
    expect(await diagnostics(second.machineId)).toEqual([warning('second machine')])
  } finally {
    one.terminate()
    two.terminate()
    await cluster.close()
  }
}, 120_000)
