/** Member upload limits use real usage reservations on both store engines. */
import { randomUUID } from 'node:crypto'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asIssueId, asMachineId, asUserId, asWorkspaceId } from '@podium/model'
import { PartedLake } from '@podium/sync'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { defineFileCleanupJobs } from './modules/files/cleanup-jobs'
import { bindFileJobStorage } from './modules/files/job-storage'
import { storedByteUploads } from './modules/files/stored-bytes'
import { type ArtifactRpc, IssueArtifactStore } from './modules/issues/artifact-store'
import { PendingUploadStore } from './modules/issues/pending-uploads'
import { createJobKinds } from './modules/jobs/kinds'
import { discardStagedFiles, stageCommandFile } from './modules/machine-commands/command-files'
import { createThroughLaunchEffect, type LaunchServices } from './modules/sessions/launch-submit'
import { defineUsageMeasureJob } from './modules/usage/measure-job'
import { LimitsUnavailable, PlanLimitReached, workspaceLimitsOf } from './plan-limits'
import type { PodiumPlugin } from './plugins'
import type { SessionStore } from './store'
import { spanOpen } from './store/executor/executor'
import { WorkspaceUsageStatements } from './store/workspace-usage'
import { runJobNow } from './test-support/jobs'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { countStatements } from './test-support/statement-count'

const WS = asWorkspaceId('ws_upload_limits')
const ISSUE = asIssueId('iss_upload_limits')
const OWNER = asUserId('upload-member')
const AT = '2026-12-01T00:00:00.000Z'
const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
})

async function fixture(limited = true) {
  const store = await openTestStore(':memory:', null, undefined, { workspace: WS })
  opened.push(store)
  const lifecycle = store.database.workspaceLifecycle
  const bucket = new MemoryBucket()
  const raw = new MemoryBlobStorage(bucket).forWorkspace(WS)
  const put = vi.fn<BlobStore['put']>(async (...args) => {
    expect(spanOpen()).toBe(false)
    return await raw.put(...args)
  })
  const files: BlobStore = {
    conditionalWrites: raw.conditionalWrites,
    put,
    get: raw.get.bind(raw),
    head: raw.head.bind(raw),
    list: raw.list.bind(raw),
    copy: raw.copy.bind(raw),
    delete: async (...args) => {
      expect(spanOpen()).toBe(false)
      await raw.delete(...args)
    },
  }
  const plugin: PodiumPlugin = {
    name: 'upload-plan',
    register: () => undefined,
    workspaceLimits: async () => ({ storedBytes: 1000, upgradeUrl: 'https://example.com/upgrade' }),
  }
  const limits = workspaceLimitsOf(limited ? [plugin] : undefined, WS)
  const uploadBytes = storedByteUploads(WS, lifecycle, limits)
  const pending = new PendingUploadStore({
    files,
    records: store.pendingUploads,
    uploadBytes,
    now: () => 0,
  })
  const rpc: ArtifactRpc = {
    listDir: async ({ root }) => ({ ok: false, path: root, entries: [] }),
    readSlice: async () => ({
      ok: true,
      bytes: Buffer.alloc(200),
      size: 200,
      contentType: 'application/octet-stream',
    }),
  }
  const artifacts = new IssueArtifactStore({
    files,
    uploads: store.artifactUploads,
    uploadBytes,
    rpc,
    now: () => 0,
  })
  const usage = new WorkspaceUsageStatements(store.database.queries.db)
  /** The reading of a finished pass that found `bytes`. */
  const reading = async (bytes: number) => {
    await usage.ensure(WS, AT)
    await usage.publish(WS, { accepted: 0, measured: bytes }, 0)
  }
  await reading(900)
  return {
    store,
    lifecycle,
    bucket,
    files,
    put,
    plugin,
    pending,
    artifacts,
    reading,
    rpc,
    uploadBytes,
    current: async () => (await lifecycle.usageOf(WS)).storedBytes,
    upload: async (bytes: number, memberStarted = true) =>
      await pending.put({
        ownerUserId: OWNER,
        filename: 'upload.txt',
        mediaType: 'text/plain',
        bytes: new Uint8Array(bytes),
        memberStarted,
      }),
  }
}

