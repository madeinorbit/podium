/**
 * Machine reports with removal across two server processes on one database (POD-8012, both
 * store engines): a removal and a restated mark saved through one process are read from the
 * other. Each process runs the report mechanism with the test kind `test.item`
 * (`test-support/machine-report-items.ts`), whose rows are stamped with the report epoch.
 */
import { expect, test } from 'bun:test'
import type { MachineReportItem } from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreMachineReportsOp } from './test-support/core-test-machine-reports'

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
