import { randomUUID } from 'node:crypto'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asArtifactId, asIssueId, asMachineId, asUserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composedLedgerOf } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { spanOpen } from '../../store/executor/executor'
import { TransactionFault, TransactionFaultError } from '../../test-support/effect-once'
import { issueRowFixture } from '../../test-support/issue-row'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedRows } from '../../test-support/seed-rows'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { IssueArtifactStore } from '../issues/artifact-store'
import { PendingUploadStore } from '../issues/pending-uploads'
import { IssueRefusal } from '../issues/service/refusal'
import { createJobKinds, type JobRunContext } from '../jobs/kinds'
import { bindFileJobStorage } from './job-storage'
import { claimChatUploads, releaseChatUploads } from './upload-move'
import { defineUploadMoveJob } from './upload-move-job'
import { UPLOAD_MOVE_TIMEOUT, UPLOAD_MOVE_WAIT_MS } from './upload-move-refs'

const ISSUE = asIssueId('iss_upload_move')
const OWNER = asUserId('upload-owner')
const ARTIFACT = asArtifactId('upload1')
const stopped = new Error('holder lost')
const stores: SessionStore[] = []
const handles = new WeakMap<object, Map<string, BlobStore>>()
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const store of stores.splice(0)) await store.close()
})

async function fixture(given?: SessionStore, storage = new MemoryBlobStorage()) {
  const store = given ?? (await openTestStore(':memory:'))
  if (!given) stores.push(store)
  const machineId = asMachineId('upload-machine')
  await seedRows(store, async () => {
    await store.machines.upsertMachine({
      id: machineId,
      name: 'Upload tests',
      hostname: 'upload-tests',
      tokenHash: 'test-hash',
      ownerUserId: OWNER,
    })
    await store.repos.addRepo('/upload-move', machineId)
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRowFixture({
        id: ISSUE,
        repoId: null,
        repoPath: '/upload-move',
        machineId,
        parentId: null,
        ownerUserId: OWNER,
        createdByActor: OWNER,
        createdByOnBehalfOf: OWNER,
        seq: 1,
        worktreePath: null,
        stage: 'backlog',
        panel: null,
      }),
    )
  })
  await testRecordWritingStores(store.database, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
  const inner = storage.forWorkspace(store.workspaceId)
  let hook: ((op: 'copy' | 'delete') => Promise<void>) | undefined
  const io = () => expect(spanOpen()).toBe(false)
  const files: BlobStore = {
    conditionalWrites: inner.conditionalWrites,
    head: async (...args) => {
      io()
      return await inner.head(...args)
    },
    get: async (...args) => {
      io()
      return await inner.get(...args)
    },
    put: async (...args) => {
      io()
      return await inner.put(...args)
    },
    list: (...args) => {
      io()
      return inner.list(...args)
    },
    copy: async (...args) => {
      io()
      const result = await inner.copy(...args)
      await hook?.('copy')
      return result
    },
    delete: async (...args) => {
      io()
      const result = await inner.delete(...args)
      await hook?.('delete')
      return result
    },
  }
  const byWorkspace = handles.get(store.database) ?? new Map<string, BlobStore>()
  handles.set(store.database, byWorkspace)
  byWorkspace.set(store.workspaceId, files)
  bindFileJobStorage(
    store.database,
    { forWorkspace: (ws) => byWorkspace.get(ws) ?? storage.forWorkspace(ws) },
    { runWriter: async (run) => await run() },
  )
  const pending = new PendingUploadStore({ files, records: store.pendingUploads })
  const row = {
    id: '00000000-8109-4000-8000-000000000001',
    entry: 'file.txt',
    size: 3,
    createdAt: Date.now(),
    ownerUserId: OWNER,
    filename: 'file.txt',
    mediaType: 'text/plain',
  }
  await files.put(pending.fileKey(row), new Uint8Array([1, 2, 3]))
  await store.pendingUploads.insert(row)
  const artifactKey = blobKey(`artifacts/${ISSUE}/${ARTIFACT}/file.txt`)
  const kinds = createJobKinds()
  const kind = defineUploadMoveJob(kinds)
  const abort = new AbortController()
  const fault = new TransactionFault()
  const transaction = fault.wrap(async (fn) => await store.transact(fn))
  const run = async (controller = new AbortController(), uploadId = row.id) => {
    const write = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (controller.signal.aborted) throw stopped
      return await transaction(fn)
    }
    const ctx: JobRunContext<undefined> = {
      kind: kind.kind,
      key: uploadId,
      workspaceId: store.workspaceId,
      store,
      database: store.database,
      machine: undefined,
      services: undefined,
      machineQueries: undefined,
      identity: undefined,
      payload: undefined,
      attempt: 1,
      maxItems: 1,
      signal: controller.signal,
      checkpoint: write,
      commit: async (fn) => {
        await write(fn)
        return undefined
      },
    }
    return await kind.run(ctx)
  }
  const begin = async () => {
    expect(await store.pendingUploads.beginClaim(row.id, ISSUE, ARTIFACT)).toBe(true)
  }
  const places = async () =>
    Number((await inner.head(pending.fileKey(row))) !== undefined) +
    Number((await inner.head(artifactKey)) !== undefined)
  return {
    store,
    row,
    pending,
    files,
    inner,
    kind,
    kinds,
    abort,
    fault,
    run,
    begin,
    places,
    artifactKey,
    hook: (next: typeof hook) => {
      hook = next
    },
    claim: () => claimChatUploads(store, ISSUE, [{ uploadId: row.id, ownerUserId: OWNER }]),
  }
}

