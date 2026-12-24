/** Charge ownership through real storage, quota admission and measurement on both engines. */
import { type BlobKey, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asUserId, asWorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DRIZZLE_MIGRATIONS } from '../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../migrations/pg/manifest.generated'
import { defineBlobDeletionJob } from '../modules/files/blob-deletion-job'
import { blobDeletionsFor, deleteBlobsLater } from '../modules/files/delete-blobs-later'
import {
  type BlobDeletionTargets,
  immediateBlobDeletions,
} from '../modules/files/immediate-blob-deletions'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { putUpload, storedByteUploads } from '../modules/files/stored-bytes'
import { PendingUploadStore } from '../modules/issues/pending-uploads'
import { createJobKinds } from '../modules/jobs/kinds'
import { defineUsageMeasureJob } from '../modules/usage/measure-job'
import { USAGE_PRUNE_JOB } from '../modules/usage/measure-ref'
import type { SessionStore } from '../store'
import { runJobNow } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { countStatements } from '../test-support/statement-count'
import { UploadChargeStatements } from './upload-charges'
import { WorkspaceUsageStatements } from './workspace-usage'

const WS = asWorkspaceId('ws_charge_ownership')
const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function fixture(maxItems = 1000) {
  const store = await openTestStore(':memory:', null, undefined, { workspace: WS })
  opened.push(store)
  const files = new MemoryBlobStorage(new MemoryBucket()).forWorkspace(WS)
  const lifecycle = store.database.workspaceLifecycle
  const usage = new WorkspaceUsageStatements(store.database.queries.db)
  const charges = new UploadChargeStatements(store.database.queries.db)
  bindFileJobStorage(store.database, { forWorkspace: () => files }, { runWriter: (fn) => fn() })
  const kinds = createJobKinds()
  let clock = Date.now()
  const measure = defineUsageMeasureJob(kinds, { maxItems, now: () => clock })
  /** One run of the job; one that starts a pass comes when the pass is due. */
  const run = async (kind = measure.kind) => {
    if (kind === measure.kind && !(await store.database.jobs.get(WS, kind, WS))?.payloadJson)
      clock += 6 * 60 * 60_000
    const result = await runJobNow(store.database, kinds, { kind, workspace: WS, key: WS })
    expect(result?.error).toBeUndefined()
    return result
  }
  return {
    store,
    files,
    lifecycle,
    charges,
    usage,
    run,
    current: async () => (await lifecycle.usageOf(WS)).storedBytes,
    upload: async (key: BlobKey, size: number, limit?: number) =>
      await putUpload(
        files,
        storedByteUploads(
          WS,
          lifecycle,
          limit === undefined ? undefined : async () => ({ storedBytes: limit }),
        ),
        key,
        new Uint8Array(size),
      ),
    remove: async (targets: BlobDeletionTargets, bytes: number) => {
      await immediateBlobDeletions(files).delete(targets)
      await lifecycle.releaseUploadBytes(WS, bytes, targets)
    },
  }
}

