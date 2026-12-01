/**
 * Child for report-store-kill.integration.bun.test.ts (POD-7687); the parent SIGKILLs it.
 *
 * `enqueue <dir> <run>`: enqueues runtime events and queue-drain reports on the daemon database
 * in `<dir>` without end. Each id is appended to `<dir>/progress-<run>.log` only after its
 * enqueue returned, so every id in that file is one the store promised to keep.
 *
 * `import <dir> <before-commit|before-rename>`: imports the old report files in `<dir>` and stops
 * dead at the named point, inside the import's transaction or after its commit, until killed.
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { importLegacyReportFiles } from '../legacy-report-files'
import { createQueueDrainOutbox } from '../queue-drain-outbox'
import { createRuntimeEventOutbox, type DurableRuntimeEvent } from '../runtime-event-outbox'
import { testReportStore } from './report-store'

const [mode, dir, arg] = process.argv.slice(2)
if (!dir || !arg || (mode !== 'enqueue' && mode !== 'import'))
  throw new Error('report store kill child requires: enqueue <dir> <run> | import <dir> <point>')

/** Block this thread until the parent's SIGKILL; a timer would let the event loop run on. */
const freeze = (): never => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000)
  throw new Error('report store kill child was not killed')
}

const store = testReportStore(dir)

if (mode === 'import') {
  const say = (point: string) => () => {
    process.stdout.write(`${point}\n`)
    freeze()
  }
  importLegacyReportFiles(store, dir, {
    ...(arg === 'before-commit' ? { beforeCommit: say('before-commit') } : {}),
    ...(arg === 'before-rename' ? { beforeRename: say('before-rename') } : {}),
  })
  throw new Error(`the import passed ${arg} without stopping`)
}

const run = arg
const runtime = createRuntimeEventOutbox(store)
const queueDrain = createQueueDrainOutbox(store)
const progress = join(dir, `progress-${run}.log`)
const event = (deliveryId: string, seq: number): DurableRuntimeEvent => ({
  type: 'runtimeEvent',
  deliveryId,
  sessionId: 'kill-session' as SessionId,
  event: {
    t: 'state',
    change: { kind: 'activity' },
    at: '2026-12-01T00:00:00.000Z',
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: `run-${run}`, components: { seq } },
  },
})

let said = false
for (let i = 0; ; i += 1) {
  const id = `${run}-${i}`
  if (i % 4 === 3)
    queueDrain.enqueue({
      type: 'runtimeQueueDrainAbandoned',
      reportId: id,
      sessionId: 'kill-session' as SessionId,
      turnIds: [id],
      reason: 'teardown',
    })
  else runtime.enqueue(event(id, i))
  appendFileSync(progress, `${id}\n`)
  if (!said) {
    said = true
    process.stdout.write('enqueuing\n')
  }
}
