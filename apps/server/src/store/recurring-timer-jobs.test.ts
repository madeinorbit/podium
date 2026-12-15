import { randomUUID } from 'node:crypto'
import { blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asIssueId, asUserId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
import { buildIdentity } from '../../../../packages/identity/src/core'
import {
  saveCode,
  saveInvitation,
  sweepIdentityExpiry,
} from '../../../../packages/identity/src/expiry'
import { invitationById } from '../../../../packages/identity/src/membership/statements'
import { codeById } from '../../../../packages/identity/src/statements'
import { defineIdentityExpiryJobs } from '../identity/expiry-job'
import { IDENTITY_CODE_EXPIRY, IDENTITY_INVITATION_EXPIRY } from '../identity/expiry-refs'
import { identitySeamDeps } from '../identity/server-identity'
import { PLANNER_STATISTICS_INTERVAL_MS } from '../migrations/store-lifecycle'
import { CREDENTIAL_EXPIRY, EXPIRY_NOTICE_MS } from '../modules/credentials/expiry'
import { defineCredentialExpiry } from '../modules/credentials/expiry-job'
import { defineFileCleanupJobs } from '../modules/files/cleanup-jobs'
import {
  ARTIFACT_UPLOAD_EXPIRY,
  FILE_ORPHAN_AUDIT,
  PENDING_UPLOAD_EXPIRY,
  UPLOAD_MAX_AGE_MS,
} from '../modules/files/cleanup-refs'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { pendingUploadKey } from '../modules/issues/pending-uploads'
import { createJobKinds, type JobKindDefinition, type JobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import { PortableStateFence } from '../modules/server-transfer/portable-fence'
import type { SessionStore } from '../store'
import { crashBetweenEffectAndFinish, runJobNow, runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { testRecordWritingStores } from '../test-support/record-writing-stores'
import { countStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { probeStatements, type StatementProbeHolder } from './executor/statement-probe'

const OWNER = asUserId('user:expiry-owner')
const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

async function fixture(liveTime = false, auditTranscripts = false) {
  const store = await openTestStore(':memory:')
  stores.push(store)
  let time = Date.now()
  const clock = () => (liveTime ? Date.now() : time)
  const kinds = createJobKinds()
  const fast: JobKinds = {
    ...kinds,
    define: <P>(def: JobKindDefinition<P>) => kinds.define({ ...def, holdMs: 1_000 }),
  }
  defineCredentialExpiry(fast, clock)
  defineFileCleanupJobs(fast, clock)
  defineIdentityExpiryJobs(fast, clock)
  const fence = new PortableStateFence()
  const bucket = new MemoryBucket({ now: () => clock() - UPLOAD_MAX_AGE_MS - 1 })
  const storage = new MemoryBlobStorage(bucket)
  const files = bindFileJobStorage(store.database, storage, fence, auditTranscripts).forWorkspace(
    store.workspaceId,
  )
  // Model the workspace after its one-time, empty upgrade discovery.
  await store.database.jobs.cancel(store.workspaceId, FILE_ORPHAN_AUDIT.kind, '')
  const identity = await buildIdentity({
    database: store.identityDatabase(),
    secret: 'test-identity-secret-with-no-production-use',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId: () => randomUUID(),
    now: () => new Date(time),
  })
  // Compose once before the runner: the worker's hooks publish notices through the log.
  await testRecordWritingStores(store.database, {
    now: clock,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
  return {
    store,
    kinds,
    files,
    fence,
    identity,
    time: clock,
    advance: (ms: number) => {
      time += ms
    },
  }
}

/** Drive one daily cycle across its real, independently claimed batches. */
async function finishAudit(
  f: Awaited<ReturnType<typeof fixture>>,
  workspace = f.store.workspaceId,
) {
  for (let n = 0; n < 30; n++) {
    const row = await f.store.database.jobs.get(workspace, FILE_ORPHAN_AUDIT.kind, '')
    if (!row?.payloadJson) return
    const result = await runJobNow(f.store.database, f.kinds, {
      kind: FILE_ORPHAN_AUDIT.kind,
      workspace,
    })
    expect(result?.outcome).not.toBe('failed')
  }
  throw new Error('audit did not finish in its batch bound')
}

const refs = [
  CREDENTIAL_EXPIRY,
  PENDING_UPLOAD_EXPIRY,
  ARTIFACT_UPLOAD_EXPIRY,
  FILE_ORPHAN_AUDIT,
  IDENTITY_INVITATION_EXPIRY,
  IDENTITY_CODE_EXPIRY,
]

it('the separate identity source still catches up durably while shared member rows need no poll', async () => {
  const f = await fixture()
  const target = await openTestStore(':memory:')
  stores.push(target)
  const deps = identitySeamDeps(target)
  const workspace = f.identity.core.workspace(target.workspaceId, {
    rows: deps.memberRows,
    cursor: deps.appliedCursor,
    sameDatabase: false,
  })
  expect(workspace.membershipStorage).toBe('separate')
  let memberId = ''
  await f.identity.core.transaction(async () => {
    const member = await workspace.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'New member' },
    })
    memberId = member.memberId
  })
  expect(await deps.appliedCursor.read()).toBe(0)
  expect((await workspace.catchUp()).applied).toBe(1)
  expect((await deps.existingMembers()).some((member) => member.memberId === memberId)).toBe(true)
  expect((await workspace.catchUp()).applied).toBe(0)
  const shared = f.identity.core.workspace('shared-identity-test', {
    rows: { write: async () => {} },
    sameDatabase: true,
  })
  expect(shared.membershipStorage).toBe('shared')
  expect((await shared.catchUp()).applied).toBe(0)
})
for (const ref of refs)
  for (const mode of ['twice', 'crash'] as const) {
    it(`${ref.kind} is repeat safe after ${mode}, without a client app or machine`, async () => {
      const f = await fixture()
      const { store, identity } = f
      let key = ''
      const uploadId = randomUUID()
      const orphanKey = blobKey('artifacts/iss_expiry/orphan/file.txt')
      if (ref === CREDENTIAL_EXPIRY) {
        key = (
          await store.credentials.insert({
            ownerUserId: OWNER,
            label: 'Key',
            type: 'anthropic.api-key',
            expiresAt: new Date(f.time() - 1).toISOString(),
          })
        ).id
      } else if (ref === PENDING_UPLOAD_EXPIRY) {
        await store.pendingUploads.insert({
          id: uploadId,
          ownerUserId: OWNER,
          filename: 'a',
          entry: 'a',
          mediaType: 'text/plain',
          size: 1,
          createdAt: f.time() - UPLOAD_MAX_AGE_MS - 1,
        })
        await f.files.put(pendingUploadKey({ id: uploadId, entry: 'a' }), new Uint8Array([1]))
      } else if (ref === ARTIFACT_UPLOAD_EXPIRY) {
        await store.artifactUploads.begin({
          issueId: asIssueId('iss_expiry'),
          uploadId,
          beginJson: '{}',
          received: [],
          createdAt: f.time() - UPLOAD_MAX_AGE_MS - 1,
        })
        await f.files.put(
          blobKey(`artifacts/.uploads/iss_expiry/${uploadId}/0000/00000000`),
          new Uint8Array([1]),
        )
      } else if (ref === FILE_ORPHAN_AUDIT) await f.files.put(orphanKey, new Uint8Array([1]))
      else if (ref === IDENTITY_INVITATION_EXPIRY)
        await saveInvitation(identity.runtime, {
          id: 'expired-invitation',
          workspaceId: store.workspaceId,
          memberId: 'invited',
          tokenHash: 'a'.repeat(64),
          email: null,
          createdBy: 'setup',
          now: new Date(f.time() - 1_000),
          expiresAt: new Date(f.time() - 1),
        })
      else
        await saveCode(identity.runtime, {
          id: 'expired-code',
          purpose: 'hand-over',
          accountId: null,
          codeHash: 'a'.repeat(64),
          receiverChallenge: null,
          device: null,
          createdBy: null,
          now: new Date(f.time() - 1_000),
          expiresAt: new Date(f.time() - 1),
        })
      const target = {
        kind: ref.kind,
        workspace: ref === IDENTITY_CODE_EXPIRY ? undefined : store.workspaceId,
        key,
      }
      if (mode === 'twice')
        for (const result of await runJobTwice(store.database, f.kinds, target)) {
          expect(result?.outcome).not.toBe('failed')
          expect(result).toBeDefined()
        }
      else {
        // The first audit batch only counts. Crash the deletion batch so its
        // durable reservation and storage effects are both exercised.
        if (ref === FILE_ORPHAN_AUDIT) await runJobNow(store.database, f.kinds, target)
        const result = await crashBetweenEffectAndFinish(store.database, f.kinds, target)
        expect(result?.outcome).not.toBe('failed')
        expect(result).toBeDefined()
      }
      if (ref === CREDENTIAL_EXPIRY) {
        expect((await store.credentials.get(key as never))?.status).toBe('attention')
        expect(await store.notices.listOpen(OWNER, { limit: 10 })).toHaveLength(1)
      }
      if (ref === PENDING_UPLOAD_EXPIRY)
        expect(await store.pendingUploads.get(uploadId)).toBeUndefined()
      if (ref === ARTIFACT_UPLOAD_EXPIRY)
        expect(await store.artifactUploads.get(asIssueId('iss_expiry'), uploadId)).toBeUndefined()
      if (ref === FILE_ORPHAN_AUDIT) {
        await finishAudit(f)
        expect(await f.files.head(orphanKey)).toBeUndefined()
      }
      if (ref === IDENTITY_INVITATION_EXPIRY)
        expect(
          await invitationById(identity.runtime.db()).run({ id: 'expired-invitation' }),
        ).toEqual([])
      if (ref === IDENTITY_CODE_EXPIRY)
        expect(await codeById(identity.runtime.db()).run({ id: 'expired-code' })).toEqual([])
    })
  }

it('re-reads a later credential expiry; warning and attention each appear once, and clear/remove cancel atomically', async () => {
  const f = await fixture()
  const s = f.store
  const original = f.time() + EXPIRY_NOTICE_MS
  const record = await s.credentials.insert({
    ownerUserId: OWNER,
    label: 'Renewed key',
    type: 'anthropic.api-key',
    expiresAt: new Date(original).toISOString(),
  })
  const target = { kind: CREDENTIAL_EXPIRY.kind, workspace: s.workspaceId, key: record.id }
  await s.credentials.setExpiresAt(record.id, new Date(original + EXPIRY_NOTICE_MS).toISOString())
  await runJobNow(s.database, f.kinds, target)
  expect(await s.notices.listOpen(OWNER, { limit: 10 })).toHaveLength(0)
  expect((await s.database.jobs.get(s.workspaceId, target.kind, target.key))?.dueAt).toBe(original)
  f.advance(EXPIRY_NOTICE_MS)
  await runJobTwice(s.database, f.kinds, target)
  expect(await s.notices.listOpen(OWNER, { limit: 10 })).toHaveLength(1)
  f.advance(EXPIRY_NOTICE_MS)
  await crashBetweenEffectAndFinish(s.database, f.kinds, target)
  expect(await s.notices.listOpen(OWNER, { limit: 10 })).toHaveLength(2)
  await s.credentials.setExpiresAt(record.id, new Date(f.time() + 1_000).toISOString())
  await expect(
    s.transact(async () => {
      await s.credentials.remove(record.id)
      expect(await s.database.jobs.get(s.workspaceId, target.kind, target.key)).toBeUndefined()
      throw new Error('rollback')
    }),
  ).rejects.toThrow('rollback')
  expect(await s.database.jobs.get(s.workspaceId, target.kind, target.key)).toBeDefined()
  await s.credentials.setExpiresAt(record.id, null)
  expect(await s.database.jobs.get(s.workspaceId, target.kind, target.key)).toBeUndefined()
  await s.credentials.setExpiresAt(record.id, new Date(f.time() + 1_000).toISOString())
  await s.credentials.remove(record.id)
  expect(await s.database.jobs.get(s.workspaceId, target.kind, target.key)).toBeUndefined()
})

it('a fenced file pass removes nothing, owes a retry, and succeeds after release', async () => {
  const f = await fixture()
  const id = randomUUID()
  await f.store.pendingUploads.insert({
    id,
    ownerUserId: OWNER,
    filename: 'a',
    entry: 'a',
    mediaType: 'text/plain',
    size: 1,
    createdAt: f.time() - UPLOAD_MAX_AGE_MS - 1,
  })
  const key = pendingUploadKey({ id, entry: 'a' })
  await f.files.put(key, new Uint8Array([1]))
  await f.fence.acquire()
  const target = { kind: PENDING_UPLOAD_EXPIRY.kind, workspace: f.store.workspaceId }
  expect((await runJobNow(f.store.database, f.kinds, target))?.outcome).not.toBe('failed')
  expect(await f.files.head(key)).toBeDefined()
  expect(await f.store.pendingUploads.get(id)).toBeDefined()
  expect(await f.store.database.jobs.get(f.store.workspaceId, target.kind, '')).toBeDefined()
  f.fence.release()
  await runJobNow(f.store.database, f.kinds, target)
  expect(await f.files.head(key)).toBeUndefined()
})

it('only stored bytes create an audit row; a nonempty workspace re-arms daily', async () => {
  const f = await fixture()
  const db = f.store.database
  expect(await db.jobs.get(f.store.workspaceId, FILE_ORPHAN_AUDIT.kind, '')).toBeUndefined()
  const id = randomUUID()
  await f.store.pendingUploads.insert({
    id,
    ownerUserId: OWNER,
    filename: 'a',
    entry: 'a',
    mediaType: 'text/plain',
    size: 1,
    createdAt: f.time(),
  })
  await f.files.put(pendingUploadKey({ id, entry: 'a' }), new Uint8Array([1]))
  await runJobNow(db, f.kinds, { kind: FILE_ORPHAN_AUDIT.kind, workspace: f.store.workspaceId })
  await finishAudit(f)
  expect(
    (await db.jobs.get(f.store.workspaceId, FILE_ORPHAN_AUDIT.kind, ''))?.dueAt,
  ).toBeGreaterThanOrEqual(f.time() + UPLOAD_MAX_AGE_MS)
})

it('the audit reads transcript policy for its claimed workspace only when it runs', async () => {
  const [off, on] = await openWorkspaceStores(['audit-policy-off', 'audit-policy-on'])
  stores.push(off)
  for (const [store, mirror] of [
    [off, false],
    [on, true],
  ] as const) {
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      transcripts: { ...settings.transcripts, mirror },
    })
  }
  const time = Date.now()
  const kinds = createJobKinds()
  defineFileCleanupJobs(kinds, () => time)
  const visited: string[] = []
  const files = bindFileJobStorage(
    off.database,
    new MemoryBlobStorage(new MemoryBucket({ now: () => time - UPLOAD_MAX_AGE_MS - 1 })),
    new PortableStateFence(),
    async (store) => {
      visited.push(store.workspaceId)
      return (await store.settings.getSettings()).transcripts.mirror === true
    },
  )
  for (const store of [off, on])
    await files.forWorkspace(store.workspaceId).put(
      // The audit preserves foreign transcript keys, so a listed root remains nonempty.
      blobKey('transcripts/foreign/file.txt'),
      new Uint8Array([1]),
    )
  expect(visited).toEqual([])
  for (const store of [off, on]) {
    for (let n = 0; n < 10; n++) {
      expect(
        (
          await runJobNow(off.database, kinds, {
            kind: FILE_ORPHAN_AUDIT.kind,
            workspace: store.workspaceId,
          })
        )?.outcome,
      ).not.toBe('failed')
      if (
        !(await off.database.jobs.get(store.workspaceId, FILE_ORPHAN_AUDIT.kind, ''))?.payloadJson
      )
        break
    }
  }
  expect(visited).toEqual([off.workspaceId, on.workspaceId])
  expect(await off.database.jobs.get(off.workspaceId, FILE_ORPHAN_AUDIT.kind, '')).toBeUndefined()
  expect(
    (await off.database.jobs.get(on.workspaceId, FILE_ORPHAN_AUDIT.kind, ''))?.dueAt,
  ).toBeGreaterThanOrEqual(time + UPLOAD_MAX_AGE_MS)
})

it('each producer adds one scheduling statement, and upload cleanup reads a fixed bounded batch', async () => {
  const f = await fixture()
  const s = f.store
  const row = {
    ownerUserId: OWNER,
    filename: 'a',
    entry: 'a',
    mediaType: 'text/plain',
    size: 1,
    createdAt: f.time() - UPLOAD_MAX_AGE_MS - 1,
  }
  expect(
    (await countStatements(s, () => s.pendingUploads.insert({ ...row, id: randomUUID() })))
      .statements,
  ).toBe(2)
  expect(
    (
      await countStatements(s, () =>
        s.artifactUploads.begin({
          issueId: asIssueId('iss_expiry'),
          uploadId: randomUUID(),
          beginJson: '{}',
          received: [],
          createdAt: row.createdAt,
        }),
      )
    ).statements,
  ).toBe(2)
  expect(
    (
      await countStatements(s, () =>
        s.credentials.insert({
          ownerUserId: OWNER,
          label: 'key',
          type: 'anthropic.api-key',
          expiresAt: new Date(f.time()).toISOString(),
        }),
      )
    ).statements,
  ).toBe(2)
  const inserted = await s.credentials.insert({
    ownerUserId: OWNER,
    label: 'rescheduled',
    type: 'anthropic.api-key',
  })
  expect(
    (
      await countStatements(s, () =>
        s.credentials.setExpiresAt(inserted.id, new Date(f.time() + 1_000).toISOString()),
      )
    ).statements,
  ).toBe(2)
  const codeInput = {
    id: randomUUID(),
    purpose: 'hand-over',
    accountId: null,
    codeHash: 'c'.repeat(64),
    receiverChallenge: null,
    device: null,
    createdBy: null,
    now: new Date(f.time()),
    expiresAt: new Date(f.time() + 1_000),
  }
  expect((await countStatements(s, () => saveCode(f.identity.runtime, codeInput))).statements).toBe(
    2,
  )
  expect(
    (
      await countStatements(s, () =>
        saveInvitation(f.identity.runtime, {
          id: randomUUID(),
          workspaceId: s.workspaceId,
          memberId: 'invited',
          tokenHash: 'c'.repeat(64),
          email: null,
          createdBy: 'setup',
          now: new Date(),
          expiresAt: new Date(f.time() + 1_000),
        }),
      )
    ).statements,
  ).toBe(2)
  expect(
    (
      await countStatements(s, () =>
        f.files.put(blobKey('artifacts/iss_expiry/new/file'), new Uint8Array([1])),
      )
    ).statements,
  ).toBe(1)
  expect(
    (
      await countStatements(s, () =>
        sweepIdentityExpiry(s.identityDatabase(), {
          workspaceId: s.workspaceId,
          now: new Date(f.time() + 2_000),
          limit: 100,
        }),
      )
    ).statements,
  ).toBe(2)
  expect(
    (
      await countStatements(s, () =>
        sweepIdentityExpiry(s.database.identityCodesDatabase(), {
          now: new Date(f.time() + 2_000),
          limit: 100,
        }),
      )
    ).statements,
  ).toBe(2)
  const counts = []
  for (const backlog of [2, 200]) {
    for (let n = 0; n < backlog; n++) await s.pendingUploads.insert({ ...row, id: randomUUID() })
    const sample = await countStatements(s, () =>
      runJobNow(s.database, f.kinds, {
        kind: PENDING_UPLOAD_EXPIRY.kind,
        workspace: s.workspaceId,
      }),
    )
    // Excludes transaction protocol; a full run has a single delete whatever the batch size.
    expect(
      [...sample.byQuery]
        .filter(([sql]) => /DELETE FROM .?pending_uploads/i.test(sql))
        .reduce((n, [, count]) => n + count, 0),
    ).toBe(1)
    counts.push(sample.statements)
  }
  expect(counts[0]).toBe(counts[1])
})

it('an idle minute with 100 workspaces polls jobs only, with no converted per-workspace statement', async () => {
  const workspaces = await openWorkspaceStores([
    'idle-0',
    ...Array.from({ length: 99 }, (_, n) => `idle-${n + 1}`),
  ])
  const s = workspaces[0]!
  stores.push(s)
  const kinds = createJobKinds()
  defineCredentialExpiry(kinds)
  defineFileCleanupJobs(kinds)
  defineIdentityExpiryJobs(kinds)
  // Other housekeeping has separate coverage; measure only the converted kinds' empty minute.
  const rawQueries: string[] = []
  const detach = probeStatements(s as unknown as StatementProbeHolder, (statement) =>
    rawQueries.push(statement.sql),
  )
  const result = await countStatements(s, async () => {
    for (let n = 0; n < 20; n++) await s.database.jobs.due('worker', 32)
  })
  expect(result.statements).toBe(20)
  detach()
  expect(rawQueries).toHaveLength(20)
  expect(rawQueries.every((sql) => /from ["`]?jobs/i.test(sql))).toBe(true)
  for (const sql of rawQueries.map((query) => query.replace(/["`]/g, ''))) {
    // POD-8491 filters suspensions by correlating each candidate to its workspace. That
    // equality stays in this one global scan; binding the jobs scan to one workspace does not.
    expect(sql).toMatch(/suspended\.workspace_id\s*=\s*jobs\.workspace_id/)
    expect(sql).not.toMatch(/\bjobs\.workspace_id\s*=/)
  }
  for (const workspace of workspaces)
    for (const ref of refs)
      expect(await s.database.jobs.get(workspace.workspaceId, ref.kind, '')).toBeUndefined()
})

for (const ref of refs)
  it(`${ref.kind} fires by its deadline plus polling, with no connected clients`, async () => {
    const f = await fixture(true)
    const s = f.store
    const due = Date.now() + 200
    const id = randomUUID()
    let key = ''
    let check: () => Promise<boolean>
    if (ref === CREDENTIAL_EXPIRY) {
      key = (
        await s.credentials.insert({
          ownerUserId: OWNER,
          label: 'Due key',
          type: 'anthropic.api-key',
          expiresAt: new Date(due + EXPIRY_NOTICE_MS).toISOString(),
        })
      ).id
      check = async () => (await s.notices.listOpen(OWNER, { limit: 10 })).length === 1
    } else if (ref === PENDING_UPLOAD_EXPIRY) {
      await s.pendingUploads.insert({
        id,
        ownerUserId: OWNER,
        filename: 'a',
        entry: 'a',
        mediaType: 'text/plain',
        size: 1,
        createdAt: due - UPLOAD_MAX_AGE_MS,
      })
      check = async () => (await s.pendingUploads.get(id)) === undefined
    } else if (ref === ARTIFACT_UPLOAD_EXPIRY) {
      await s.artifactUploads.begin({
        issueId: asIssueId('iss_expiry'),
        uploadId: id,
        beginJson: '{}',
        received: [],
        createdAt: due - UPLOAD_MAX_AGE_MS,
      })
      check = async () => (await s.artifactUploads.get(asIssueId('iss_expiry'), id)) === undefined
    } else if (ref === FILE_ORPHAN_AUDIT) {
      const orphan = blobKey('artifacts/iss_expiry/orphan/a')
      await f.files.put(orphan, new Uint8Array([1]))
      await s.database.jobs.schedule({
        workspace: s.workspaceId,
        kind: ref.kind,
        key,
        lane: 'worker',
        dueAt: due,
        payloadJson: null,
      })
      check = async () => (await f.files.head(orphan)) === undefined
    } else if (ref === IDENTITY_INVITATION_EXPIRY) {
      await saveInvitation(f.identity.runtime, {
        id,
        workspaceId: s.workspaceId,
        memberId: 'invited',
        tokenHash: 'b'.repeat(64),
        email: null,
        createdBy: 'setup',
        now: new Date(),
        expiresAt: new Date(due),
      })
      check = async () => (await invitationById(f.identity.runtime.db()).run({ id })).length === 0
    } else {
      await saveCode(f.identity.runtime, {
        id,
        purpose: 'hand-over',
        accountId: null,
        codeHash: 'b'.repeat(64),
        receiverChallenge: null,
        device: null,
        createdBy: null,
        now: new Date(),
        expiresAt: new Date(due),
      })
      check = async () => (await codeById(f.identity.runtime.db()).run({ id })).length === 0
    }
    const runner = new JobRunner({
      database: s.database,
      kinds: f.kinds,
      lane: 'worker',
      pollMs: 50,
    })
    runner.start()
    try {
      await expect.poll(check, { timeout: 1_000, interval: 20 }).toBe(true)
    } finally {
      await runner.close(0)
    }
  })

it('Postgres starts no planner statistics timer and periodic refresh issues no statement', async () => {
  if (testStoreEngine() !== 'pg') return
  const intervals = vi.spyOn(globalThis, 'setInterval')
  try {
    const f = await fixture()
    expect(
      intervals.mock.calls.filter((call) => call[1] === PLANNER_STATISTICS_INTERVAL_MS),
    ).toHaveLength(0)
    expect(
      (await countStatements(f.store, () => f.store.refreshPlannerStatistics('periodic')))
        .statements,
    ).toBe(0)
  } finally {
    intervals.mockRestore()
  }
})

it('storage writes preserve the live cursor and leave a daily reason if they arrive behind it', async () => {
  const f = await fixture()
  const database = f.store.database
  const target = { kind: FILE_ORPHAN_AUDIT.kind, workspace: f.store.workspaceId }
  await f.files.put(blobKey('artifacts/iss_expiry/a/file'), new Uint8Array([1]))
  await runJobNow(database, f.kinds, target)
  const cursor = (await database.jobs.get(f.store.workspaceId, target.kind, ''))!.payloadJson
  expect(cursor).not.toBeNull()
  await f.files.put(blobKey('artifacts/iss_expiry/b/file'), new Uint8Array([1]))
  expect((await database.jobs.get(f.store.workspaceId, target.kind, ''))!.payloadJson).toBe(cursor)
  const claimed = await database.jobs.claim({
    workspace: f.store.workspaceId,
    kind: target.kind,
    key: '',
    lane: 'worker',
    holder: 'writing-race',
    holdMs: 1_000,
  })
  expect(claimed).toBeDefined()
  await f.files.put(blobKey('artifacts/iss_expiry/c/file'), new Uint8Array([1]))
  expect((await database.jobs.get(f.store.workspaceId, target.kind, ''))!.payloadJson).toBe(cursor)
  await f.store.transact(async () => {
    await f.store.fileAudit.progress(undefined)
    await database.jobs.finish({ ...claimed!, holder: 'writing-race' }, { kind: 'done' })
  })
  const pending = await database.jobs.get(f.store.workspaceId, target.kind, '')
  expect(pending?.payloadJson).toBeNull()
  expect(pending?.dueAt).toBeGreaterThanOrEqual(f.time() + UPLOAD_MAX_AGE_MS - 1_000)
})

for (const phase of ['count', 'delete'] as const)
  it(`the production audit ${phase} batch has fixed statements at 5 and 200 rows`, async () => {
    const counts: number[] = []
    for (const size of [5, 200]) {
      const f = await fixture()
      const store = f.store
      const issue = asIssueId('iss_expiry')
      // A claim protects all z-kept members without loading the issue's panel.
      await store.pendingUploads.insert({
        id: randomUUID(),
        ownerUserId: OWNER,
        filename: 'a',
        entry: 'a',
        mediaType: 'text/plain',
        size: 1,
        createdAt: f.time(),
        claimed: { issueId: issue, artifactId: 'z-kept' as never },
      })
      for (let n = 0; n < size; n++)
        await f.files.put(blobKey(`artifacts/${issue}/z-kept/${n}`), new Uint8Array([1]))
      for (let n = 0; n < 5; n++)
        await f.files.put(blobKey(`artifacts/${issue}/a-orphan/${n}`), new Uint8Array([1]))
      const target = { kind: FILE_ORPHAN_AUDIT.kind, workspace: store.workspaceId }
      if (phase === 'delete') {
        for (let n = 0; n < 4; n++) {
          expect((await runJobNow(store.database, f.kinds, target))?.outcome).not.toBe('failed')
          const state = JSON.parse(
            (await store.database.jobs.get(store.workspaceId, target.kind, ''))!.payloadJson!,
          )
          if (state.phase === 'delete') break
        }
      }
      const current = await store.database.jobs.get(store.workspaceId, target.kind, '')
      await store.database.jobs.schedule({
        workspace: store.workspaceId,
        kind: target.kind,
        key: '',
        lane: 'worker',
        dueAt: 0,
        payloadJson: current?.payloadJson ?? null,
      })
      const runner = new JobRunner({ database: store.database, kinds: f.kinds, lane: 'worker' })
      const sample = await countStatements(store, () =>
        runner.runNow(target.kind, store.workspaceId),
      )
      await runner.close(0)
      expect(sample.result?.outcome).not.toBe('failed')
      const referenceReads = [...sample.byQuery].filter(([sql]) => /from \(values/i.test(sql))
      expect(referenceReads.reduce((n, [, count]) => n + count, 0)).toBe(1)
      const pendingReads = [...sample.byQuery].filter(([sql]) =>
        /from ["`]?blob_deletions["`]?/i.test(sql),
      )
      expect(pendingReads.reduce((n, [, count]) => n + count, 0)).toBe(1)
      counts.push(sample.statements)
      if (phase === 'delete') {
        for (let n = 0; n < 5; n++)
          expect(await f.files.head(blobKey(`artifacts/${issue}/a-orphan/${n}`))).toBeUndefined()
      } else {
        const state = JSON.parse(
          (await store.database.jobs.get(store.workspaceId, target.kind, ''))!.payloadJson!,
        )
        expect(state.roots.artifacts.listed).toBe(Math.min(100, size + 5))
      }
    }
    // Both engines: claim, pending-deletion read, reference read, progress and finish.
    // The pending-deletion read protects queued deletions in either phase. Deletes also
    // renew the hold and reserve their allowance before touching storage.
    expect(counts).toEqual(phase === 'count' ? [5, 5] : [7, 7])
  })

it('a write between batches stays owed after later roots finish empty', async () => {
  const f = await fixture(false, true)
  const target = { kind: FILE_ORPHAN_AUDIT.kind, workspace: f.store.workspaceId }
  await runJobNow(f.store.database, f.kinds, target)
  const orphan = blobKey('artifacts/iss_expiry/behind-cursor/file')
  await f.files.put(orphan, new Uint8Array([1]))
  await finishAudit(f)
  const next = await f.store.database.jobs.get(f.store.workspaceId, target.kind, '')
  expect(next?.dueAt).toBeGreaterThanOrEqual(f.time() + UPLOAD_MAX_AGE_MS - 1_000)
  expect(next?.payloadJson).toBeNull()
  await runJobNow(f.store.database, f.kinds, target)
  await finishAudit(f)
  expect(await f.files.head(orphan)).toBeUndefined()
})
