/**
 * THE REGRESSION GUARD FOR POD-4261, ON THE DAEMON DATABASE (POD-7687).
 *
 * The outbox once rewrote its whole backlog on every enqueue and acknowledge; with a link down
 * the backlog grew, every write got slower, and the daemon spiralled (see the header of
 * runtime-event-outbox.ts). The promise now: the cost of one enqueue or one acknowledge does not
 * depend on how many reports wait. One test, not a measuring campaign: 1,000 enqueues and
 * acknowledges (each enqueue a durable commit, as in the daemon) with 50,000 reports waiting take
 * no more than twice as long as with none waiting. The two backlogs take turns, three rounds
 * each, and the fastest round of each is compared, so one slow disk flush on a shared machine
 * does not decide the result.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import {
  createRuntimeEventOutbox,
  type DurableRuntimeEvent,
  type RuntimeEventOutbox,
} from './runtime-event-outbox'

const WAITING = 50_000
const OPERATIONS = 1_000
const ROUNDS = 3

const roots: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const event = (deliveryId: string, seq: number): DurableRuntimeEvent => ({
  type: 'runtimeEvent',
  deliveryId,
  sessionId: 'cost-session' as SessionId,
  event: {
    t: 'state',
    change: { kind: 'activity' },
    at: '2026-12-01T00:00:00.000Z',
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: 'cost', components: { seq } },
  },
})

function outboxWith(waiting: number): RuntimeEventOutbox {
  const dir = mkdtempSync(join(tmpdir(), 'podium-outbox-cost-'))
  roots.push(dir)
  const store = testReportStore(dir)
  const outbox = createRuntimeEventOutbox(store)
  // Seeding is not measured: one transaction, so 50,000 rows do not take 50,000 disk flushes.
  store.transaction(() => {
    for (let i = 0; i < waiting; i += 1) outbox.enqueue(event(`waiting-${i}`, i))
  })
  expect(outbox.pendingCount).toBe(waiting)
  return outbox
}

/** 1,000 enqueues, then their 1,000 acknowledgements; milliseconds. */
function measure(outbox: RuntimeEventOutbox, round: number): number {
  const before = outbox.pendingCount
  const start = performance.now()
  for (let i = 0; i < OPERATIONS; i += 1) {
    outbox.enqueue(event(`measured-${round}-${i}`, i))
    if (outbox.pendingCount === 0) throw new Error('unreachable')
  }
  for (let i = 0; i < OPERATIONS; i += 1)
    if (!outbox.acknowledge(`measured-${round}-${i}`)) throw new Error('not acknowledged')
  const ms = performance.now() - start
  expect(outbox.pendingCount).toBe(before)
  return ms
}

it(`an enqueue and an acknowledge cost the same with ${WAITING} reports waiting as with none`, () => {
  const empty = outboxWith(0)
  const full = outboxWith(WAITING)
  // One unmeasured round each warms the prepared statements and the page cache.
  measure(empty, -1)
  measure(full, -1)
  const times = { empty: [] as number[], full: [] as number[] }
  for (let round = 0; round < ROUNDS; round += 1) {
    times.empty.push(measure(empty, round))
    times.full.push(measure(full, round))
  }
  const best = { empty: Math.min(...times.empty), full: Math.min(...times.full) }
  console.info(
    `outbox cost: ${OPERATIONS} enqueues + acknowledges, best of ${ROUNDS}: ` +
      `${best.empty.toFixed(0)} ms with none waiting, ${best.full.toFixed(0)} ms with ${WAITING} ` +
      `waiting (rounds: ${JSON.stringify(times)})`,
  )
  expect(best.full).toBeLessThanOrEqual(2 * best.empty)
  // The backlog is still whole and in order after all of it.
  const pending = full.pending()
  expect(pending).toHaveLength(WAITING)
  expect(pending[0]!.deliveryId).toBe('waiting-0')
  expect(pending.at(-1)!.deliveryId).toBe(`waiting-${WAITING - 1}`)
}, 300_000)
