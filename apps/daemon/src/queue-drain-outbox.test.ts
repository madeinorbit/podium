/**
 * The queue-drain outbox on the daemon database (POD-7687). Recovering the old file store's
 * temporary generation, and refusing a corrupt file, moved to the import of the old files
 * (legacy-report-files.test.ts).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import {
  createQueueDrainOutbox as createOutboxOn,
  type DurableQueueDrainReport,
  type QueueDrainOutbox,
} from './queue-drain-outbox'
import { createRuntimeEventOutbox } from './runtime-event-outbox'

const roots: string[] = []

const temp = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'podium-queue-drain-outbox-'))
  roots.push(root)
  return root
}

afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A new connection on `<dir>/daemon.db`: a second call is a reopen. */
const createQueueDrainOutbox = (dir: string): QueueDrainOutbox =>
  createOutboxOn(testReportStore(dir))

const report = (reportId = 'report-1'): DurableQueueDrainReport => ({
  type: 'runtimeQueueDrainAbandoned',
  reportId,
  sessionId: asSessionId('session-1'),
  turnIds: ['message-1'],
  reason: 'teardown',
})

describe('queue-drain abandonment outbox', () => {
  it('survives a daemon restart and retires only after acknowledgement', () => {
    const dir = temp()
    createQueueDrainOutbox(dir).enqueue(report())

    const reopened = createQueueDrainOutbox(dir)
    expect(reopened.pending()).toEqual([report()])
    expect(reopened.acknowledge('unknown-report')).toBe(false)
    expect(reopened.pending()).toEqual([report()])

    expect(reopened.acknowledge('report-1')).toBe(true)
    expect(reopened.acknowledge('report-1')).toBe(false)
    expect(createQueueDrainOutbox(dir).pending()).toEqual([])
  })

  it('keeps reports in the order they were made, and an enqueue twice once', () => {
    const dir = temp()
    const outbox = createQueueDrainOutbox(dir)
    for (const id of ['c', 'a', 'b']) outbox.enqueue(report(id))
    outbox.enqueue(report('a'))
    expect(
      createQueueDrainOutbox(dir)
        .pending()
        .map((r) => r.reportId),
    ).toEqual(['c', 'a', 'b'])
    expect(() => outbox.enqueue({ ...report('a'), turnIds: ['message-2'] })).toThrow(/collision/)
  })

  it('shares the database with runtime events without mixing the two', () => {
    const dir = temp()
    const store = testReportStore(dir)
    const queueDrain = createOutboxOn(store)
    const runtime = createRuntimeEventOutbox(store)
    queueDrain.enqueue(report('report-1'))
    // A runtime confirmation never retires a queue-drain report, nor the reverse.
    expect(runtime.acknowledge('report-1')).toBe(false)
    expect(runtime.pendingCount).toBe(0)
    expect(runtime.pending()).toEqual([])
    expect(queueDrain.pending()).toEqual([report('report-1')])
  })
})
