import { afterEach, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { readDaemonMeta } from './db'
import * as legacyQueueDrain from './fixtures/legacy-outbox/queue-drain-outbox'
import * as legacyRuntime from './fixtures/legacy-outbox/runtime-event-outbox'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import {
  importLegacyReportFiles,
  LEGACY_REPORTS_MARKER,
  legacyReportFilesIn,
} from './legacy-report-files'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox, type DurableRuntimeEvent } from './runtime-event-outbox'

/**
 * THE REPORT STORE ACROSS SIGKILL (POD-7687). An enqueue is durable when it returns: a child
 * enqueues on the daemon database without pause and is killed at a random moment, again and
 * again on the same database. After every kill, every enqueue that had returned is there, once,
 * and nothing is there that was never enqueued. A kill inside the import of the old files rolls
 * the import back, or, after its commit, leaves only the renames for the next start.
 */
const roots: string[] = []
const children = new Set<ChildProcess>()
const KILLS = 55

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const closed = once(child, 'close')
    child.kill('SIGKILL')
    await closed
  }
  children.clear()
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-report-store-kill-'))
  roots.push(dir)
  return dir
}

/** Start the child, wait for its `marker` line, wait `delayMs` more, then SIGKILL it. */
async function killAfter(args: string[], marker: string, delayMs: number): Promise<void> {
  const child = spawn(
    'bun',
    [
      '--conditions=@podium/source',
      join(import.meta.dirname, 'fixtures/report-store-kill-child.ts'),
      ...args,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  children.add(child)
  let stdout = ''
  let stderr = ''
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`kill child did not reach ${marker}: ${stderr}`)),
      20_000,
    )
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', () => {
      clearTimeout(timeout)
      reject(new Error(`kill child exited before it was killed: ${stderr}`))
    })
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.includes(marker)) {
        clearTimeout(timeout)
        resolve()
      }
    })
  })
  if (delayMs > 0) await Bun.sleep(delayMs)
  const closed = once(child, 'close')
  child.kill('SIGKILL')
  expect(await closed).toEqual([null, 'SIGKILL'])
  children.delete(child)
}

/** The ids whose enqueue returned in `run`, from the child's progress file. */
function returned(dir: string, run: number): string[] {
  const path = join(dir, `progress-${run}.log`)
  if (!existsSync(path)) return []
  // A kill mid-append can leave a partial last line; it names an enqueue that returned all the
  // same, and is checked as one that may be present.
  return readFileSync(path, 'utf8').split('\n').slice(0, -1)
}

describe('an enqueue is durable when it returns', () => {
  it(`keeps every returned enqueue, once, across ${KILLS} SIGKILLs at random moments`, async () => {
    const dir = makeDir()
    const promised = new Set<string>()
    let killedMidWrite = 0
    for (let run = 0; run < KILLS; run += 1) {
      await killAfter(['enqueue', dir, String(run)], 'enqueuing', Math.floor(Math.random() * 40))
      const ids = returned(dir, run)
      for (const id of ids) promised.add(id)
      // The one enqueue that may have committed without its progress line: the next id.
      const inFlight = `${run}-${ids.length}`

      const store = testReportStore(dir)
      const stored = [
        ...createRuntimeEventOutbox(store)
          .pending()
          .map((entry) => entry.deliveryId),
        ...createQueueDrainOutbox(store)
          .pending()
          .map((entry) => entry.reportId),
      ]
      const unique = new Set(stored)
      expect(unique.size).toBe(stored.length)
      for (const id of promised) expect(unique.has(id)).toBe(true)
      for (const id of unique) {
        if (promised.has(id)) continue
        expect(id).toBe(inFlight)
        killedMidWrite += 1
        promised.add(id)
      }
      expect(createRuntimeEventOutbox(store).pendingCount).toBe(
        createRuntimeEventOutbox(store).pending().length,
      )
      closeTestReportStore(store)
    }
    // Every run enqueued something, so the kills landed on a store that was writing.
    expect(promised.size).toBeGreaterThanOrEqual(KILLS)
    console.info(
      `report store kill test: ${KILLS} kills, ${promised.size} enqueues kept, ` +
        `${killedMidWrite} committed in the instant before their progress line`,
    )
  }, 300_000)
})

describe('a SIGKILL during the import of the old files', () => {
  const sessionId = 'session-1' as SessionId
  const event = (deliveryId: string, seq: number): DurableRuntimeEvent => ({
    type: 'runtimeEvent',
    deliveryId,
    sessionId,
    event: {
      t: 'delivery',
      rowId: `row-${seq}`,
      outcome: 'delivered',
      at: '2026-08-20T00:00:00.000Z',
      provenance: 'bootstrap',
      cursor: { segmentId: 'segment-1', components: { seq } },
      observerGeneration: 1,
      turnEpoch: 1,
    },
  })
  const writeOldReports = (dir: string): void => {
    const runtime = legacyRuntime.createRuntimeEventOutbox(dir)
    runtime.deliveryJournal(sessionId).start('typed')
    for (let i = 0; i < 20; i += 1) runtime.enqueue(event(`e-${i}`, i))
    runtime.close()
    legacyQueueDrain.createQueueDrainOutbox(dir).enqueue({
      type: 'runtimeQueueDrainAbandoned',
      reportId: 'r-1',
      sessionId,
      turnIds: ['t-1'],
      reason: 'teardown',
    })
  }
  const events = Array.from({ length: 20 }, (_, i) => `e-${i}`)

  it('before the commit rolls back: the files stay and the next start imports them', async () => {
    const dir = makeDir()
    writeOldReports(dir)
    const files = legacyReportFilesIn(dir)
    await killAfter(['import', dir, 'before-commit'], 'before-commit', 0)

    const crashed = testReportStore(dir)
    expect(readDaemonMeta(crashed.db, LEGACY_REPORTS_MARKER)).toBeUndefined()
    expect(createRuntimeEventOutbox(crashed).pending()).toEqual([])
    expect(legacyReportFilesIn(dir)).toEqual(files)

    expect(importLegacyReportFiles(crashed, dir).imported).toBe(true)
    const runtime = createRuntimeEventOutbox(testReportStore(dir))
    expect(runtime.pending().map((entry) => entry.deliveryId)).toEqual(events)
    expect(runtime.deliveryJournal(sessionId).read('typed')).toEqual({ typingStarted: true })
    expect(
      createQueueDrainOutbox(testReportStore(dir))
        .pending()
        .map((r) => r.reportId),
    ).toEqual(['r-1'])
    expect(legacyReportFilesIn(dir)).toEqual([])
  }, 60_000)

  it('after the commit leaves the renames to the next start, which imports nothing twice', async () => {
    const dir = makeDir()
    writeOldReports(dir)
    const files = legacyReportFilesIn(dir)
    await killAfter(['import', dir, 'before-rename'], 'before-rename', 0)

    const crashed = testReportStore(dir)
    expect(readDaemonMeta(crashed.db, LEGACY_REPORTS_MARKER)).toBeDefined()
    expect(legacyReportFilesIn(dir)).toEqual(files)
    const result = importLegacyReportFiles(crashed, dir)
    expect(result.imported).toBe(false)
    expect(result.renamed).toHaveLength(files.length)
    expect(
      createRuntimeEventOutbox(testReportStore(dir))
        .pending()
        .map((entry) => entry.deliveryId),
    ).toEqual(events)
  }, 60_000)
})