describe(`stored bytes at member upload (${testStoreEngine()})`, () => {
  it('refuses 200 bytes at 900 of 1000 before storage, and accepts 50 bytes', async () => {
    const f = await fixture()
    await expect(f.upload(200)).rejects.toMatchObject({
      code: 'plan_limit_reached',
      limit: 'storedBytes',
      allowed: 1000,
      current: 900,
      upgradeUrl: 'https://example.com/upgrade',
    })
    expect(f.put).not.toHaveBeenCalled()
    const accepted = await f.upload(50)
    expect(await f.pending.bytes(accepted)).toHaveLength(50)
    expect(await f.current()).toBe(950)
  })

  it('refuses an artifact add with the same storedBytes body before writing', async () => {
    const f = await fixture()
    await expect(
      f.artifacts.upload({
        issueId: ISSUE,
        filename: 'report.md',
        dataBase64: Buffer.alloc(200).toString('base64'),
      }),
    ).rejects.toBeInstanceOf(PlanLimitReached)
    expect(f.put).not.toHaveBeenCalled()
    expect(await f.current()).toBe(900)
  })

  it('accepts at most five of a loop of 100 uploads without another measurement', async () => {
    const f = await fixture()
    let accepted = 0
    for (let n = 0; n < 100; n++) {
      try {
        await f.upload(20)
        accepted++
      } catch (error) {
        expect(error).toBeInstanceOf(PlanLimitReached)
      }
    }
    expect(accepted).toBe(5)
    expect(f.put).toHaveBeenCalledTimes(5)
    expect(await f.current()).toBe(1000)
  })

  it('accepts at most five of ten parallel uploads with 100 bytes of room', async () => {
    const f = await fixture()
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => f.upload(20)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5)
    for (const result of results)
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(PlanLimitReached)
      }
    expect(await f.current()).toBe(1000)
  })

  it('keeps self-hosted uploads unlimited without a plugin and still reserves their bytes', async () => {
    const f = await fixture(false)
    await f.upload(200)
    await f.upload(200)
    expect(await f.current()).toBe(1300)
  })

  it('leaves room available after a failed blob write', async () => {
    const f = await fixture()
    f.put.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(f.upload(100)).rejects.toThrow('storage unavailable')
    expect(await f.current()).toBe(900)
    await f.upload(100)
    expect(await f.current()).toBe(1000)
  })

  it('deletes an unpublished blob when another upload takes the prechecked room', async () => {
    const f = await fixture()
    const put = f.put.getMockImplementation()
    if (!put) throw new Error('upload fixture has no blob writer')
    f.put.mockImplementationOnce(async (...args) => {
      await f.upload(100)
      return await put(...args)
    })
    await expect(f.upload(50)).rejects.toMatchObject({
      code: 'plan_limit_reached',
      allowed: 1000,
      current: 1000,
    })
    expect(await f.current()).toBe(1000)
    expect(f.bucket.names()).toHaveLength(1)
    expect(f.put).toHaveBeenCalledTimes(2)
  })

  it('releases and deletes a held blob if its row cannot be recorded', async () => {
    const f = await fixture()
    vi.spyOn(f.store.pendingUploads, 'insert').mockRejectedValueOnce(new Error('row failed'))
    await expect(f.upload(100)).rejects.toThrow('row failed')
    expect(await f.current()).toBe(900)
    expect(f.bucket.names()).toEqual([])
  })

  it('returns an abandoned pending upload reservation only once', async () => {
    const f = await fixture()
    const held = await f.upload(100)
    expect(await f.pending.discard(held.id, OWNER)).toBe(true)
    expect(await f.current()).toBe(900)
    expect(await f.pending.discard(held.id, OWNER)).toBe(false)
    expect(await f.current()).toBe(900)
  })

  it('keeps an upload reservation and measurement checkpoint when discard rolls back', async () => {
    const f = await fixture()
    const held = await f.upload(100)
    const job = await f.store.database.jobs.get(WS, 'usage.measure', WS)
    await expect(
      f.store.transact(async () => {
        await f.pending.discard(held.id, OWNER)
        throw new Error('rollback discard')
      }),
    ).rejects.toThrow('rollback discard')
    expect(await f.current()).toBe(1000)
    expect(await f.pending.bytes(held)).toHaveLength(100)
    expect(await f.pending.meta(held.id)).toBeDefined()
    expect(await f.store.database.jobs.get(WS, 'usage.measure', WS)).toEqual(job)
  })

  it.each([
    'discard',
    'sweep',
    'expiry',
  ] as const)('protects a newer reservation when %s deletes a previously measured pending upload', async (deletion) => {
    const f = await fixture(false)
    bindFileJobStorage(
      f.store.database,
      { forWorkspace: () => f.files },
      { runWriter: (fn) => fn() },
    )
    const kinds = createJobKinds()
    // Every pass is due when it is asked for.
    let clock = Date.now()
    const now = () => (clock += 6 * 60 * 60_000)
    const measure = defineUsageMeasureJob(kinds, { maxItems: 1, now })
    const run = async () => {
      const result = await runJobNow(f.store.database, kinds, {
        kind: measure.kind,
        workspace: WS,
        key: WS,
      })
      expect(result?.error).toBeUndefined()
    }
    await f.files.put(blobKey('artifacts/a'), new Uint8Array(11))
    const held = await f.upload(70)
    await run()
    await run()
    await run()
    const usage = new WorkspaceUsageStatements(f.store.database.queries.db)
    expect(await usage.read(WS)).toMatchObject({ storedBlobBytes: 81, acceptedUploadBytes: 0 })
    await run()
    await f.files.put(blobKey('artifacts/0'), new Uint8Array(30))
    await f.lifecycle.reserveUploadBytes(WS, 30, null, blobKey('artifacts/0'))

    if (deletion === 'discard') expect(await f.pending.discard(held.id, OWNER)).toBe(true)
    else if (deletion === 'sweep') {
      const pending = new PendingUploadStore({
        files: f.files,
        records: f.store.pendingUploads,
        uploadBytes: f.uploadBytes,
        now: () => 2 * 24 * 60 * 60_000,
      })
      expect(await pending.sweep()).toBe(1)
    } else {
      const jobs = defineFileCleanupJobs(kinds, () => 2 * 24 * 60 * 60_000)
      const result = await runJobNow(f.store.database, kinds, {
        kind: jobs.pending.kind,
        workspace: WS,
        key: '',
      })
      expect(result?.error).toBeUndefined()
    }

    expect(await f.pending.bytes(held)).toBeUndefined()
    expect((await usage.read(WS))?.acceptedUploadBytes).toBe(30)
    expect((await f.store.database.jobs.get(WS, measure.kind, WS))?.payloadJson).toBe(
      JSON.stringify({ after: 'artifacts/a' }),
    )
    await run()
    await run()
    await run()
    expect(await usage.read(WS)).toMatchObject({ storedBlobBytes: 41, acceptedUploadBytes: 0 })
    const current = await f.current()
    expect(
      await f.lifecycle.reserveUploadBytes(WS, 1, current, blobKey('artifacts/reservation')),
    ).toEqual({ ok: false, current })
  })

  it('reserves an unknown-length snapshot before visibility and removes it on refusal', async () => {
    const f = await fixture()
    await expect(
      f.artifacts.snapshot({ issueId: ISSUE, root: '/repo', sourcePath: 'report.md' }),
    ).rejects.toBeInstanceOf(PlanLimitReached)
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.bucket.names()).toEqual([])
    expect(await f.current()).toBe(900)
  })

  it('accepts an unknown-length snapshot with room and refunds its abandoned result', async () => {
    const f = await fixture()
    f.rpc.readSlice = async () => ({
      ok: true,
      bytes: Buffer.alloc(50),
      size: 50,
      contentType: 'text/plain',
    })
    const snap = await f.artifacts.snapshot({
      issueId: ISSUE,
      root: '/repo',
      sourcePath: 'report.md',
    })
    expect(await f.current()).toBe(950)
    await f.artifacts.remove(ISSUE, snap.artifactId, 50)
    expect(await f.current()).toBe(900)
  })

  it('checks member shell-upload staging and releases a discarded command file', async () => {
    const f = await fixture()
    await expect(
      stageCommandFile(f.store, f.files, Buffer.alloc(200), f.uploadBytes),
    ).rejects.toBeInstanceOf(PlanLimitReached)
    expect(f.put).not.toHaveBeenCalled()
    const staged = await stageCommandFile(f.store, f.files, Buffer.alloc(50), f.uploadBytes)
    expect(await f.current()).toBe(950)
    await discardStagedFiles(f.files, { bytes: staged }, f.uploadBytes)
    expect(await f.current()).toBe(900)
  })

  it('refuses launch attachments before creating a session and refunds a partial batch', async () => {
    const f = await fixture()
    const submitDetailed = vi.fn(async () => {
      throw new Error('must not launch')
    })
    const services: LaunchServices = {
      pendingUploads: f.pending,
      syncWrite: { submitDetailed },
      effects: { awaitSettled: async () => undefined },
    }
    await expect(
      createThroughLaunchEffect(services, userCommandPrincipal(WS, OWNER, 'admin'), {
        agentKind: 'codex',
        cwd: '/repo',
        draftArtifacts: [50, 200].map((size, id) => ({
          id: `draft-${id}`,
          filename: 'draft.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.alloc(size).toString('base64'),
        })),
      }),
    ).rejects.toBeInstanceOf(PlanLimitReached)
    expect(submitDetailed).not.toHaveBeenCalled()
    expect(await f.current()).toBe(900)
    expect(f.bucket.names()).toEqual([])
  })

  it('leaves transcript writes and running-agent artifacts available while over limit', async () => {
    const f = await fixture()
    await f.reading(1200)
    f.plugin.workspaceLimits = vi.fn(async () => {
      throw new Error('billing unavailable')
    })
    const shared = bindFileJobStorage(
      f.store.database,
      { forWorkspace: () => f.files },
      { runWriter: (fn) => fn() },
    ).forWorkspace(WS)
    const lake = new PartedLake(shared, WS)
    const segment = {
      machineId: asMachineId('transcript-machine'),
      nativeId: 'running-session',
      incarnation: 1,
    }
    const writer = await lake.openWriter(segment, 0)
    await writer.append(new TextEncoder().encode('agent transcript\n'))
    expect(await lake.readableSize(segment, writer.position)).toBe(writer.position)
    await f.upload(50, false)
    await f.artifacts.upload({
      issueId: ISSUE,
      filename: 'agent-output.md',
      dataBase64: Buffer.alloc(200).toString('base64'),
      memberStarted: false,
    })
    expect(f.plugin.workspaceLimits).not.toHaveBeenCalled()
    await expect(f.upload(1)).rejects.toBeInstanceOf(LimitsUnavailable)
  })

  it('reserves each CLI chunk once and releases its aborted upload', async () => {
    const f = await fixture()
    const uploadId = randomUUID()
    await f.artifacts.transfer(ISSUE, {
      action: 'begin',
      uploadId,
      path: 'report',
      entry: 'report.md',
      files: [{ path: 'report.md', size: 100 }],
    })
    const chunk = {
      action: 'chunk' as const,
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: Buffer.alloc(100).toString('base64'),
    }
    await f.artifacts.transfer(ISSUE, chunk)
    await f.artifacts.transfer(ISSUE, chunk)
    expect(await f.current()).toBe(1000)
    await f.artifacts.transfer(ISSUE, { action: 'abort', uploadId })
    expect(await f.current()).toBe(900)
    await f.artifacts.transfer(ISSUE, { action: 'abort', uploadId })
    expect(await f.current()).toBe(900)
  })

  it('keeps accepted bytes when CLI chunks become a published artifact', async () => {
    const f = await fixture()
    const uploadId = randomUUID()
    await f.artifacts.transfer(ISSUE, {
      action: 'begin',
      uploadId,
      path: 'report',
      entry: 'report.md',
      files: [{ path: 'report.md', size: 100 }],
    })
    await f.artifacts.transfer(ISSUE, {
      action: 'chunk',
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: Buffer.alloc(100).toString('base64'),
    })
    const published = await f.artifacts.transfer(ISSUE, { action: 'commit', uploadId })
    expect(published?.snapshot.files).toEqual([{ path: 'report.md', size: 100 }])
    expect(await f.current()).toBe(1000)
    await expect(f.upload(1)).rejects.toBeInstanceOf(PlanLimitReached)
  })

  it('charges a replay before advancing a chunk whose writer has not returned', async () => {
    const f = await fixture()
    const uploadId = randomUUID()
    await f.artifacts.transfer(ISSUE, {
      action: 'begin',
      uploadId,
      path: 'report',
      entry: 'report.md',
      files: [{ path: 'report.md', size: 100 }],
    })
    const chunk = {
      action: 'chunk' as const,
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: Buffer.alloc(100).toString('base64'),
    }
    const put = f.put.getMockImplementation()
    if (!put) throw new Error('upload fixture has no blob writer')
    f.put.mockImplementationOnce(async (...args) => {
      const result = await put(...args)
      await f.artifacts.transfer(ISSUE, chunk)
      expect(await f.current()).toBe(1000)
      await expect(f.upload(1)).rejects.toBeInstanceOf(PlanLimitReached)
      return result
    })
    await f.artifacts.transfer(ISSUE, chunk)
    expect(await f.current()).toBe(1000)
    const published = await f.artifacts.transfer(ISSUE, { action: 'commit', uploadId })
    expect(published?.snapshot.files).toEqual([{ path: 'report.md', size: 100 }])
  })

  it('rolls back a refused chunk cursor so its stored bytes can be retried', async () => {
    const f = await fixture()
    const uploadId = randomUUID()
    await f.artifacts.transfer(ISSUE, {
      action: 'begin',
      uploadId,
      path: 'report',
      entry: 'report.md',
      files: [{ path: 'report.md', size: 50 }],
    })
    const chunk = {
      action: 'chunk' as const,
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: Buffer.alloc(50).toString('base64'),
    }
    const put = f.put.getMockImplementation()
    if (!put) throw new Error('upload fixture has no blob writer')
    let other!: Awaited<ReturnType<typeof f.upload>>
    f.put.mockImplementationOnce(async (...args) => {
      other = await f.upload(100)
      return await put(...args)
    })
    await expect(f.artifacts.transfer(ISSUE, chunk)).rejects.toBeInstanceOf(PlanLimitReached)
    expect((await f.store.artifactUploads.get(ISSUE, uploadId))?.received).toEqual([0])
    expect(await f.current()).toBe(1000)
    await f.pending.discard(other.id, OWNER)
    await f.artifacts.transfer(ISSUE, chunk)
    expect((await f.store.artifactUploads.get(ISSUE, uploadId))?.received).toEqual([50])
    expect(await f.current()).toBe(950)
    await f.artifacts.transfer(ISSUE, { action: 'abort', uploadId })
    expect(await f.current()).toBe(900)
  })

  it('releases expired unclaimed uploads through the background worker on both engines', async () => {
    const f = await fixture()
    bindFileJobStorage(
      f.store.database,
      { forWorkspace: () => f.files },
      { runWriter: (fn) => fn() },
    )
    await f.upload(100)
    const kinds = createJobKinds()
    const jobs = defineFileCleanupJobs(kinds, () => 2 * 24 * 60 * 60_000)
    const result = await runJobNow(f.store.database, kinds, {
      kind: jobs.pending.kind,
      workspace: WS,
      key: '',
    })
    expect(result?.error).toBeUndefined()
    expect(await f.current()).toBe(900)
  })

  it('releases expired CLI uploads through the background worker on both engines', async () => {
    const f = await fixture()
    bindFileJobStorage(
      f.store.database,
      { forWorkspace: () => f.files },
      { runWriter: (fn) => fn() },
    )
    const uploadId = randomUUID()
    await f.artifacts.transfer(ISSUE, {
      action: 'begin',
      uploadId,
      path: 'report',
      entry: 'report.md',
      files: [{ path: 'report.md', size: 100 }],
    })
    await f.artifacts.transfer(ISSUE, {
      action: 'chunk',
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: Buffer.alloc(100).toString('base64'),
    })
    const kinds = createJobKinds()
    const jobs = defineFileCleanupJobs(kinds, () => 2 * 24 * 60 * 60_000)
    const result = await runJobNow(f.store.database, kinds, {
      kind: jobs.artifact.kind,
      workspace: WS,
      key: '',
    })
    expect(result?.error).toBeUndefined()
    expect(await f.current()).toBe(900)
  })

  it.each([
    false,
    true,
  ])('uses a constant upload statement count with limits %s', async (limited) => {
    const f = await fixture(limited)
    const small = await countStatements(f.store, () => f.upload(1))
    const large = await countStatements(f.store, () => f.upload(50))
    expect(small.statements).toBe(large.statements)
    // Five reservation statements, one pending row and its expiry job, plus a limited precheck.
    expect(small.statements).toBe(limited ? 8 : 7)
  })

  it.each([
    false,
    true,
  ])('uses a constant chunk admission count with limits %s', async (limited) => {
    const f = await fixture(limited)
    const accept = async (size: number) => {
      const uploadId = randomUUID()
      await f.artifacts.transfer(ISSUE, {
        action: 'begin',
        uploadId,
        path: 'report',
        entry: 'report.md',
        files: [{ path: 'report.md', size }],
      })
      return await countStatements(f.store, () =>
        f.artifacts.transfer(ISSUE, {
          action: 'chunk',
          uploadId,
          file: 'report.md',
          offset: 0,
          dataBase64: Buffer.alloc(size).toString('base64'),
        }),
      )
    }
    const small = await accept(1)
    const large = await accept(50)
    expect(await f.current()).toBe(951)
    expect(small.statements).toBe(limited ? 8 : 7)
    expect(large.statements).toBe(small.statements)
  })
})
