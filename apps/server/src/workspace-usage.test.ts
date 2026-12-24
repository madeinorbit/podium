/** Usage accounting, through real jobs and both store engines. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { asWorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindFileJobStorage } from './modules/files/job-storage'
import { putUpload, storedByteUploads } from './modules/files/stored-bytes'
import { createJobKinds } from './modules/jobs/kinds'
import { defineUsageMeasureJob, PAGE_REPEATS } from './modules/usage/measure-job'
import { registerOperatorRoutes } from './operator-routes'
import type { SessionStore } from './store'
import { WorkspaceSuspendedError } from './store/executor/errors'
import { spanOpen } from './store/executor/executor'
import { workspaceQueries } from './store/executor/sync-drizzle'
import { WorkspaceUsageStatements } from './store/workspace-usage'
import { runJobNow } from './test-support/jobs'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { countStatements } from './test-support/statement-count'
import { openWorkspaceStores } from './test-support/workspace-stores'

const opened: SessionStore[] = []
const directories: string[] = []
const WS = asWorkspaceId('ws_usage_test')
const AT = '2026-12-01T00:00:00.000Z'
const HOUR_MS = 60 * 60_000
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'workspace-usage-'))
  directories.push(path)
  return path
}

async function fixture(maxItems = 1000, measureEveryHours = 6) {
  const store = await openTestStore(':memory:', undefined, undefined, { workspace: WS })
  opened.push(store)
  const raw = new LocalBlobStorage({ stateDir: directory() }).forWorkspace(WS)
  let onList: (() => Promise<void>) | undefined
  const list = vi.fn(async function* (...args: Parameters<BlobStore['list']>) {
    expect(spanOpen()).toBe(false)
    await onList?.()
    for await (const entry of raw.list(...args)) {
      expect(spanOpen()).toBe(false)
      yield entry
    }
  })
  const files: BlobStore = {
    conditionalWrites: raw.conditionalWrites,
    put: raw.put.bind(raw),
    get: raw.get.bind(raw),
    head: raw.head.bind(raw),
    delete: raw.delete.bind(raw),
    copy: raw.copy.bind(raw),
    list,
  }
  bindFileJobStorage(store.database, { forWorkspace: () => files }, { runWriter: (fn) => fn() })
  const kinds = createJobKinds()
  let clock = Date.parse(AT)
  const kind = defineUsageMeasureJob(kinds, { maxItems, measureEveryHours, now: () => clock })
  const statements = new WorkspaceUsageStatements(store.database.queries.db)
  return {
    store,
    files,
    kind,
    statements,
    list,
    lifecycle: store.database.workspaceLifecycle,
    duringList(fn: () => Promise<void>) {
      onList = fn
    },
    put: async (key: string, bytes: number) =>
      await raw.put(blobKey(key), new Uint8Array(bytes), { durable: false }),
    advance(ms: number) {
      clock += ms
    },
    /** One run of the job; one that starts another pass comes when that pass is due. */
    run: async () => {
      const usage = await statements.read(WS)
      const job = await store.database.jobs.get(WS, kind.kind, WS)
      if (usage && usage.uploadGeneration > 0 && !job?.payloadJson)
        clock = Date.parse(usage.measuredAt) + measureEveryHours * HOUR_MS
      const result = await runJobNow(store.database, kinds, {
        kind: kind.kind,
        workspace: WS,
        key: WS,
      })
      expect(result?.error).toBeUndefined()
      expect(result?.outcome).toBe('again')
      return result
    },
    /** One run at the fixture's clock, due or not. */
    runEarly: async () =>
      await runJobNow(store.database, kinds, { kind: kind.kind, workspace: WS, key: WS }),
    reading: async (bytes: number) => {
      await statements.ensure(WS, AT)
      await statements.publish(WS, { accepted: 0, measured: bytes }, 0)
    },
    saved: async () => await statements.read(WS),
    job: async () => await store.database.jobs.get(WS, kind.kind, WS),
  }
}

