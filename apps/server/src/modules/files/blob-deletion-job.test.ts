import { type BlobStore, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asUserId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { currentScope } from '../../store/executor/context'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import { PendingUploadStore } from '../issues/pending-uploads'
import { createJobKinds } from '../jobs/kinds'
import { blobDeleteDelayDays } from './blob-delete-delay'
import { defineBlobDeletionJob } from './blob-deletion-job'
import { BLOB_DELETE_DUE } from './blob-deletion-ref'
import { blobDeletionsFor, deleteBlobsLater } from './delete-blobs-later'
import { bindFileJobStorage } from './job-storage'
import { auditWorkspaceFiles } from './orphan-audit'

const DAY = 86_400_000
const opened: SessionStore[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const store of opened.splice(0)) await store.close()
})

async function fixture(roundModifiedTime = false) {
  let clock = 1_000
  const store = await openTestStore(':memory:')
  opened.push(store)
  const source = new MemoryBlobStorage(new MemoryBucket({ now: () => clock }))
  const raw = source.forWorkspace(store.workspaceId)
  const calls: string[] = []
  const outside = (call: string) => {
    expect(currentScope().kind, call).not.toBe('transaction')
    calls.push(call)
  }
  const files: BlobStore = {
    conditionalWrites: raw.conditionalWrites,
    put: async (key, body, options) => {
      outside('put')
      return await raw.put(key, body, options)
    },
    copy: async (from, to, options) => {
      outside('copy')
      await raw.copy(from, to, options)
    },
    get: async (key, range) => {
      outside('get')
      return await raw.get(key, range)
    },
    head: async (key) => {
      outside('head')
      return await raw.head(key)
    },
    delete: async (key) => {
      outside('delete')
      await raw.delete(key)
    },
    list: async function* (prefix, options) {
      outside('list')
      for await (const entry of raw.list(prefix, options))
        yield roundModifiedTime
          ? { ...entry, modifiedAt: Math.floor(entry.modifiedAt / 1_000) * 1_000 }
          : entry
    },
  }
  const storage = { forWorkspace: () => files }
  bindFileJobStorage(store.database, storage, { runWriter: async (fn) => await fn() })
  const kinds = createJobKinds()
  defineBlobDeletionJob(kinds, () => clock)
  const run = async () => {
    const result = await runJobNow(store.database, kinds, {
      kind: BLOB_DELETE_DUE.kind,
      workspace: store.workspaceId,
    })
    expect(result?.outcome).not.toBe('failed')
    return result
  }
  return {
    store,
    files,
    raw,
    storage,
    calls,
    run,
    at: (at: number) => {
      clock = at
    },
    queue: async (targets: Parameters<typeof deleteBlobsLater>[2], days = 14) =>
      await deleteBlobsLater(store, store.workspaceId, targets, {
        delayDays: days,
        now: () => clock,
      }),
    put: async (key: string) => {
      await files.put(blobKey(key), new Uint8Array([1]))
    },
    job: async () => await store.database.jobs.get(store.workspaceId, BLOB_DELETE_DUE.kind, ''),
  }
}