describe(`upload charge ownership (${testStoreEngine()})`, () => {
  it('bootstraps measurement jobs with current timestamps without stealing existing holds', async () => {
    const f = await fixture()
    const other = asWorkspaceId('ws_charge_upgrade_other')
    const fresh = asWorkspaceId('ws_charge_upgrade_fresh')
    await f.lifecycle.provision(other)
    await f.lifecycle.provision(fresh)
    const jobs = f.store.database.jobs
    await jobs.claim({
      workspace: WS,
      kind: 'usage.measure',
      key: WS,
      lane: 'worker',
      holder: 'upgrade-holder',
      holdMs: 60_000,
    })
    const held = await jobs.get(WS, 'usage.measure', WS)
    if (!held) throw new Error('measurement job missing')
    expect(held.holder).toBe('upgrade-holder')
    await f.store.database.queries.rootDb.run(
      sql`UPDATE jobs SET created_at = 1, updated_at = 0 WHERE workspace_id IN (${WS}, ${other}) AND kind = 'usage.measure'`,
    )
    await f.store.database.queries.rootDb.run(
      sql`DELETE FROM jobs WHERE workspace_id = ${fresh} AND kind = 'usage.measure' AND job_key = ${fresh}`,
    )
    await f.store.database.queries.rootDb.run(
      sql`UPDATE jobs SET due_at = ${Date.now() + 86_400_000}, parked_at = 1, attempt = 5, payload_json = ${JSON.stringify({ after: 'artifacts/a', blobBytes: 11, acceptedAtStart: 0, releasedAtStart: 0 })} WHERE workspace_id = ${other} AND kind = 'usage.measure' AND job_key = ${other}`,
    )
    const migrations = testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS
    const migration = migrations.find((entry) => entry.name.endsWith('_usage-upload-ownership'))
    if (!migration) throw new Error('ownership migration missing')
    const start = migration.sql.indexOf('INSERT INTO jobs')
    expect(start).toBeGreaterThan(0)
    const before = Date.now()
    await f.store.database.queries.rootDb.run(sql.raw(migration.sql.slice(start)))
    const after = Date.now()
    const updatedHeld = await jobs.get(WS, 'usage.measure', WS)
    const updatedParked = await jobs.get(other, 'usage.measure', other)
    const inserted = await jobs.get(fresh, 'usage.measure', fresh)
    expect(updatedHeld).toMatchObject({
      holder: held.holder,
      holdUntil: held.holdUntil,
      dueAt: held.dueAt,
      pendingDueAt: 0,
      payloadJson: null,
      revision: held.revision + 1,
      createdAt: 1,
    })
    expect(updatedParked).toMatchObject({
      dueAt: 0,
      holder: null,
      parkedAt: null,
      attempt: 0,
      payloadJson: null,
      createdAt: 1,
    })
    expect(inserted).toMatchObject({ dueAt: 0, holder: null, payloadJson: null })
    // Both conflict paths refresh job age; new rows also get a real creation
    // time. Zero/epoch timestamps would make immediate-job lag misleading.
    for (const timestamp of [
      updatedHeld?.updatedAt,
      updatedParked?.updatedAt,
      inserted?.createdAt,
      inserted?.updatedAt,
    ]) {
      expect(timestamp).toBeGreaterThanOrEqual(before - 1000)
      expect(timestamp).toBeLessThanOrEqual(after + 1000)
    }
  })

  it('immediately reuses an unmeasured upload charge without releasing a newer reservation twice', async () => {
    const f = await fixture()
    const old = blobKey('artifacts/old')
    const newer = blobKey('artifacts/newer')
    await f.upload(old, 70, 100)
    await f.upload(newer, 30, 100)
    await f.remove([old], 70)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 30 })
    await f.upload(blobKey('artifacts/replacement'), 70, 100)
    await f.remove([old], 70)
    expect(await f.current()).toBe(100)
    await expect(f.upload(blobKey('artifacts/excess'), 1, 100)).rejects.toMatchObject({
      code: 'plan_limit_reached',
    })
  })

  it('frees measured storage immediately while preserving a newer reservation behind the cursor', async () => {
    const f = await fixture(1)
    const old = blobKey('transcripts/z')
    // Raw blobs have no upload receipt; their measured snapshot still owns their charge.
    await f.files.put(blobKey('artifacts/a'), new Uint8Array(11))
    await f.files.put(old, new Uint8Array(70))
    await f.run()
    await f.run()
    await f.run()
    await f.run()
    await f.upload(blobKey('artifacts/0'), 30)
    const limit = await f.current()
    await f.remove([old], 70)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 11, acceptedUploadBytes: 30 })
    await f.upload(blobKey('artifacts/replacement'), 70, limit)
    await f.remove([old], 70)
    expect(await f.current()).toBe(limit)
    await expect(f.upload(blobKey('artifacts/excess'), 1, limit)).rejects.toMatchObject({
      code: 'plan_limit_reached',
    })
    for (let page = 0; page < 4; page++) await f.run()
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 111, acceptedUploadBytes: 0 })
  })

  it('credits only the requested prefix and keeps adjacent keys charged', async () => {
    const f = await fixture()
    await f.upload(blobKey('artifacts/a/file'), 70)
    await f.upload(blobKey('artifacts/ab/file'), 30)
    await f.run()
    const limit = await f.current()
    await f.remove({ prefix: blobKey('artifacts/a') }, 70)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 30, acceptedUploadBytes: 0 })
    await f.upload(blobKey('artifacts/replacement'), 70, limit)
    await f.remove({ prefix: blobKey('artifacts/a') }, 70)
    expect(await f.current()).toBe(limit)
  })

  it('transfers mixed measured and accepted charges when chunks become one artifact', async () => {
    const f = await fixture()
    const old = blobKey('artifacts/staged/0')
    const newer = blobKey('artifacts/staged/1')
    const destination = blobKey('artifacts/final/file')
    await f.upload(old, 70)
    await f.run()
    await f.upload(newer, 30)
    await f.files.put(destination, new Uint8Array(100))
    await f.lifecycle.moveUploadBytes(WS, 100, { prefix: blobKey('artifacts/staged') }, destination)
    await f.files.delete(old)
    await f.files.delete(newer)
    // The destination holds all of it as a reservation: a listing under way leaves it alone.
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 100 })
    await f.remove([destination], 100)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 0 })
    await f.remove([destination], 100)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 0 })
  })

  it('does not credit an unknown key from somebody else’s baseline or reservation', async () => {
    const f = await fixture()
    await f.upload(blobKey('artifacts/measured'), 70)
    await f.run()
    await f.upload(blobKey('artifacts/new'), 30)
    const current = await f.current()
    await f.remove([blobKey('artifacts/unknown')], 5000)
    expect(await f.current()).toBe(current)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 70, acceptedUploadBytes: 30 })
  })

  it('reserves only the actual bytes beyond the same key’s published charge', async () => {
    const f = await fixture()
    const key = blobKey('artifacts/growing')
    await f.files.put(key, new Uint8Array(40))
    await f.run()
    const current = await f.current()
    await f.files.put(key, new Uint8Array(100))
    await expect(f.lifecycle.reserveUploadBytes(WS, 100, current + 59, key)).resolves.toEqual({
      ok: false,
      current,
    })
    expect(await f.current()).toBe(current)
    await expect(f.lifecycle.reserveUploadBytes(WS, 100, current + 60, key)).resolves.toEqual({
      ok: true,
    })
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 40, acceptedUploadBytes: 60 })
    expect(await f.current()).toBe(current + 60)
    await f.remove([key], 100)
    expect(await f.current()).toBe(current - 40)
    await f.remove([key], 100)
    expect(await f.current()).toBe(current - 40)
  })

  it('counts no charge of a generation the previous build left, and removes it in batches', async () => {
    const f = await fixture()
    const key = blobKey('artifacts/observed')
    const kept = blobKey('artifacts/kept')
    await f.upload(kept, 70)
    await f.run()
    await f.upload(blobKey('artifacts/new'), 30)
    // That build wrote a whole new generation per pass: one it replaced, one it abandoned.
    await f.store.database.queries.rootDb.run(
      sql`UPDATE workspace_usage SET measured_upload_generation = 5, upload_generation = 9 WHERE workspace_id = ${WS}`,
    )
    await f.store.database.queries.rootDb.run(
      sql`UPDATE workspace_upload_charges SET generation = CASE WHEN kind = 'measured' THEN 5 ELSE 9 END WHERE workspace_id = ${WS}`,
    )
    for (const [kind, generation] of [
      ['measured', 4],
      ['measured', 7],
      ['reserved', 3],
    ] as const)
      await f.store.database.queries.rootDb.run(
        sql`INSERT INTO workspace_upload_charges (workspace_id, storage_key, kind, generation, bytes) VALUES (${WS}, ${key}, ${kind}, ${generation}, 100)`,
      )
    expect(await f.charges.credits(WS, 5, [key])).toEqual({ accepted: 0, measured: 0 })
    const current = await f.current()
    await expect(f.lifecycle.reserveUploadBytes(WS, 100, current + 99, key)).resolves.toEqual({
      ok: false,
      current,
    })
    expect(
      await f.store.database.queries.createOrJoinTransaction(() => f.charges.prune(WS, 5, 9, 1)),
    ).toBe(1)
    await f.run(USAGE_PRUNE_JOB.kind)
    expect(await f.charges.prune(WS, 5, 9, 10)).toBe(0)
    expect(await f.charges.totals(WS, 5)).toEqual({ measured: 70, accepted: 30 })
    await f.remove([kept], 70)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 30 })
  })

  it('does not borrow published admission credit from another key or workspace', async () => {
    const f = await fixture()
    const key = blobKey('artifacts/measured')
    const other = asWorkspaceId('ws_charge_admission_other')
    await f.lifecycle.provision(other)
    await f.files.put(key, new Uint8Array(100))
    await f.run()
    const current = await f.current()
    await expect(
      f.lifecycle.reserveUploadBytes(WS, 100, current + 99, blobKey('artifacts/new')),
    ).resolves.toEqual({ ok: false, current })
    await expect(f.lifecycle.reserveUploadBytes(other, 100, 99, key)).resolves.toEqual({
      ok: false,
      current: 0,
    })
    expect(await f.current()).toBe(current)
    expect((await f.lifecycle.usageOf(other)).storedBytes).toBe(0)
  })

  it('keeps admission and prefix release statement counts fixed across upload sizes', async () => {
    const f = await fixture()
    for (const size of [1, 20]) {
      const admitted = await countStatements(f.store, () =>
        f.upload(blobKey(`artifacts/${size}/0`), 1),
      )
      expect(admitted.statements).toBe(5)
      for (let file = 1; file < size; file++)
        await f.upload(blobKey(`artifacts/${size}/${file}`), 1)
      const released = await countStatements(f.store, () =>
        f.remove({ prefix: blobKey(`artifacts/${size}`) }, size),
      )
      expect(released.statements).toBe(4)
    }
    expect(await f.current()).toBe(0)
  })

  it('writes four statements per listed page and seven per ownership transfer at any page size', async () => {
    const f = await fixture()
    for (const size of [1, 20]) {
      const prefix = blobKey(`artifacts/transfer/${size}`)
      const entries = Array.from({ length: size }, (_, index) => ({
        key: blobKey(`${prefix}/${index}`),
        size: 1,
      })).sort((a, b) => (a.key < b.key ? -1 : 1))
      for (const entry of entries) await f.upload(entry.key, entry.size)
      const page = {
        after: undefined,
        through: blobKey(`${prefix}/zz`),
        before: 1,
        entries,
      }
      const listed = await countStatements(f.store, () => f.charges.reconcile(WS, 0, page))
      expect(listed.statements).toBe(4)
      expect(listed.result).toEqual({ accepted: -size, measured: size })
      await f.usage.adjust(WS, listed.result)
      const destination = blobKey(`artifacts/composed/${size}`)
      const moved = await countStatements(f.store, () =>
        f.lifecycle.moveUploadBytes(WS, size, { prefix }, destination),
      )
      expect(moved.statements).toBe(7)
      const keys = entries.map((entry) => entry.key)
      expect(await f.charges.credits(WS, 0, keys)).toEqual({ accepted: 0, measured: 0 })
      expect(await f.charges.credits(WS, 0, [destination])).toEqual({ accepted: size, measured: 0 })
      await f.lifecycle.releaseUploadBytes(WS, size, [destination])
    }
    expect(await f.current()).toBe(0)
  })

  it('writes only the rows a listing changed', async () => {
    const f = await fixture()
    const entries = Array.from({ length: 300 }, (_, index) => ({
      key: blobKey(`artifacts/page/${String(index).padStart(4, '0')}`),
      size: index,
    }))
    const page = { after: undefined, through: undefined, before: 1, entries }
    const rows = async () =>
      (await f.store.database.queries.rootDb.all(
        testStoreEngine() === 'pg'
          ? sql`SELECT storage_key AS key, xmin::text || ctid::text AS version FROM workspace_upload_charges ORDER BY storage_key`
          : sql`SELECT storage_key AS key, rowid || ':' || bytes AS version FROM workspace_upload_charges ORDER BY storage_key`,
      )) as { key: string; version: string }[]
    const written = async (listed: typeof entries) => {
      const changes = async () =>
        testStoreEngine() === 'pg'
          ? 0
          : (
              (await f.store.database.queries.rootDb.all(sql`SELECT total_changes() AS n`)) as {
                n: number
              }[]
            )[0]?.n
      const before = new Map((await rows()).map((row) => [row.key, row.version]))
      const from = await changes()
      const change = await f.charges.reconcile(WS, 0, { ...page, entries: listed })
      const to = await changes()
      const after = new Map((await rows()).map((row) => [row.key, row.version]))
      const keys = [...new Set([...before.keys(), ...after.keys()])]
      const touched = keys.filter((key) => before.get(key) !== after.get(key))
      if (testStoreEngine() !== 'pg') expect((to ?? 0) - (from ?? 0)).toBe(touched.length)
      return { change, touched }
    }
    expect((await written(entries)).touched).toHaveLength(300)
    expect(await written(entries)).toEqual({ change: { accepted: 0, measured: 0 }, touched: [] })
    const [, second, third] = entries
    if (!second || !third) throw new Error('no entries')
    const grown = { key: third.key, size: 1000 }
    expect(
      await written(entries.filter((e) => e !== second).map((e) => (e === third ? grown : e))),
    ).toEqual({ change: { accepted: 0, measured: 997 }, touched: [second.key, third.key] })
  })

  it('does not charge a moved file twice when a listing saw its copy first', async () => {
    const f = await fixture()
    const source = blobKey('pending-uploads/a')
    const destination = blobKey('artifacts/a')
    await f.upload(source, 70)
    await f.files.put(destination, new Uint8Array(70))
    await f.run()
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 140 })
    await f.lifecycle.moveUploadBytes(WS, 70, [source], destination)
    await f.files.delete(source)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 70 })
    // The move repeats after a crash: nothing is left to transfer.
    await f.lifecycle.moveUploadBytes(WS, 70, [source], destination)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 70 })
  })

  it('keeps a file moved during a listing that did not see it', async () => {
    const f = await fixture()
    const source = blobKey('pending-uploads/a')
    const destination = blobKey('artifacts/a')
    await f.upload(source, 70)
    await f.run()
    const list = f.files.list.bind(f.files)
    vi.spyOn(f.files, 'list').mockImplementationOnce(async function* (...args) {
      yield* list(...args)
      await f.files.put(destination, new Uint8Array(70))
      await f.lifecycle.moveUploadBytes(WS, 70, [source], destination)
      await f.files.delete(source)
    })
    await f.run()
    expect(await f.current()).toBe(70 + ((await f.usage.read(WS))?.storedRowBytes ?? 0))
    await f.run()
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 70, acceptedUploadBytes: 0 })
  })

  it('spares a key written again between its deletion and the release', async () => {
    const f = await fixture()
    const key = blobKey('pending-uploads/a')
    await f.upload(key, 70)
    await f.run()
    const before = await f.lifecycle.uploadGenerationOf(WS)
    await f.files.delete(key)
    await f.upload(blobKey('artifacts/a'), 70)
    await f.files.put(key, new Uint8Array(70))
    await f.lifecycle.moveUploadBytes(WS, 70, [blobKey('artifacts/a')], key)
    await f.lifecycle.releaseUploadBytes(WS, 0, [key], before)
    expect(await f.charges.credits(WS, 0, [key])).toEqual({ accepted: 70, measured: 0 })
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 70 })
  })

  it('keeps retained backup bytes charged until physical deletion, then frees room immediately', async () => {
    vi.stubEnv('PODIUM_BLOB_DELETE_DELAY_DAYS', '1')
    const f = await fixture()
    const owner = asUserId('upload-owner')
    const requestedAt = Date.now() + 2000
    const pending = new PendingUploadStore({
      files: f.files,
      records: f.store.pendingUploads,
      deletions: {
        ...blobDeletionsFor(f.store, f.files),
        delete: (targets) =>
          deleteBlobsLater(f.store, WS, targets, { delayDays: 1, now: () => requestedAt }),
      },
      uploadBytes: storedByteUploads(WS, f.lifecycle),
    })
    const held = await pending.put({
      ownerUserId: owner,
      filename: 'retained.txt',
      mediaType: 'text/plain',
      bytes: new Uint8Array(70),
    })
    await f.run()
    const limit = await f.current()
    // Keep the request beyond the timestamp ambiguity window of object stores.
    expect(await pending.discard(held.id, owner)).toBe(true)
    expect(await pending.bytes(held)).toHaveLength(70)
    expect(await f.current()).toBe(limit)
    await expect(f.upload(blobKey('artifacts/too-soon'), 1, limit)).rejects.toMatchObject({
      code: 'plan_limit_reached',
    })
    const kinds = createJobKinds()
    const deletion = defineBlobDeletionJob(kinds, () => requestedAt + 86_400_001)
    const result = await runJobNow(f.store.database, kinds, {
      kind: deletion.kind,
      workspace: WS,
      key: '',
    })
    expect(result?.error).toBeUndefined()
    expect(await pending.bytes(held)).toBeUndefined()
    await f.upload(blobKey('artifacts/replacement'), 70, limit)
    expect(await f.current()).toBe(limit)
  })

  it('purges at most 5000 ownership rows per statement and leaves another workspace intact', async () => {
    const f = await fixture()
    const other = asWorkspaceId('ws_charge_purge_other')
    await f.lifecycle.provision(other)
    const entries = Array.from({ length: 5001 }, (_, index) => ({
      key: blobKey(`artifacts/purge/${index}`),
      size: 1,
    }))
    const all = { after: undefined, through: undefined, before: 0 }
    await f.charges.reconcile(WS, 0, { ...all, entries })
    const otherKey = blobKey('artifacts/purge/0')
    await f.charges.reconcile(other, 0, { ...all, entries: [{ key: otherKey, size: 70 }] })
    const first = await countStatements(f.store, () => f.charges.purge(WS))
    expect(first.statements).toBe(1)
    expect(first.result).toBe(5000)
    expect(await f.charges.purge(WS)).toBe(1)
    expect(await f.charges.purge(WS)).toBe(0)
    expect(await f.charges.credits(other, 0, [otherKey])).toEqual({
      accepted: 0,
      measured: 70,
    })
  })
})
