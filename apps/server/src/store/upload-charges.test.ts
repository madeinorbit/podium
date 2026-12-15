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
  const measure = defineUsageMeasureJob(kinds, { maxItems })
  const run = async (kind = measure.kind) => {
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
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 70, acceptedUploadBytes: 30 })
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

  it.each([
    'unfinished',
    'stale',
  ] as const)('does not grant credit for %s measurement charges', async (state) => {
    const f = await fixture(1)
    const key = blobKey('artifacts/observed')
    await f.files.put(key, new Uint8Array(100))
    await f.run()
    if (state === 'stale') {
      await f.files.delete(key)
      // Abandon the observed page and publish a fresh empty generation. The
      // old ownership row remains until the independently scheduled prune job.
      await f.lifecycle.releaseUploadBytes(WS, 0, [blobKey('artifacts/unknown')])
      await f.run()
    }
    expect(await f.charges.credits(WS, 1, [key])).toMatchObject({ measured: 100 })
    expect(await f.usage.read(WS)).toMatchObject({
      measuredUploadGeneration: state === 'stale' ? 2 : 0,
    })
    const current = await f.current()
    await expect(f.lifecycle.reserveUploadBytes(WS, 100, current + 99, key)).resolves.toEqual({
      ok: false,
      current,
    })
    expect(await f.current()).toBe(current)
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

  it('prunes old snapshots in bounded batches without removing live charge ownership', async () => {
    const f = await fixture()
    const old = blobKey('artifacts/measured')
    const newer = blobKey('artifacts/new')
    await f.upload(old, 70)
    await f.run()
    await f.run()
    await f.upload(newer, 30)
    const row = await f.usage.read(WS)
    if (!row) throw new Error('missing usage')
    await f.store.database.queries.createOrJoinTransaction(async () => {
      expect(await f.charges.prune(WS, row.measuredUploadGeneration, row.uploadGeneration, 1)).toBe(
        1,
      )
    })
    expect(await f.charges.credits(WS, row.measuredUploadGeneration, [old, newer])).toEqual({
      measured: 70,
      accepted: 30,
    })
    await f.run(USAGE_PRUNE_JOB.kind)
    expect(await f.charges.credits(WS, row.measuredUploadGeneration, [old, newer])).toEqual({
      measured: 70,
      accepted: 30,
    })
    await f.remove([old], 70)
    expect(await f.usage.read(WS)).toMatchObject({ storedBlobBytes: 0, acceptedUploadBytes: 30 })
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
      expect(released.statements).toBe(5)
    }
    expect(await f.current()).toBe(0)
  })

  it('reclaims abandoned pages while preserving the published baseline and current page', async () => {
    const f = await fixture(1)
    const first = blobKey('artifacts/a')
    const last = blobKey('transcripts/z')
    await f.upload(first, 70)
    await f.upload(last, 30)
    await f.run()
    await f.run()
    await f.run()
    for (let pass = 0; pass < 3; pass++) {
      await f.run()
      await f.lifecycle.releaseUploadBytes(WS, 0, [blobKey('artifacts/unknown')])
    }
    const usage = await f.usage.read(WS)
    if (!usage) throw new Error('missing usage')
    const removed = await f.store.database.queries.createOrJoinTransaction(
      async () =>
        await f.charges.prune(WS, usage.measuredUploadGeneration, usage.uploadGeneration, 10),
    )
    expect(removed).toBe(4)
    expect(await f.charges.credits(WS, usage.measuredUploadGeneration, [first, last])).toEqual({
      measured: 100,
      accepted: 0,
    })
    expect(
      await f.charges.prune(WS, usage.measuredUploadGeneration, usage.uploadGeneration, 10),
    ).toBe(0)
  })

  it('writes one statement per observed page and five per ownership transfer at any page size', async () => {
    const f = await fixture()
    for (const size of [1, 20]) {
      const prefix = blobKey(`artifacts/transfer/${size}`)
      const entries = Array.from({ length: size }, (_, index) => ({
        key: blobKey(`${prefix}/${index}`),
        size: 1,
      }))
      for (const entry of entries) await f.upload(entry.key, entry.size)
      const observed = await countStatements(f.store, () => f.charges.observe(WS, 1, entries))
      expect(observed.statements).toBe(1)
      const destination = blobKey(`artifacts/composed/${size}`)
      const moved = await countStatements(f.store, () =>
        f.lifecycle.moveUploadBytes(WS, size, { prefix }, destination),
      )
      expect(moved.statements).toBe(5)
      expect(
        await f.charges.credits(
          WS,
          0,
          entries.map((entry) => entry.key),
        ),
      ).toEqual({
        accepted: 0,
        measured: 0,
      })
      expect(await f.charges.credits(WS, 0, [destination])).toEqual({
        accepted: size,
        measured: 0,
      })
      await f.lifecycle.releaseUploadBytes(WS, size, [destination])
    }
    expect(await f.current()).toBe(0)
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
    await f.charges.observe(WS, 0, entries)
    const otherKey = blobKey('artifacts/purge/0')
    await f.charges.observe(other, 0, [{ key: otherKey, size: 70 }])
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