describe('ordinary file retention', () => {
  it('enqueues a batch and its job in two statements at 5 and 200 keys', async () => {
    const f = await fixture()
    for (const size of [5, 200]) {
      const keys = Array.from({ length: size }, (_, i) => blobKey(`artifacts/i/a/${i}`))
      await f.store.transact(async () => {
        const tally = await countStatements(f.store, () => f.queue(keys))
        expect(tally.statements).toBe(2)
      })
    }
  })
  it('defaults to immediate deletion and validates the shared retention setting', () => {
    expect(blobDeleteDelayDays({})).toBe(0)
    expect(blobDeleteDelayDays({ PODIUM_BLOB_DELETE_DELAY_DAYS: '14' })).toBe(14)
    for (const value of ['-1', '1.5', 'oops', 'Infinity']) {
      expect(() => blobDeleteDelayDays({ PODIUM_BLOB_DELETE_DELAY_DAYS: value })).toThrow()
    }
  })

  it('delay 0 deletes only after commit, with no storage call inside the transaction', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    f.calls.length = 0
    await f.store.transact(async () => {
      await f.queue([key], 0)
      expect(f.calls).toEqual([])
    })
    expect(f.calls).toEqual(['delete'])
    expect(await f.raw.head(key)).toBeUndefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect(await f.job()).toBeUndefined()
  })

  it('a rollback cancels an immediate after-commit delete', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    await expect(
      f.store.transact(async () => {
        await f.queue([key], 0)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await f.raw.head(key)).toBeDefined()
  })

  it('delay 14 commits the request with its caller, and removes bytes only when due', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    f.at(2_000)
    f.calls.length = 0
    await f.store.transact(async () => {
      await f.queue([key])
      expect(await f.store.blobDeletions.due(Number.MAX_SAFE_INTEGER)).toEqual([
        { key, isPrefix: false, requestedAt: 2_000, dueAt: 2_000 + 14 * DAY },
      ])
      expect(f.calls).toEqual([])
    })
    expect(await f.raw.head(key)).toBeDefined()
    expect((await f.job())?.dueAt).toBe(2_000 + 14 * DAY)
    f.at(2_000 + 14 * DAY - 1)
    await f.run()
    expect(await f.raw.head(key)).toBeDefined()
    f.at(2_000 + 14 * DAY)
    await f.run()
    expect(await f.raw.head(key)).toBeUndefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect(await f.job()).toBeUndefined()
    await f.run() // A replay with no requests is harmless.
  })

  it('a rolled-back caller leaves neither a delayed request nor a job', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    await expect(
      f.store.transact(async () => {
        await f.queue([key])
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await f.raw.head(key)).toBeDefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect(await f.job()).toBeUndefined()
  })

  it('keeps an object rewritten after the request and removes its queue row', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    f.at(2_000)
    await f.queue([key])
    f.at(3_000)
    await f.put(key)
    f.at(2_000 + 14 * DAY)
    await f.run()
    expect(await f.raw.head(key)).toBeDefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
  })

  it('keeps a rewrite in the request second when storage rounds modification times', async () => {
    const f = await fixture(true),
      key = blobKey('artifacts/i/a/file')
    await f.put(key)
    f.at(1_500)
    await f.queue([key])
    f.at(1_800)
    await f.put(key)
    f.at(1_500 + 14 * DAY)
    await f.run()
    expect(await f.raw.head(key)).toBeDefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
  })

  it('deletes every due prefix member in batches of 500, keeping rewrites and adjacent keys', async () => {
    const f = await fixture(),
      prefix = blobKey('artifacts/i/a')
    for (let i = 0; i < 503; i++) await f.put(`${prefix}/${String(i).padStart(4, '0')}`)
    await f.put('artifacts/i/adjacent/file')
    f.at(2_000)
    await f.queue({ prefix })
    f.at(3_000)
    await f.put(`${prefix}/0001`)
    f.at(2_000 + 14 * DAY)
    await f.run()
    expect(await f.raw.head(blobKey(`${prefix}/0502`))).toBeDefined()
    expect((await f.job())?.payloadJson).toContain('0499')
    await f.run()
    const remaining = []
    for await (const entry of f.raw.list(prefix)) remaining.push(entry.key)
    expect(remaining).toEqual([`${prefix}/0001`])
    expect(await f.raw.head(blobKey('artifacts/i/adjacent/file'))).toBeDefined()
    expect(await f.job()).toBeUndefined()
  })

  it('re-arms the workspace job at its earliest remaining request', async () => {
    const f = await fixture()
    await f.put('artifacts/i/a/one')
    await f.put('artifacts/i/a/two')
    f.at(2_000)
    await f.queue([blobKey('artifacts/i/a/one')])
    f.at(4_000)
    await f.queue([blobKey('artifacts/i/a/two')])
    expect((await f.job())?.dueAt).toBe(2_000 + 14 * DAY)
    f.at(2_000 + 14 * DAY)
    await f.run()
    expect((await f.job())?.dueAt).toBe(4_000 + 14 * DAY)
  })

  it('drains at most 500 exact requests per pass and removes their rows in batches', async () => {
    const f = await fixture()
    const keys = Array.from({ length: 503 }, (_, i) =>
      blobKey(`artifacts/i/a/${String(i).padStart(4, '0')}`),
    )
    for (const key of keys) await f.put(key)
    f.at(2_000)
    await f.queue(keys)
    f.at(2_000 + 14 * DAY)
    f.calls.length = 0
    await f.run()
    expect(f.calls.filter((call) => call === 'delete')).toHaveLength(500)
    expect(await f.store.blobDeletions.due(Number.MAX_SAFE_INTEGER)).toHaveLength(3)
    await f.run()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect(await f.job()).toBeUndefined()
    const remaining = []
    for await (const entry of f.raw.list(blobKey('artifacts/i/a'))) remaining.push(entry.key)
    expect(remaining).toEqual([])
  })

  it('bounds and resumes an exact-key metadata search without deleting neighboring objects', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/zzzz')
    for (let i = 0; i < 501; i++) await f.put(`artifacts/i/a/${String(i).padStart(4, '0')}`)
    await f.put(key)
    f.at(2_000)
    await f.queue([key])
    f.at(2_000 + 14 * DAY)
    f.calls.length = 0
    await f.run()
    expect(f.calls).toEqual(['list'])
    expect(await f.raw.head(key)).toBeDefined()
    expect((await f.job())?.payloadJson).toContain('0499')
    await f.run()
    expect(await f.raw.head(key)).toBeUndefined()
    expect(await f.raw.head(blobKey('artifacts/i/a/0000'))).toBeDefined()
    expect(await f.raw.head(blobKey('artifacts/i/a/0500'))).toBeDefined()
    expect(await f.job()).toBeUndefined()
  })

  it('an old finish cannot remove a newer request for the same key', async () => {
    const f = await fixture(),
      key = blobKey('artifacts/i/a/file')
    f.at(2_000)
    await f.queue([key])
    const old = await f.store.blobDeletions.due(Number.MAX_SAFE_INTEGER)
    f.at(3_000)
    await f.queue([key])
    await f.store.blobDeletions.remove(old)
    const rows = await f.store.blobDeletions.due(Number.MAX_SAFE_INTEGER)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.requestedAt).toBe(3_000)
    expect(rows[0]?.dueAt).toBe(3_000 + 14 * DAY)
  })

  it('the orphan audit does not report pending exact keys or prefix members', async () => {
    const f = await fixture()
    await f.put('artifacts/i/a/one')
    await f.put('artifacts/i/b/two')
    f.at(2_000)
    await f.queue([blobKey('artifacts/i/a/one')])
    await f.queue({ prefix: blobKey('artifacts/i/b') })
    f.at(3 * DAY)
    const report = await auditWorkspaceFiles(
      f.storage,
      f.store.workspaceId,
      {
        references: f.store.fileAudit,
        pending: f.store.blobDeletions,
        deletions: blobDeletionsFor(f.store),
      },
      { now: () => 3 * DAY },
    )
    expect(report.roots.artifacts.orphans).toBe(0)
    expect(report.roots.artifacts.referenced).toBe(2)
  })

  it('discarding an upload commits its row removal and retention request together', async () => {
    vi.stubEnv('PODIUM_BLOB_DELETE_DELAY_DAYS', '14')
    const f = await fixture(),
      owner = asUserId('alice')
    const uploads = new PendingUploadStore({
      files: f.files,
      records: f.store.pendingUploads,
      deletions: blobDeletionsFor(f.store),
    })
    const upload = await uploads.put({
      ownerUserId: owner,
      filename: 'file.txt',
      mediaType: 'text/plain',
      bytes: new Uint8Array([1]),
    })
    await expect(
      f.store.transact(async () => {
        expect(await uploads.discard(upload.id, owner)).toBe(true)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await uploads.meta(upload.id)).toBeDefined()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect(await uploads.discard(upload.id, owner)).toBe(true)
    expect(await uploads.meta(upload.id)).toBeUndefined()
    expect(await f.raw.head(uploads.fileKey(upload))).toBeDefined()
    expect(await f.store.blobDeletions.nextDue()).toBeDefined()
  })
})
