/**
 * A VALUE REPORT KIND WITH REMOVAL, FOR TESTS (POD-8012). `test.item` is keyed by a whole number.
 * Its definition stamps each saved row with the report epoch, deletes the row of a removed key,
 * and on the restated mark drops the machine's rows not written in that epoch, as a kind whose
 * values live in another store on the machine would.
 *
 * Its rows are parked-report rows of the kind `test.item-row`, which nothing else writes: the
 * row's `epoch` is the stamp, its `seq` the key and its body the value. So what one process saved
 * is read back from the database by any other, and a rolled-back transaction leaves none.
 */
import type { MachineId } from '@podium/model'
import { machineReportKind } from '@podium/protocol/daemon'
import { z } from 'zod'
import { defineReportKind } from '../modules/machine-reports/registry'
import type { SessionStore } from '../store'

export const TEST_ITEM = machineReportKind({
  kind: 'test.item',
  form: 'value',
  body: z.object({ key: z.number().int().positive(), v: z.number() }),
  removal: z.object({ key: z.number().int().positive() }),
})

/** The parked-report kind the rows of {@link TEST_ITEM} are kept under. */
export const TEST_ITEM_ROWS = 'test.item-row'

/** How often each member of the definition ran, rolled back or not. */
export interface TestItemCalls {
  apply: number
  remove: number
  restated: number
}

export const testItemCalls = (): TestItemCalls => ({ apply: 0, remove: 0, restated: 0 })

/** One saved row of {@link TEST_ITEM}. */
export interface TestItemRow {
  readonly key: number
  readonly v: number
  /** The report epoch it was written in. */
  readonly epoch: number
}

const rowsOf = async (store: SessionStore, machineId: MachineId) =>
  (await store.machineReports.parkedOfKind(TEST_ITEM_ROWS, 100_000)).filter(
    (row) => row.machineId === machineId,
  )

/** The machine's saved rows, by key. */
export async function testItems(store: SessionStore, machineId: MachineId): Promise<TestItemRow[]> {
  return (await rowsOf(store, machineId))
    .map((row) => ({
      key: row.seq,
      v: (JSON.parse(row.body) as { v: number }).v,
      epoch: row.epoch,
    }))
    .sort((a, b) => a.key - b.key)
}

/** Write a row as an earlier history would have left it (for a server restored over). */
export async function seedTestItem(
  store: SessionStore,
  machineId: MachineId,
  row: TestItemRow,
): Promise<void> {
  await store.transact(() =>
    store.machineReports.park(
      {
        machineId,
        epoch: row.epoch,
        seq: row.key,
        kind: TEST_ITEM_ROWS,
        body: JSON.stringify({ v: row.v }),
        error: '',
      },
      Date.now(),
    ),
  )
}

/** The server's definition of {@link TEST_ITEM} over `store`. */
export function testItemDefinition(store: SessionStore, calls: TestItemCalls = testItemCalls()) {
  const forget = async (machineId: MachineId, key: number): Promise<void> => {
    for (const row of await rowsOf(store, machineId)) {
      if (row.seq === key) await store.machineReports.unpark(machineId, row.epoch, row.seq)
    }
  }
  return defineReportKind({
    kind: TEST_ITEM,
    subject: 'machine',
    key: (body) => String(body.key),
    apply: async (body, ctx) => {
      calls.apply += 1
      await forget(ctx.machineId, body.key)
      await store.machineReports.park(
        {
          machineId: ctx.machineId,
          epoch: ctx.epoch,
          seq: body.key,
          kind: TEST_ITEM_ROWS,
          body: JSON.stringify({ v: body.v }),
          error: '',
        },
        ctx.now,
      )
    },
    remove: async (body, ctx) => {
      calls.remove += 1
      await forget(ctx.machineId, body.key)
    },
    restated: async (ctx) => {
      calls.restated += 1
      for (const row of await rowsOf(store, ctx.machineId)) {
        if (row.epoch !== ctx.epoch) {
          await store.machineReports.unpark(ctx.machineId, row.epoch, row.seq)
        }
      }
    },
  })
}