describe(`workspace usage (${testStoreEngine()})`, () => {
  it('reads zero before measurement and seeds one keyed recurring job idempotently', async () => {
    const f = await fixture()
    expect(await f.lifecycle.usageOf(WS)).toEqual({ machines: 0, storedBytes: 0, measuredAt: null })
    const original = await f.job()
    expect(original?.kind).toBe('usage.measure')
    expect(original?.key).toBe(WS)
    await f.lifecycle.provision(WS)
    expect(await f.job()).toEqual(original)
    expect(f.kind.recurring?.everyMs).toBe(6 * 60 * 60_000)
  })

  it('measures three local blobs outside transactions and includes a fourth next time', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 11)
    await f.put('pending-uploads/b', 23)
    await f.put('transcripts/c', 37)
    await f.run()
    let saved = await f.saved()
    expect(saved?.storedBlobBytes).toBe(71)
    expect(saved?.storedRowBytes).toBeGreaterThanOrEqual(0)
    expect(await f.lifecycle.usageOf(WS)).toEqual({
      machines: 0,
      storedBytes: 71 + saved!.storedRowBytes,
      measuredAt: AT,
    })
    await f.put('artifacts/d', 41)
    await f.run()
    saved = await f.saved()
    expect(saved?.storedBlobBytes).toBe(112)
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(112 + saved!.storedRowBytes)
    expect(f.list).toHaveBeenCalledTimes(2)
  })

  it('counts a large prefix page by page across runs', async () => {
    const f = await fixture(2)
    for (let n = 0; n < 5; n++) await f.put(`artifacts/${n}`, n + 1)
    await f.run()
    expect((await f.saved())?.storedBlobBytes).toBe(3)
    expect(JSON.parse((await f.job())!.payloadJson!)).toEqual({ after: 'artifacts/1' })
    await f.run()
    expect((await f.saved())?.storedBlobBytes).toBe(10)
    expect(JSON.parse((await f.job())!.payloadJson!)).toEqual({ after: 'artifacts/3' })
    await f.run()
    expect((await f.saved())?.storedBlobBytes).toBe(15)
    expect((await f.job())?.payloadJson).toBeNull()
    expect(f.list.mock.calls.every(([, options]) => options?.limit === 2)).toBe(true)
  })

  it('starts no pass before the cadence has come round, whatever schedules it', async () => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.put('artifacts/b', 7)
    for (let page = 0; page < 3; page++) await f.run()
    expect(f.list).toHaveBeenCalledTimes(3)
    const measured = await f.saved()
    for (const hours of [0, 1, 4.9]) {
      f.advance(hours * HOUR_MS)
      await f.files.delete(blobKey('artifacts/b'))
      await f.lifecycle.releaseUploadBytes(WS, 7, [blobKey('artifacts/b')])
      expect((await f.runEarly())?.outcome).toBe('again')
    }
    expect(f.list).toHaveBeenCalledTimes(3)
    expect(await f.saved()).toMatchObject({
      storedBlobBytes: 11,
      measuredAt: measured?.measuredAt,
      uploadGeneration: measured?.uploadGeneration,
    })
    // The early run waits for the rest of the cadence.
    const wait = ((await f.job())?.dueAt ?? 0) - Date.now()
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(0.1 * HOUR_MS + 1000)
    f.advance(0.1 * HOUR_MS)
    await f.runEarly()
    expect(f.list).toHaveBeenCalledTimes(4)
  })

  it('starts an owed pass after the one in progress', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 11)
    let owed = false
    f.duringList(async () => {
      if (owed) return
      owed = true
      await f.statements.owe(WS)
    })
    await f.runEarly()
    expect((await f.lifecycle.usageOf(WS)).measuredAt).toBeNull()
    expect((await f.job())?.dueAt).toBeLessThanOrEqual(Date.now())
    await f.runEarly()
    expect(f.list).toHaveBeenCalledTimes(2)
    expect((await f.lifecycle.usageOf(WS)).measuredAt).toBe(AT)
    await f.runEarly()
    expect(f.list).toHaveBeenCalledTimes(2)
  })

  it('schedules no measurement for a deletion or a move', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 11)
    await f.run()
    const job = await f.job()
    await f.lifecycle.releaseUploadBytes(WS, 11, [blobKey('artifacts/a')])
    await f.lifecycle.moveUploadBytes(WS, 1, [blobKey('artifacts/b')], blobKey('artifacts/c'))
    expect(await f.job()).toEqual(job)
  })

  it('goes on with its pass after a failed first listing', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 11)
    let failed = false
    f.duringList(async () => {
      if (failed) return
      failed = true
      throw new Error('storage is away')
    })
    expect((await f.runEarly())?.error).toMatch(/storage is away/)
    expect((await f.runEarly())?.error).toBeUndefined()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 11, measuredAt: AT })
    expect(f.list).toHaveBeenCalledTimes(2)
  })

  it('heals a crash between a file change and its accounting at the next pass', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 70)
    await f.put('artifacts/b', 30)
    await f.lifecycle.reserveUploadBytes(WS, 70, null, blobKey('artifacts/a'))
    await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/b'))
    await f.run()
    // Deleted without its release, written without its reservation, and sums that drifted.
    await f.files.delete(blobKey('artifacts/a'))
    await f.put('artifacts/c', 5)
    await f.reading(1_000_000)
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 35, acceptedUploadBytes: 0 })
    await f.lifecycle.releaseUploadBytes(WS, 5, [blobKey('artifacts/c')])
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 30, acceptedUploadBytes: 0 })
  })

  it('applies a page after a bounded number of repeats under constant deletion', async () => {
    const f = await fixture()
    await f.put('artifacts/a', 11)
    f.duringList(async () => {
      await f.lifecycle.releaseUploadBytes(WS, 0, [blobKey('artifacts/unknown')])
    })
    await f.run()
    let runs = 1
    while ((await f.job())?.payloadJson) {
      await f.run()
      runs++
    }
    expect(runs).toBe(1 + PAGE_REPEATS)
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 11, acceptedUploadBytes: 0 })
  })

  it('reserves within the limit and reconciles deleted bytes with a fresh measurement', async () => {
    const f = await fixture()
    await f.put('artifacts/base', 900)
    await f.reading(900)
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 50, 1000, blobKey('artifacts/reservation')),
    ).toEqual({ ok: true })
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 60, 1000, blobKey('artifacts/reservation')),
    ).toEqual({ ok: false, current: 950 })
    await f.lifecycle.releaseUploadBytes(WS, 50, [blobKey('artifacts/reservation')])
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 60, 1000, blobKey('artifacts/reservation')),
    ).toEqual({ ok: true })
    await f.lifecycle.releaseUploadBytes(WS, 5000, [blobKey('artifacts/reservation')])
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(900)
    expect((await f.job())?.payloadJson).toBeNull()
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 900, acceptedUploadBytes: 0 })
  })

  it('uses five reservation statements and four release statements regardless of accepted bytes', async () => {
    const f = await fixture()
    for (const bytes of [1, 1000]) {
      const reserved = await countStatements(f.store, () =>
        f.lifecycle.reserveUploadBytes(WS, bytes, null, blobKey('artifacts/reservation')),
      )
      expect(reserved.result).toEqual({ ok: true })
      expect(reserved.statements).toBe(5)
      const released = await countStatements(f.store, () =>
        f.lifecycle.releaseUploadBytes(WS, bytes, [blobKey('artifacts/reservation')]),
      )
      expect(released.statements).toBe(4)
    }
  })

  it('initializes absent usage, accepts an unlimited reservation and rejects invalid byte counts', async () => {
    const f = await fixture()
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 123, null, blobKey('artifacts/reservation')),
    ).toEqual({ ok: true })
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(123)
    for (const bytes of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        f.lifecycle.reserveUploadBytes(WS, bytes, 1000, blobKey('artifacts/reservation')),
      ).rejects.toThrow(RangeError)
      await expect(
        f.lifecycle.releaseUploadBytes(WS, bytes, [blobKey('artifacts/reservation')]),
      ).rejects.toThrow(RangeError)
    }
  })

  it.each([
    1, 1000,
  ])('counts bytes reserved during a listing once, with page limit %i', async (maxItems) => {
    const f = await fixture(maxItems)
    await f.put('artifacts/a', 70)
    await f.lifecycle.reserveUploadBytes(WS, 70, null, blobKey('artifacts/a'))
    let started = false
    f.duringList(async () => {
      if (started) return
      started = true
      await f.put('transcripts/new', 30)
      await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('transcripts/new'))
    })
    await f.run()
    // The listing saw the new file too; its reservation is what charges it until the next page.
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 70, acceptedUploadBytes: 30 })
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 100, acceptedUploadBytes: 0 })
  })

  it.each([
    { measured: false, deleteFirst: false },
    { measured: false, deleteFirst: true },
    { measured: true, deleteFirst: false },
    { measured: true, deleteFirst: true },
  ])('retains reservations across deletion (measured=$measured, deleteFirst=$deleteFirst)', async ({
    measured,
    deleteFirst,
  }) => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.put('transcripts/z', 70)
    await f.lifecycle.reserveUploadBytes(WS, 70, null, blobKey('transcripts/z'))
    if (measured) {
      await f.run()
      await f.run()
      await f.run()
    }
    await f.run()
    const upload = async () => {
      await f.put('artifacts/0', 30)
      await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/0'))
    }
    if (!deleteFirst) await upload()
    await f.files.delete(blobKey('transcripts/z'))
    await f.lifecycle.releaseUploadBytes(WS, 70, [blobKey('transcripts/z')])
    if (deleteFirst) await upload()
    expect((await f.saved())?.acceptedUploadBytes).toBe(30)
    // The pass goes on; the next one consumes the reservation behind its cursor.
    expect(JSON.parse((await f.job())!.payloadJson!)).toEqual({ after: 'artifacts/a' })
    await f.run()
    await f.run()
    await f.run()
    const saved = await f.saved()
    if (!saved) throw new Error('measurement did not save usage')
    expect(saved).toMatchObject({ storedBlobBytes: 41, acceptedUploadBytes: 0 })
    const current = 41 + saved.storedRowBytes
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(current)
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 1, current, blobKey('artifacts/reservation')),
    ).toEqual({
      ok: false,
      current,
    })
  })

  it('retains a newer reservation when deleting an upload measured in an earlier pass', async () => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.put('transcripts/z', 70)
    await f.run()
    await f.run()
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 81, acceptedUploadBytes: 0 })

    await f.run()
    expect(JSON.parse((await f.job())?.payloadJson ?? '{}')).toEqual({ after: 'artifacts/a' })
    // The new upload sorts behind the cursor. Deleting the already-measured
    // upload must not release this newer upload's only remaining charge.
    await f.put('artifacts/0', 30)
    await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/0'))
    await f.files.delete(blobKey('transcripts/z'))
    await f.lifecycle.releaseUploadBytes(WS, 70, [blobKey('transcripts/z')])
    expect((await f.saved())?.acceptedUploadBytes).toBe(30)
    await f.run()
    await f.run()
    await f.run()

    const saved = await f.saved()
    if (!saved) throw new Error('measurement did not save usage')
    expect(saved).toMatchObject({ storedBlobBytes: 41, acceptedUploadBytes: 0 })
    const current = 41 + saved.storedRowBytes
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(current)
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 1, current, blobKey('artifacts/reservation')),
    ).toEqual({ ok: false, current })
  })

  it("goes on from the previous build's cursor and counts the rest in the next pass", async () => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.put('transcripts/z', 70)
    await f.lifecycle.reserveUploadBytes(WS, 70, null, blobKey('transcripts/z'))
    await f.store.database.jobs.schedule({
      workspace: WS,
      kind: f.kind.kind,
      key: WS,
      lane: f.kind.lane,
      dueAt: 0,
      payloadJson: JSON.stringify({
        after: 'artifacts/a',
        blobBytes: 11,
        acceptedAtStart: 70,
        releasedAtStart: 0,
      }),
    })
    await f.run()
    expect(JSON.parse((await f.job())?.payloadJson ?? '{}')).toEqual({ after: 'transcripts/z' })
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 70, acceptedUploadBytes: 0 })
    for (let page = 0; page < 3; page++) await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 81, acceptedUploadBytes: 0 })
  })

  it.each([
    1, 1000,
  ])('retains a newer reservation when deletion races a held page of %i items', async (maxItems) => {
    const f = await fixture(maxItems)
    await f.put('artifacts/a', 11)
    await f.put('transcripts/z', 70)
    await f.run()
    if (maxItems === 1) {
      await f.run()
      await f.run()
      await f.run()
    }
    let deleted = false
    f.duringList(async () => {
      if (deleted) return
      deleted = true
      await f.put('artifacts/0', 30)
      await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/0'))
      await f.files.delete(blobKey('transcripts/z'))
      await f.lifecycle.releaseUploadBytes(WS, 70, [blobKey('transcripts/z')])
    })
    const before = Date.now()
    await f.run()
    const saved = await f.saved()
    if (!saved) throw new Error('measurement did not save usage')
    expect(saved.acceptedUploadBytes).toBe(30)
    expect(saved.storedBlobBytes + saved.acceptedUploadBytes).toBeGreaterThanOrEqual(41)
    // The page the deletion raced is listed again at once, not in six hours.
    expect((await f.job())?.dueAt).toBeLessThan(before + 60_000)
    await f.run()
    if (maxItems === 1) {
      await f.run()
      await f.run()
    }
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 41, acceptedUploadBytes: 0 })
  })

  it('leaves a paged measurement untouched by a zero-byte deletion', async () => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.run()
    const job = await f.job()
    const released = await countStatements(f.store, () => f.lifecycle.releaseUploadBytes(WS, 0, []))
    expect(released.statements).toBe(0)
    expect(await f.job()).toEqual(job)
  })

  it('repeats only the page a deletion raced, not the pass', async () => {
    const f = await fixture(1)
    await f.put('artifacts/a', 11)
    await f.put('artifacts/b', 7)
    await f.put('transcripts/z', 70)
    for (let page = 0; page < 4; page++) await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 88, acceptedUploadBytes: 0 })
    await f.run()
    let deleted = false
    f.duringList(async () => {
      if (deleted) return
      deleted = true
      await f.put('artifacts/0', 30)
      await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/0'))
      await f.files.delete(blobKey('transcripts/z'))
      await f.lifecycle.releaseUploadBytes(WS, 70, [blobKey('transcripts/z')])
    })
    await f.run()
    expect(JSON.parse((await f.job())?.payloadJson ?? '{}')).toEqual({
      after: 'artifacts/a',
      repeats: 1,
    })
    await f.run()
    expect(JSON.parse((await f.job())?.payloadJson ?? '{}')).toEqual({ after: 'artifacts/b' })
    await f.run()
    expect((await f.job())?.payloadJson).toBeNull()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 18, acceptedUploadBytes: 30 })
    await f.run()
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 48, acceptedUploadBytes: 0 })
  })

  it.each([
    { maxItems: 1, streamed: false },
    { maxItems: 1000, streamed: false },
    { maxItems: 1, streamed: true },
    { maxItems: 1000, streamed: true },
  ])('accepts a 100-byte upload at a 100-byte quota when measurement finishes before put returns ($maxItems items, streamed=$streamed)', async ({
    maxItems,
    streamed,
  }) => {
    const f = await fixture(maxItems)
    // Isolate blob admission from Postgres's separate estimate of row storage.
    const rows = vi.spyOn(WorkspaceUsageStatements.prototype, 'measureRows').mockResolvedValue(0)
    let visible!: () => void
    let finish!: () => void
    const written = new Promise<void>((resolve) => {
      visible = resolve
    })
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    const key = blobKey('artifacts/visible-before-return')
    const files: BlobStore = {
      ...f.files,
      put: async (...args) => {
        const result = await f.files.put(...args)
        visible()
        await held
        return result
      },
    }
    const upload = putUpload(
      files,
      storedByteUploads(WS, f.lifecycle, async () => ({ storedBytes: 100 })),
      key,
      streamed
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(100))
              controller.close()
            },
          })
        : new Uint8Array(100),
      { durable: false },
    )
    try {
      await written
      await f.run()
      if (maxItems === 1) await f.run()
      expect(await f.saved()).toMatchObject({ storedBlobBytes: 100, acceptedUploadBytes: 0 })
    } finally {
      finish()
      rows.mockRestore()
    }
    await expect(upload).resolves.toMatchObject({ size: 100 })
    expect(await f.files.head(key)).toMatchObject({ size: 100 })
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(100)
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 100, acceptedUploadBytes: 0 })
    await f.files.delete(key)
    await f.lifecycle.releaseUploadBytes(WS, 100, [key])
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(0)
  })

  it.each([
    1, 1000,
  ])('retains an in-flight upload across measurement with page limit %i', async (maxItems) => {
    const f = await fixture(maxItems)
    await f.put('artifacts/existing', 11)
    let writing!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      writing = resolve
    })
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    const files: BlobStore = {
      ...f.files,
      put: async (...args) => {
        writing()
        await held
        return await f.files.put(...args)
      },
    }
    const upload = putUpload(
      files,
      storedByteUploads(WS, f.lifecycle),
      blobKey('artifacts/in-flight'),
      new Uint8Array(70),
      { durable: false },
    )
    await started
    try {
      await f.run()
      if (maxItems === 1) await f.run()
    } finally {
      finish()
      await upload
    }
    const saved = await f.saved()
    if (!saved) throw new Error('measurement did not save usage')
    expect(saved).toMatchObject({ storedBlobBytes: 11, acceptedUploadBytes: 70 })
    expect((await f.lifecycle.usageOf(WS)).storedBytes).toBe(81 + saved.storedRowBytes)
    expect(
      await f.lifecycle.reserveUploadBytes(
        WS,
        1,
        81 + saved.storedRowBytes,
        blobKey('artifacts/reservation'),
      ),
    ).toEqual({
      ok: false,
      current: 81 + saved.storedRowBytes,
    })
    await f.run()
    if (maxItems === 1) {
      await f.run()
      await f.run()
    }
    expect(await f.saved()).toMatchObject({ storedBlobBytes: 81, acceptedUploadBytes: 0 })
  })

  it('honors the configured recurring cadence', async () => {
    const f = await fixture(1000, 2)
    const before = Date.now()
    await f.run()
    expect(f.kind.recurring?.everyMs).toBe(2 * 60 * 60_000)
    expect((await f.job())!.dueAt).toBeGreaterThanOrEqual(before + 2 * 60 * 60_000)
  })

  it('estimates Postgres rows per workspace and explicitly reports zero row bytes on SQLite', async () => {
    const [a, b] = await openWorkspaceStores(['ws_rows_a', 'ws_rows_b'])
    opened.push(a)
    const statements = new WorkspaceUsageStatements(a.database.queries.db)
    const dbA = workspaceQueries(a.database.queries, a.workspaceId).db
    const dbB = workspaceQueries(a.database.queries, b.workspaceId).db
    const beforeA = await statements.measureRows(dbA)
    const beforeB = await statements.measureRows(dbB)
    await a.database.queries.rootDb.run(sql`
      INSERT INTO workspace_meta (workspace_id, key, value) VALUES (${a.workspaceId}, 'usage-test-row', 'storage estimate')`)
    const afterA = await statements.measureRows(dbA)
    expect(await statements.measureRows(dbB)).toBe(beforeB)
    if (testStoreEngine() === 'pg') expect(afterA).toBeGreaterThan(beforeA)
    else expect([beforeA, beforeB, afterA]).toEqual([0, 0, 0])
  })

  it('measures install-owned usage while the workspace is suspended', async () => {
    const f = await fixture()
    await f.put('artifacts/suspended', 19)
    await f.lifecycle.suspend(WS, {
      kind: 'billing',
      level: 'suspended',
      reason: 'usage test',
      by: 'test',
    })
    await f.run()
    expect((await f.saved())?.storedBlobBytes).toBe(19)
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 1, null, blobKey('artifacts/reservation')),
    ).toEqual({ ok: true })
    await expect(
      f.store.transact(async () => {
        await f.store.sync.appendChanges(
          [{ entity: 'agentProfile', entityId: 'ap_usage_refused', op: 'upsert', payload: '{}' }],
          Date.now(),
        )
      }),
    ).rejects.toThrow(WorkspaceSuspendedError)
  })

  it('serializes competing reserves on separate Postgres connections', async () => {
    const path = join(directory(), 'shared.db')
    const first = await openTestStore(path, undefined, undefined, { workspace: WS })
    opened.push(first)
    const second =
      testStoreEngine() === 'pg'
        ? await openTestStore(path, undefined, undefined, { workspace: WS })
        : first
    if (second !== first) opened.push(second)
    const a = first.database.workspaceLifecycle
    const b = second.database.workspaceLifecycle
    await a.reserveUploadBytes(WS, 900, null, blobKey('artifacts/base'))
    const results = await Promise.all([
      a.reserveUploadBytes(WS, 60, 1000, blobKey('artifacts/reservation')),
      b.reserveUploadBytes(WS, 60, 1000, blobKey('artifacts/reservation')),
    ])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, current: 960 }])
  })

  it('keeps usage and reservations in their own workspace with constant read cost', async () => {
    const [a, b] = await openWorkspaceStores(['ws_usage_a', 'ws_usage_b'])
    opened.push(a)
    const lifecycle = a.database.workspaceLifecycle
    await lifecycle.reserveUploadBytes(a.workspaceId, 20, null, blobKey('artifacts/reservation'))
    await lifecycle.reserveUploadBytes(b.workspaceId, 50, null, blobKey('artifacts/reservation'))
    const small = await countStatements(a, () => lifecycle.usageOf(a.workspaceId))
    expect(small.result.storedBytes).toBe(20)
    expect(small.statements).toBe(1)
    const otherJob = await a.database.jobs.get(b.workspaceId, 'usage.measure', b.workspaceId)
    await lifecycle.releaseUploadBytes(a.workspaceId, 100, [blobKey('artifacts/reservation')])
    expect(await a.database.jobs.get(b.workspaceId, 'usage.measure', b.workspaceId)).toEqual(
      otherJob,
    )
    const large = await countStatements(a, () => lifecycle.usageOf(b.workspaceId))
    expect(large.result.storedBytes).toBe(50)
    expect(large.statements).toBe(1)
  })

  it('counts live machines in both pairing modes, excluding revoked and superseded rows', async () => {
    const f = await fixture()
    for (const [id, podiumManaged] of [
      ['usage-managed', true],
      ['usage-manual', false],
      ['usage-revoked', false],
      ['usage-superseded', true],
    ] as const) {
      await f.store.machines.upsertMachine({
        id,
        name: id,
        hostname: 'machine.example',
        tokenHash: 'test-hash',
        ownerUserId: null,
        podiumManaged,
      })
    }
    await f.store.database.queries.rootDb.run(sql`
      UPDATE machines SET revoked_at = ${AT} WHERE workspace_id = ${WS} AND id = 'usage-revoked'`)
    await f.store.database.queries.rootDb.run(sql`
      UPDATE machines SET superseded_by = 'usage-managed' WHERE workspace_id = ${WS} AND id = 'usage-superseded'`)
    expect((await f.lifecycle.usageOf(WS)).machines).toBe(2)
  })

  it('answers operator usage with the operator token and refuses an unauthenticated read', async () => {
    const f = await fixture()
    await f.reading(900)
    const app = new Hono()
    registerOperatorRoutes(app, {
      token: 'usage-operator-test',
      holderId: 'usage-test',
      hosts: { data: { figures: () => [], drain: async () => {} } },
      lifecycle: f.lifecycle,
    })
    const path = `/operator/workspaces/${WS}/usage`
    expect((await app.request(path)).status).toBe(401)
    const response = await app.request(path, {
      headers: { authorization: 'Bearer usage-operator-test' },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ machines: 0, storedBytes: 900, measuredAt: AT })
  })
})
