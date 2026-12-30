/**
 * ONE DAMAGED RECORD NEVER STOPS A WORKSPACE (POD-9535). The load of a workspace restores its
 * running sessions; a chat file that is missing, damaged or not answered for, and a stored value
 * of one session, machine or task that this build cannot read, used to fail it, for every machine
 * and every person. Here each one is planted before the load.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { missingPackItem } from '../../store/chat-items'
import { chatPackKey, encodeChatPack } from '../../store/chat-pack-file'
import { storeChatItems } from '../../test-support/chat-items'
import { issueRowFixture } from '../../test-support/issue-row'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { storeSql } from '../../test-support/store-sql'
import { bindFileJobStorage } from '../files/job-storage'

const DAMAGED = asSessionId('damaged-chat')
const WHOLE = asSessionId('whole-chat')
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const item = (id: string): TranscriptItem => ({
  id,
  role: 'user',
  text: `text of ${id}`,
  ts: '2026-12-01T00:00:00.000Z',
})

async function fixture(): Promise<{ store: SessionStore; files: BlobStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'damaged-record-'))
  cleanups.push(async () => await rm(dir, { recursive: true, force: true }))
  const store = await openTestStore(':memory:')
  cleanups.push(async () => await store.close())
  const files = new LocalBlobStorage({ stateDir: dir }).forWorkspace(store.workspaceId)
  bindFileJobStorage(
    store.database,
    { forWorkspace: () => files },
    { runWriter: async (fn) => await fn() },
  )
  const owner = await firstAdminMemberId(store)
  for (const id of [DAMAGED, WHOLE])
    await seedSessionRow(store, fixtureWriteScope(), {
      id,
      ownerUserId: owner,
      agentKind: 'claude-code',
      cwd: '/w',
      title: id,
      name: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'live',
      exitCode: null,
      durableLabel: `podium-${id}`,
      createdAt: '2026-12-01T00:00:00.000Z',
      finalActivityAt: '2026-12-01T00:00:00.000Z',
      lastResumedAt: null,
      archived: false,
      workState: null,
      machineId: store.hostMachine!.id,
    })
  return { store, files }
}

/** Store `items` and move them to a pack file, as the pack job does. */
async function pack(store: SessionStore, files: BlobStore, id: SessionId, items: TranscriptItem[]) {
  await storeChatItems(store, id, items)
  const encoded = await encodeChatPack(await store.chatPacks.lowestRows(id, 100))
  const fileKey = chatPackKey(id, encoded.firstSeq, encoded.sha256)
  await files.put(fileKey, encoded.bytes)
  const row = {
    firstSeq: encoded.firstSeq,
    lastSeq: encoded.lastSeq,
    maxRev: encoded.maxRev,
    fileKey,
    bytes: encoded.bytes.byteLength,
    items: encoded.items,
    sha256: encoded.sha256,
  }
  const done = await storeSql(store).transaction(
    async () => await store.chatPacks.commitPack(id, row),
  )
  expect(done.committed).toBe(true)
  return row
}

async function load(store: SessionStore): Promise<SessionRegistry> {
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  cleanups.push(async () => await registry.dispose())
  return registry
}

const textsOf = (registry: SessionRegistry, id: SessionId) =>
  registry.live.sessions.sessions
    .get(id)
    ?.terminal.transcriptItems()
    .map((entry) => entry.text)

describe('a workspace loads although', () => {
  it.each(['missing', 'damaged'] as const)('the chat file of one session is %s', async (how) => {
    const { store, files } = await fixture()
    const bad = await pack(store, files, DAMAGED, [item('a'), item('b')])
    await pack(store, files, WHOLE, [item('c')])
    if (how === 'missing') await files.delete(blobKey(bad.fileKey))
    else await files.put(blobKey(bad.fileKey), new Uint8Array([1, 2, 3]))

    const registry = await load(store)
    expect(textsOf(registry, DAMAGED)).toEqual([missingPackItem(bad).item.text])
    expect(textsOf(registry, WHOLE)).toEqual(['text of c'])
    // The row that names the file is kept: a file that is put back is read again.
    expect(await store.chatPacks.ofSession(DAMAGED)).toEqual([bad])
  })

  it('the file storage does not answer; the chat is read by the next reader', async () => {
    const { store, files } = await fixture()
    await pack(store, files, DAMAGED, [item('a'), item('b')])
    const get = vi.spyOn(files, 'get').mockRejectedValue(new Error('no answer'))
    const registry = await load(store)
    expect(textsOf(registry, DAMAGED)).toEqual([])
    get.mockRestore()
    const repository = registry.live.sessions.repository
    const session = registry.live.sessions.sessions.get(DAMAGED)!
    expect(session.transcriptAvailable).toBe(true)
    await repository.ensureTranscript(session)
    expect(textsOf(registry, DAMAGED)).toEqual(['text of a', 'text of b'])
  })

  it('one session names a login harness this build does not know', async () => {
    const { store } = await fixture()
    await storeSql(store).run(
      sql`UPDATE sessions SET login_harness = 'from-a-newer-build' WHERE id = ${DAMAGED}`,
    )
    const registry = await load(store)
    expect([...registry.live.sessions.sessions.keys()].sort()).toEqual([DAMAGED, WHOLE])
    expect((await store.sessions.getSession(DAMAGED))?.loginHarness).toBeUndefined()
  })

  // Postgres refuses text that is not JSON in these columns; both engines take another shape.
  it.each(testStoreEngine() === 'pg' ? ['{"codex":7}'] : ['{"codex":7}', '{"codex":'])(
    'the harness versions and scan notes of one machine are %s',
    async (stored) => {
      const { store } = await fixture()
      const other = asMachineId('damaged-machine')
      await store.machines.upsertMachine({
        id: other,
        name: 'damaged',
        hostname: 'damaged',
        tokenHash: 'token-damaged',
        ownerUserId: await firstAdminMemberId(store),
      })
      await storeSql(store).run(
        sql`UPDATE machines SET harness_versions_json = ${stored}, conversation_scan_diagnostics = ${stored}, availability_json = ${stored} WHERE id = ${other}`,
      )
      const registry = await load(store)
      const listed = await registry.live.machines.listMachines()
      expect(listed.map((machine) => machine.id)).toContain(other)
      expect((await store.machines.getMachine(other))?.harnessVersions).toEqual([])
      expect(await store.machines.conversationScanDiagnostics()).toEqual([])
    },
  )

  it('one task names a cloud place that does not parse', async () => {
    const { store } = await fixture()
    const owner = await firstAdminMemberId(store)
    const id = asIssueId('iss_damaged_place')
    await store.repos.addRepo('/w', store.hostMachine!.id)
    const repo = (await store.repos.listRepos(store.hostMachine!.id))[0]!
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRowFixture({
        id,
        ownerUserId: owner,
        createdByActor: owner,
        createdByOnBehalfOf: owner,
        repoPath: '/w',
        repoId: repo.repoId!,
        machineId: store.hostMachine!.id,
        parentId: null,
        worktreePath: null,
        branch: null,
        blockedBy: [],
        humanQuestionAskedBy: null,
        linearId: null,
        linearIdentifier: null,
        linearUrl: null,
      }),
    )
    await storeSql(store).run(
      sql`UPDATE issues SET cloud_place_json = '{"provider":7}' WHERE id = ${id}`,
    )
    await load(store)
    const read = await store.issues.getIssues([id])
    expect([...read.values()].map((issue) => [issue.id, issue.cloudPlace])).toEqual([[id, null]])
  })
})