describe('durable chat upload moves', () => {
  it('retains the source and commits its delayed deletion with a completed move', async () => {
    vi.stubEnv('PODIUM_BLOB_DELETE_DELAY_DAYS', '14')
    const f = await fixture()
    await f.begin()
    // A failed finish rolls back both the move state and the deletion request.
    const enqueue = f.store.blobDeletions.enqueue.bind(f.store.blobDeletions)
    const spy = vi
      .spyOn(f.store.blobDeletions, 'enqueue')
      .mockImplementationOnce(async (...args) => {
        await enqueue(...args)
        f.fault.arm()
      })
    await expect(f.run()).rejects.toBeInstanceOf(TransactionFaultError)
    spy.mockRestore()
    expect(await f.store.blobDeletions.nextDue()).toBeUndefined()
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('claiming')
    await f.run()
    expect(await f.places()).toBe(2)
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBeUndefined()
    const rows = await f.store.blobDeletions.due(Number.MAX_SAFE_INTEGER)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.key).toBe(f.pending.fileKey(f.row))
    expect(rows[0]!.dueAt - rows[0]!.requestedAt).toBe(14 * 86_400_000)
  })
  it('is the sole held worker with the required recovery and retry limits', async () => {
    const f = await fixture()
    expect(f.kind).toMatchObject({
      kind: 'files.upload-move',
      lane: 'worker',
      maxItems: 1,
      held: true,
      holdMs: 15_000,
      retry: { limit: 5 },
      atLimit: 'park',
      keepHoldAtStop: true,
    })
  })

  for (const direction of ['claiming', 'releasing'] as const) {
    for (const step of ['copy', 'delete'] as const) {
      it(`resumes ${direction} after a holder dies after ${step}, keeping a copy`, async () => {
        const f = await fixture()
        await f.begin()
        if (direction === 'releasing') {
          await f.run()
          await f.store.pendingUploads.beginRelease(f.row.id, ISSUE, ARTIFACT)
          const writer = composedLedgerOf(f.store)!.writes.system('files.upload-move')
          await writer.commit({
            write: async (scope) => {
              for (const entry of (await f.store.issues.panel.read(ISSUE)).artifacts)
                await f.store.issues.panel.remove(scope, 'issuePanelArtifact', ISSUE, entry.id)
            },
          })
        }
        let stoppedOnce = false
        f.hook(async (op) => {
          expect(await f.places()).toBeGreaterThan(0)
          if (op === step && !stoppedOnce) {
            stoppedOnce = true
            f.abort.abort()
          }
        })
        await f.run(f.abort).catch((error) => {
          if (error !== stopped) throw error
        })
        if (direction === 'claiming') expect(await releaseChatUploads(f.store, ISSUE)).toBe(false)
        else await expect(f.claim()).rejects.toBeInstanceOf(IssueRefusal)
        expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe(direction)
        expect(await f.places()).toBeGreaterThan(0)
        f.hook(undefined)
        await f.run()
        expect(await f.places()).toBe(1)
        const row = await f.store.pendingUploads.get(f.row.id)
        expect(row?.move).toBeUndefined()
        expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(
          direction === 'claiming' ? 1 : 0,
        )
        expect(Boolean(row?.claimed)).toBe(direction === 'claiming')
      })
    }
  }

  for (const step of ['copy', 'delete'] as const) {
    it(`a replaced database hold after ${step} cannot finish; a new holder resumes`, async () => {
      const f = await fixture()
      await f.begin()
      let taken = false
      f.hook(async (op) => {
        expect(await f.places()).toBeGreaterThan(0)
        if (taken || op !== step) return
        taken = true
        const row = await f.store.database.jobs.get(f.store.workspaceId, f.kind.kind, f.row.id)
        if (!row?.holder) throw new Error('test worker holds no row')
        expect(await f.store.database.jobs.release({ ...row, holder: row.holder })).toBe(true)
        expect(await releaseChatUploads(f.store, ISSUE)).toBe(false)
      })
      const target = { workspace: f.store.workspaceId, kind: f.kind.kind, key: f.row.id }
      expect(
        (await runJobNow(f.store.database, f.kinds, { ...target, holder: 'stale-holder' }))
          ?.outcome,
      ).toBe('lost')
      expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('claiming')
      f.hook(undefined)
      expect(
        (await runJobNow(f.store.database, f.kinds, { ...target, holder: 'new-holder' }))?.outcome,
      ).toBe('done')
      expect(await f.places()).toBe(1)
      expect((await f.store.pendingUploads.get(f.row.id))?.move).toBeUndefined()
      expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(1)
    })
  }

  it('rolls back the panel and row together on TransactionFault after the storage delete', async () => {
    const f = await fixture()
    await f.begin()
    f.hook(async (op) => {
      if (op === 'delete') f.fault.arm()
    })
    await expect(f.run()).rejects.toBeInstanceOf(TransactionFaultError)
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('claiming')
    expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(0)
    expect(await f.places()).toBe(1)
    f.hook(undefined)
    await f.run()
    await f.run()
    expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(1)
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBeUndefined()
  })

  it('does not release a claiming upload; after completion it removes the panel and returns the bytes', async () => {
    const f = await fixture()
    await f.begin()
    expect(await releaseChatUploads(f.store, ISSUE)).toBe(false)
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('claiming')
    await f.run()
    const released = releaseChatUploads(f.store, ISSUE)
    await vi.waitFor(async () =>
      expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('releasing'),
    )
    expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(0)
    await expect(f.claim()).rejects.toBeInstanceOf(IssueRefusal)
    await f.run()
    expect(await released).toBe(true)
    expect(await f.places()).toBe(1)
    expect((await f.store.pendingUploads.get(f.row.id))?.claimed).toBeUndefined()
  })

  it('joins two claims without changing the stored artifact and wakes both from the worker commit', async () => {
    const f = await fixture()
    const a = f.claim(),
      b = f.claim()
    await vi.waitFor(async () =>
      expect((await f.store.pendingUploads.get(f.row.id))?.move).toBe('claiming'),
    )
    await f.run()
    await Promise.all([a, b])
    await f.claim()
    const row = await f.store.pendingUploads.get(f.row.id)
    expect(row?.move).toBeUndefined()
    expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(1)
  })

  it(
    'refuses all files after one 20 s bound with no worker, then succeeds on retry',
    async () => {
      const f = await fixture()
      const rows = [f.row]
      for (let i = 1; i < 3; i++)
        rows.push(
          await f.pending.put({
            ownerUserId: OWNER,
            filename: `${i}.txt`,
            mediaType: 'text/plain',
            bytes: new Uint8Array([i]),
          }),
        )
      const inputs = rows.map((row) => ({ uploadId: row.id, ownerUserId: OWNER }))
      const started = performance.now()
      const claim = claimChatUploads(f.store, ISSUE, inputs).catch((error) => error)
      await vi.waitFor(async () =>
        expect((await f.store.pendingUploads.get(rows[2]!.id))?.move).toBe('claiming'),
      )
      const error = await claim
      expect(performance.now() - started).toBeGreaterThanOrEqual(19_500)
      expect(performance.now() - started).toBeLessThan(25_000)
      expect(error).toBeInstanceOf(IssueRefusal)
      expect(error.message).toBe(UPLOAD_MOVE_TIMEOUT)
      for (const row of rows) {
        expect((await f.store.pendingUploads.get(row.id))?.move).toBe('claiming')
        expect(await f.inner.head(f.pending.fileKey(row))).toBeDefined()
        await f.run(undefined, row.id)
      }
      await claimChatUploads(f.store, ISSUE, inputs)
      expect((await f.store.issues.panel.read(ISSUE)).artifacts).toHaveLength(3)
    },
    UPLOAD_MOVE_WAIT_MS + 10_000,
  )

  it('rolls back all begin decisions when one file is refused', async () => {
    const f = await fixture()
    await expect(
      claimChatUploads(f.store, ISSUE, [
        { uploadId: f.row.id, ownerUserId: OWNER },
        { uploadId: randomUUID(), ownerUserId: OWNER },
      ]),
    ).rejects.toBeInstanceOf(IssueRefusal)
    expect((await f.store.pendingUploads.get(f.row.id))?.claimed).toBeUndefined()
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.kind.kind, f.row.id),
    ).toBeUndefined()
  })

  it('returns a deleted draft’s interrupted claim to pending', async () => {
    const f = await fixture()
    await f.begin()
    expect(await releaseChatUploads(f.store, ISSUE)).toBe(false)
    await composedLedgerOf(f.store)!
      .writes.system('files.upload-move')
      .commit({ write: async () => await f.store.issues.deleteIssue(ISSUE) })
    await f.run()
    expect((await f.store.pendingUploads.get(f.row.id))?.claimed).toBeUndefined()
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBeUndefined()
    expect(await f.pending.bytes(f.row)).toEqual(new Uint8Array([1, 2, 3]))
    expect(await f.inner.head(f.artifactKey)).toBeUndefined()
  })

  it('refuses waiting inside a write before scheduling anything', async () => {
    const f = await fixture()
    await expect(f.store.transact(() => f.claim())).rejects.toThrow(UPLOAD_MOVE_TIMEOUT)
    expect((await f.store.pendingUploads.get(f.row.id))?.move).toBeUndefined()
  })

  it('does not block a move in another workspace', async () => {
    const [a, b] = await openWorkspaceStores(['ws_move_a', 'ws_move_b'])
    const storage = new MemoryBlobStorage()
    try {
      const fa = await fixture(a, storage),
        fb = await fixture(b, storage)
      await fa.begin()
      await fb.begin()
      let resume!: () => void
      const held = new Promise<void>((resolve) => {
        resume = resolve
      })
      fa.hook(async () => await held)
      const moving = fa.run()
      await fb.run()
      expect((await b.pendingUploads.get(fb.row.id))?.move).toBeUndefined()
      expect((await a.pendingUploads.get(fa.row.id))?.move).toBe('claiming')
      resume()
      await moving
    } finally {
      await a.database.close()
    }
  })
})
