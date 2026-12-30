/**
 * THE PACK JOB OF A QUIET SESSION (POD-9058), on the run's engine (SQLite, and Postgres on
 * `server-store-pg`), over a local folder and the S3 fake.
 *
 * A session quiet for 7 days ends with no `chat_items` row, its seqs covered once by its packs,
 * and every item as it was. A run that dies between its file and its commit loses and doubles
 * nothing; an item appended or changed during a run is neither lost nor packed twice; a session
 * active in the last 7 days is not packed; an item after packing continues the rev count; the
 * session's purge removes its packs and their files.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BlobStorage, type BlobStore, blobKey } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { S3BlobStorage } from '@podium/blob-store/s3'
import { S3Fake } from '@podium/blob-store/s3-fake'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { missingPackItem, type PackedKeys } from '../../store/chat-items'
import { decodeChatPack, readAll } from '../../store/chat-pack-file'
import { CHAT_PACK_AFTER_MS, CHAT_PACK_JOB_KIND } from '../../store/chat-packs'
import { crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { storeSql } from '../../test-support/store-sql'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import { defineChatPackJob } from './chat-pack-job'
import { storedRuntimeTranscript } from './runtime-transcript'
import { readStoredTranscript } from './transcript-read'

const DAY = 86_400_000
/** The test's clock starts well after the database's: a run's `again` at it is never due now. */
const T0 = Date.UTC(2030, 0, 1)
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Backend = 'local-folder' | 's3-fake'

/** The workspace's file storage on `backend`; every call is checked to run outside a write. */
async function storage(backend: Backend): Promise<BlobStorage> {
  if (backend === 'local-folder') {
    const dir = await mkdtemp(join(tmpdir(), 'chat-pack-'))
    cleanups.push(async () => await rm(dir, { recursive: true, force: true }))
    return new LocalBlobStorage({ stateDir: dir })
  }
  const fake = new S3Fake()
  const endpoint = fake.start()
  cleanups.push(async () => await fake.stop())
  return new S3BlobStorage({
    endpoint,
    bucket: fake.bucket,
    region: 'auto',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  })
}

interface Fixture {
  store: SessionStore
  files: BlobStore
  sessionId: SessionId
  clock: { now: number }
  /** `hook`: after each put of the pack job, before its commit. `beforeGet`: before each read. */
  afterPut: { hook?: () => Promise<void>; beforeGet?: () => void }
  kinds: ReturnType<typeof createJobKinds>
}

async function fixture(
  backend: Backend,
  options: { rawBytesPerFile?: number; holdMs?: number } = {},
): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  cleanups.push(async () => await store.close())
  const clock = { now: T0 }
  const afterPut: Fixture['afterPut'] = {}
  const source = await storage(backend)
  const files = source.forWorkspace(store.workspaceId)
  const watched: BlobStore = {
    ...files,
    conditionalWrites: files.conditionalWrites,
    get: async (...args) => {
      afterPut.beforeGet?.()
      return await files.get(...args)
    },
    head: files.head.bind(files),
    delete: files.delete.bind(files),
    list: files.list.bind(files),
    copy: files.copy.bind(files),
    put: async (key, body, opts) => {
      const head = await files.put(key, body, opts)
      await afterPut.hook?.()
      return head
    },
  }
  bindFileJobStorage(
    store.database,
    { forWorkspace: () => watched },
    { runWriter: async (fn) => await fn() },
  )
  const kinds = createJobKinds()
  defineChatPackJob(kinds, { now: () => clock.now, ...options })
  const sessionId = asSessionId('pack-session')
  await seedSessionRow(store, fixtureWriteScope(), {
    id: sessionId,
    ownerUserId: asUserId('user-test-owner'),
    agentKind: 'claude-code',
    cwd: '/w',
    title: 'packed',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: 'podium-pack-session',
    createdAt: new Date(T0).toISOString(),
    finalActivityAt: new Date(T0).toISOString(),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: asMachineId('chat-pack-machine'),
  })
  return { store, files, sessionId, clock, afterPut, kinds }
}

const item = (n: number, text = `item ${n} ${'w'.repeat(n % 97)}`): TranscriptItem => ({
  id: `key-${n}`,
  role: n % 3 === 0 ? 'user' : 'assistant',
  text,
  ts: new Date(T0 + n * 1000).toISOString(),
})

async function append(f: Fixture, batch: readonly TranscriptItem[]) {
  return await storeSql(f.store).transaction(
    async () => await f.store.chatItems.append(f.sessionId, batch, { now: f.clock.now }),
  )
}

/** Run the session's job once, as the worker does. */
async function runOnce(f: Fixture) {
  const result = await runJobNow(f.store.database, f.kinds, {
    kind: CHAT_PACK_JOB_KIND,
    workspace: f.store.workspaceId,
    key: f.sessionId,
  })
  expect(result?.outcome, result?.error).not.toBe('failed')
  return result
}

/**
 * Run the job until it finishes or asks to come back later: `more` makes the row due now by the
 * database's clock, a quiet-time `again` at the test's clock, years later.
 */
async function runToRest(f: Fixture): Promise<number> {
  for (let runs = 1; runs <= 50; runs++) {
    const result = await runOnce(f)
    const row = await jobRow(f)
    if (result?.outcome === 'done' || row === undefined || (row.dueAt ?? 0) > Date.now() + DAY)
      return runs
  }
  throw new Error('the pack job did not come to rest in 50 runs')
}

interface Seen {
  seq: number
  rev: number
  key: string
  item: TranscriptItem
}

async function rowsOf(f: Fixture): Promise<Seen[]> {
  return (await f.store.chatPacks.lowestRows(f.sessionId, 1_000_000)).map((row) => ({
    seq: row.seq,
    rev: row.rev,
    key: row.key,
    item: JSON.parse(row.body) as TranscriptItem,
  }))
}

/** Every item of the session: its packs' files, read back, then its rows. */
async function everything(f: Fixture): Promise<Seen[]> {
  const packed: Seen[] = []
  for (const pack of await f.store.chatPacks.ofSession(f.sessionId)) {
    const got = await f.files.get(blobKey(pack.fileKey))
    if (!got) throw new Error(`pack file ${pack.fileKey} is missing`)
    const bytes = await readAll(got.body)
    expect(bytes.byteLength).toBe(pack.bytes)
    const items = await decodeChatPack(bytes)
    expect(items).toHaveLength(pack.items)
    expect(items[0]?.seq).toBe(pack.firstSeq)
    expect(items.at(-1)?.seq).toBe(pack.lastSeq)
    expect(Math.max(...items.map((entry) => entry.rev))).toBe(pack.maxRev)
    packed.push(...items)
  }
  return [...packed, ...(await rowsOf(f))].sort((a, b) => a.seq - b.seq)
}

/** What the store's page reads answer for a session, by the page asked for. */
type Readings = Map<string, { head: number; items: readonly Seen[] }>

async function readings(f: Fixture): Promise<Readings> {
  const chat = f.store.chatItems
  const out: Readings = new Map()
  for (const limit of [1, 37, 700, 12_000]) {
    out.set(`newest ${limit}`, await chat.newest(f.sessionId, limit))
    for (const seq of [-5, 1, 2, 1_500, 2_501, 4_999, 5_000, 5_001, 9_000]) {
      out.set(`before ${seq} ${limit}`, await chat.before(f.sessionId, seq, limit))
      out.set(`after ${seq} ${limit}`, await chat.after(f.sessionId, seq, limit))
    }
    for (const rev of [0, 1, 2_500, 4_999, 5_000, 5_001, 5_002])
      out.set(`since ${rev} ${limit}`, await chat.since(f.sessionId, rev, limit))
  }
  return out
}

/**
 * The pages of a packed session against the same pages before packing. A page reads at most one
 * pack file, so a page that crosses a pack's end is shorter: it holds the items nearest its
 * bound (the newest of a `newest` or `before` page, the oldest of an `after` page), never none
 * where there were some. A `since` page is the same.
 */
function expectSamePages(packed: Readings, unpacked: Readings): void {
  for (const [name, was] of unpacked) {
    const now = packed.get(name)
    expect(now?.head, name).toBe(was.head)
    const items = now?.items ?? []
    if (name.startsWith('since')) {
      expect(items, name).toEqual(was.items)
      continue
    }
    if (was.items.length > 0) expect(items.length, name).toBeGreaterThan(0)
    const nearest = name.startsWith('after')
      ? was.items.slice(0, items.length)
      : was.items.slice(was.items.length - items.length)
    expect(items, name).toEqual(nearest)
  }
}

/** Every item, read as a reader pages back from the newest. */
async function pagedBack(f: Fixture, size: number): Promise<Seen[]> {
  let page = await f.store.chatItems.newest(f.sessionId, size)
  const out = [...page.items]
  for (let first = out[0]; first !== undefined; first = page.items[0]) {
    page = await f.store.chatItems.before(f.sessionId, first.seq, size)
    out.unshift(...page.items)
  }
  return out
}

async function packFiles(f: Fixture): Promise<string[]> {
  const keys: string[] = []
  for await (const entry of f.files.list(blobKey('chat'))) keys.push(entry.key)
  return keys
}

async function jobRow(f: Fixture) {
  return await f.store.database.jobs.get(f.store.workspaceId, CHAT_PACK_JOB_KIND, f.sessionId)
}

describe.each(['local-folder', 's3-fake'] as const)('the pack job on %s', (backend) => {
  it('packs a session of 5,000 items quiet for 7 days: no rows, every seq once, every item as it was', async () => {
    const f = await fixture(backend, { rawBytesPerFile: 64 * 1024 })
    for (let start = 0; start < 5_000; start += 1_000)
      await append(
        f,
        Array.from({ length: 1_000 }, (_, n) => item(start + n)),
      )
    // Some items changed later: they keep their seq and take a later rev.
    await append(f, [item(10, 'changed ten'), item(4_000, 'changed four thousand')])
    const before = await rowsOf(f)
    expect(before).toHaveLength(5_000)
    const unpacked = await readings(f)
    const reader = await storedRuntimeTranscript(f.store.chatItems, f.sessionId)
    expect(reader).toHaveLength(5_000)
    // The first append inserted the job, due when the session could first be quiet.
    expect((await jobRow(f))?.dueAt).toBe(T0 + CHAT_PACK_AFTER_MS)

    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    // One run: the lowest items packed, the rest still rows. The pages read across both.
    await runOnce(f)
    expect((await rowsOf(f)).length).toBeLessThan(5_000)
    expectSamePages(await readings(f), unpacked)
    const runs = 1 + (await runToRest(f))
    expect(await rowsOf(f)).toEqual([])
    const packs = await f.store.chatPacks.ofSession(f.sessionId)
    expect(packs.length).toBeGreaterThan(1)
    expect(runs).toBe(packs.length)
    // The ranges cover every seq once, in order, without overlap.
    for (const [n, pack] of packs.entries()) {
      const previous = packs[n - 1]
      if (previous) expect(pack.firstSeq).toBeGreaterThan(previous.lastSeq)
      expect(pack.fileKey).toMatch(/^chat\/pack-session\/-?[0-9]+-[0-9a-f]{16}$/)
      expect(pack.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect((await packFiles(f)).sort()).toEqual(packs.map((pack) => pack.fileKey).sort())
    expect(await everything(f)).toEqual(before)
    // Readers do not see a difference: the pages, the reader of the newest items, a walk back.
    expectSamePages(await readings(f), unpacked)
    expect(await storedRuntimeTranscript(f.store.chatItems, f.sessionId)).toEqual(reader)
    expect(await storedRuntimeTranscript(f.store.chatItems, f.sessionId, 3_000)).toEqual(
      reader.slice(-3_000),
    )
    expect(await pagedBack(f, 450)).toEqual(before)
    // Finished: the job's row is gone, and the head still counts the packs.
    expect(await jobRow(f)).toBeUndefined()
    expect(await f.store.chatItems.head(f.sessionId)).toBe(5_002)
  })

  it('a session active in the last 7 days is not packed; it comes back 7 days after its newest item', async () => {
    const f = await fixture(backend)
    await append(f, [item(1), item(2)])
    f.clock.now = T0 + 3 * DAY
    await append(f, [item(3)])
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    const result = await runOnce(f)
    expect(result?.outcome).toBe('again')
    expect(await rowsOf(f)).toHaveLength(3)
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual([])
    expect(await packFiles(f)).toEqual([])
    expect((await jobRow(f))?.dueAt).toBe(T0 + 3 * DAY + CHAT_PACK_AFTER_MS)
    // A changed item counts as activity too.
    f.clock.now = T0 + 9 * DAY
    await append(f, [item(1, 'changed')])
    f.clock.now = T0 + 3 * DAY + CHAT_PACK_AFTER_MS
    expect((await runOnce(f))?.outcome).toBe('again')
    expect(await rowsOf(f)).toHaveLength(3)
    expect((await jobRow(f))?.dueAt).toBe(T0 + 9 * DAY + CHAT_PACK_AFTER_MS)
  })

  it('a run killed between its file and its commit leaves the rows; the next run finishes with nothing lost or doubled', async () => {
    const f = await fixture(backend, { holdMs: 300 })
    await append(
      f,
      Array.from({ length: 300 }, (_, n) => item(n)),
    )
    const before = await rowsOf(f)
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    let crashedFiles: string[] = []
    f.afterPut.hook = async () => {
      crashedFiles = await packFiles(f)
    }
    const takeover = await crashBetweenEffectAndFinish(f.store.database, f.kinds, {
      kind: CHAT_PACK_JOB_KIND,
      workspace: f.store.workspaceId,
      key: f.sessionId,
    })
    // The crashed run wrote its file; its commit rolled back, so every row is still there.
    expect(crashedFiles).toHaveLength(1)
    expect(takeover?.outcome).toBe('done')
    expect(await rowsOf(f)).toEqual([])
    const packs = await f.store.chatPacks.ofSession(f.sessionId)
    expect(packs).toHaveLength(1)
    // The next run wrote the same file under the same key, and adopted it.
    expect(await packFiles(f)).toEqual(crashedFiles)
    expect(packs[0]?.fileKey).toBe(crashedFiles[0])
    expect(await everything(f)).toEqual(before)
  })

  it('a file left by a dead run with rows changed since stays an orphan; the next run packs the rows as they are', async () => {
    const f = await fixture(backend, { holdMs: 300 })
    await append(
      f,
      Array.from({ length: 50 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    let changed = false
    f.afterPut.hook = async () => {
      if (changed) return
      changed = true
      // The session wakes up between the dead run's file and its commit.
      await append(f, [item(5, 'changed while packing')])
    }
    const takeover = await crashBetweenEffectAndFinish(f.store.database, f.kinds, {
      kind: CHAT_PACK_JOB_KIND,
      workspace: f.store.workspaceId,
      key: f.sessionId,
    })
    // The item changed just now: the session is not quiet, nothing is packed yet.
    expect(takeover?.outcome).toBe('again')
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual([])
    const before = await rowsOf(f)
    f.clock.now += CHAT_PACK_AFTER_MS
    await runToRest(f)
    expect(await everything(f)).toEqual(before)
    const packs = await f.store.chatPacks.ofSession(f.sessionId)
    expect(packs).toHaveLength(1)
    // The dead run's file is not the pack's: an orphan for the file audit.
    const files = await packFiles(f)
    expect(files).toHaveLength(2)
    expect(files).toContain(packs[0]?.fileKey)
  })

  it('an item appended while the job runs is neither lost nor packed twice', async () => {
    const f = await fixture(backend)
    await append(
      f,
      Array.from({ length: 100 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    let appended = false
    f.afterPut.hook = async () => {
      if (appended) return
      appended = true
      await append(f, [item(100, 'appended during the run')])
    }
    await runToRest(f)
    // The packed range's rows went; the new item stays a row, above the range.
    const [pack] = await f.store.chatPacks.ofSession(f.sessionId)
    expect(pack).toMatchObject({ firstSeq: 1, lastSeq: 100, items: 100, maxRev: 100 })
    expect((await rowsOf(f)).map((row) => [row.seq, row.rev, row.key])).toEqual([
      [101, 101, 'key-100'],
    ])
    // The session was active just now: the job comes back 7 days after the new item.
    expect((await jobRow(f))?.dueAt).toBe(f.clock.now + CHAT_PACK_AFTER_MS)
    f.clock.now += CHAT_PACK_AFTER_MS
    await runToRest(f)
    const all = await everything(f)
    expect(all.map((entry) => entry.key)).toEqual(Array.from({ length: 101 }, (_, n) => `key-${n}`))
    expect(new Set(all.map((entry) => entry.seq)).size).toBe(101)
    expect(await rowsOf(f)).toEqual([])
  })

  it('an item of the range changed while the job runs is packed as it is now, once', async () => {
    const f = await fixture(backend)
    await append(
      f,
      Array.from({ length: 40 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    let changed = false
    f.afterPut.hook = async () => {
      if (changed) return
      changed = true
      await storeSql(f.store).transaction(
        async () =>
          await f.store.chatItems.append(f.sessionId, [item(7, 'changed during the run')], {
            // Written with an old time, so the session still counts as quiet.
            now: T0,
          }),
      )
    }
    await runToRest(f)
    const all = await everything(f)
    expect(all).toHaveLength(40)
    expect(all.find((entry) => entry.key === 'key-7')).toMatchObject({
      seq: 8,
      rev: 41,
      item: { text: 'changed during the run' },
    })
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toHaveLength(1)
  })

  it('an item after every row was packed takes head rev + 1 and its place after the packed items', async () => {
    const f = await fixture(backend)
    await append(
      f,
      Array.from({ length: 30 }, (_, n) => item(n)),
    )
    await append(f, [item(3, 'changed')])
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    await runToRest(f)
    expect(await rowsOf(f)).toEqual([])
    expect(await jobRow(f)).toBeUndefined()
    expect(await f.store.chatItems.head(f.sessionId)).toBe(31)

    const [placed] = await append(f, [item(30, 'after packing')])
    expect(placed).toMatchObject({ key: 'key-30', seq: 32, rev: 32, change: 'new' })
    // The session's first row again: its job is back, due 7 days on.
    expect((await jobRow(f))?.dueAt).toBe(f.clock.now + CHAT_PACK_AFTER_MS)
    const all = await everything(f)
    expect(all.at(-1)).toMatchObject({ seq: 32, rev: 32, key: 'key-30' })
    expect(all.map((entry) => entry.seq)).toEqual(
      [...all.map((entry) => entry.seq)].sort((a, b) => a - b),
    )
    expect(all).toHaveLength(31)
    // It reads after the packed items, in one page and from a cursor before packing.
    const newest = await f.store.chatItems.newest(f.sessionId, 3)
    expect(newest.head).toBe(32)
    expect(newest.items.map((entry) => entry.key)).toEqual(['key-28', 'key-29', 'key-30'])
    const since = await f.store.chatItems.since(f.sessionId, 30, 10)
    expect(since.items.map((entry) => [entry.key, entry.rev])).toEqual([
      ['key-3', 31],
      ['key-30', 32],
    ])
  })

  it('copied older items get the job and are packed; a copy run again skips what the packs hold', async () => {
    const f = await fixture(backend)
    const older = Array.from({ length: 20 }, (_, n) => ({ item: item(n), seq: n - 19 }))
    const copy = async (batch: typeof older) =>
      await copyOlderNow(batch, await f.store.chatItems.packedKeys(f.sessionId))
    const copyOlderNow = async (batch: typeof older, packed: PackedKeys) =>
      await storeSql(f.store).transaction(
        async () => await f.store.chatItems.copyOlder(f.sessionId, batch, packed, f.clock.now),
      )
    const nothingPacked = await f.store.chatItems.packedKeys(f.sessionId)
    expect(await copy(older)).toBe(20)
    // The session's first rows came from the copy: its job is there.
    expect((await jobRow(f))?.dueAt).toBe(T0 + CHAT_PACK_AFTER_MS)
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    await runToRest(f)
    expect(await rowsOf(f)).toEqual([])
    const packed = await everything(f)
    expect(packed.map((entry) => entry.seq)).toEqual(older.map((entry) => entry.seq))

    // The copy again, as on a workspace's new home, and one item it had not copied before.
    expect(await copy([...older, { item: item(99), seq: -40 }])).toBe(1)
    const all = await everything(f)
    expect(all).toHaveLength(21)
    // A packed key is stored, whatever seq the copy would give it now (POD-9189).
    expect(await copy(older.map((entry) => ({ ...entry, seq: entry.seq - 100 })))).toBe(0)
    // What was read before the session was packed is refused, not copied a second time.
    await expect(copyOlderNow(older, nothingPacked)).rejects.toThrow(/was packed while/)
    // Its rev is above every packed one.
    expect(all[0]).toMatchObject({ seq: -40, key: 'key-99', rev: 21 })
    expect(await f.store.chatItems.head(f.sessionId)).toBe(21)
  })

  it("the session's purge removes its rows, its packs and their files", async () => {
    const f = await fixture(backend, { rawBytesPerFile: 2 * 1024 })
    await append(
      f,
      Array.from({ length: 60 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    await runOnce(f)
    expect(await f.store.chatPacks.ofSession(f.sessionId)).not.toEqual([])
    expect(await rowsOf(f)).not.toEqual([])
    expect(await packFiles(f)).not.toEqual([])

    await f.store.sessions.purgeSession(fixtureWriteScope(), f.sessionId)
    expect(await rowsOf(f)).toEqual([])
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual([])
    // No retention window here: the files go after the commit.
    await vi.waitFor(async () => expect(await packFiles(f)).toEqual([]))
    // The job finds nothing left and finishes.
    expect((await runOnce(f))?.outcome).toBe('done')
    expect(await jobRow(f)).toBeUndefined()
  })

  it('with a retention window, the purge hands the pack files to deferred deletion in its commit', async () => {
    vi.stubEnv('PODIUM_BLOB_DELETE_DELAY_DAYS', '7')
    const f = await fixture(backend)
    await append(
      f,
      Array.from({ length: 10 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    await runToRest(f)
    const [pack] = await f.store.chatPacks.ofSession(f.sessionId)
    await f.store.sessions.purgeSession(fixtureWriteScope(), f.sessionId)
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual([])
    const queued = await storeSql(f.store).all<{ key: string }>(sql`SELECT key FROM blob_deletions`)
    expect(queued.map((row) => row.key)).toEqual([pack?.fileKey])
    // Kept for the window.
    expect(await packFiles(f)).toEqual([pack?.fileKey])
  })
})

describe('a pack file that cannot be read (POD-9535)', () => {
  /** A session of 600 items in at least three packs, then two rows. */
  async function packed() {
    const f = await fixture('local-folder', { rawBytesPerFile: 16 * 1024 })
    await append(
      f,
      Array.from({ length: 600 }, (_, n) => item(n)),
    )
    f.clock.now = T0 + CHAT_PACK_AFTER_MS
    await runToRest(f)
    await append(f, [item(900), item(901)])
    const all = await everything(f)
    const packs = await f.store.chatPacks.ofSession(f.sessionId)
    expect(packs.length).toBeGreaterThanOrEqual(3)
    return { f, all, packs }
  }
  const outside = (all: Seen[], pack: { firstSeq: number; lastSeq: number }) =>
    all.filter((entry) => entry.seq < pack.firstSeq || entry.seq > pack.lastSeq)

  it.each([
    ['the newest', -1, 'missing'],
    ['a middle', 1, 'missing'],
    ['the oldest', 0, 'missing'],
    ['a middle', 1, 'damaged'],
  ] as const)('%s pack (%i) is %s: one notice stands for its items, every other item is read', async (_name, at, how) => {
    const { f, all, packs } = await packed()
    const bad = packs.at(at)!
    if (how === 'missing') await f.files.delete(blobKey(bad.fileKey))
    else await f.files.put(blobKey(bad.fileKey), new Uint8Array([1, 2, 3]))
    const notice = missingPackItem(bad)
    const want = [...outside(all, bad), notice].sort((a, b) => a.seq - b.seq)
    expect(await pagedBack(f, 50)).toEqual(want)

    // The chat's own pages, back from the newest and forward from the first.
    for (const direction of ['before', 'after'] as const) {
      const read: TranscriptItem[] = []
      let anchor = direction === 'after' ? 's:-1' : undefined
      for (let pages = 0; ; pages++) {
        expect(pages).toBeLessThan(100)
        const page = await readStoredTranscript(f.store.chatItems, {
          sessionId: f.sessionId,
          direction,
          limit: 70,
          ...(anchor ? { anchor } : {}),
        })
        if (direction === 'before') read.unshift(...page.items)
        else read.push(...page.items)
        if (!page.hasMore) break
        anchor = direction === 'before' ? page.head : page.tail
      }
      expect(read, direction).toEqual(want.map((entry) => entry.item))
    }
    expect(await storedRuntimeTranscript(f.store.chatItems, f.sessionId)).toEqual(
      want.map((entry) => entry.item),
    )
    // Nothing is thrown away: the pack's row stays, and so does a damaged file.
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual(packs)
    if (how === 'damaged') expect(await packFiles(f)).toContain(bad.fileKey)
  })

  it('says it is missing only while it is: a file that comes back is read again', async () => {
    const { f, all, packs } = await packed()
    const bad = packs[1]!
    const kept = await readAll((await f.files.get(blobKey(bad.fileKey)))!.body)
    await f.files.delete(blobKey(bad.fileKey))
    expect(await pagedBack(f, 50)).toContainEqual(missingPackItem(bad))
    await f.files.put(blobKey(bad.fileKey), kept)
    expect(await pagedBack(f, 50)).toEqual(all)
  })

  it('a storage that does not answer leaves the newer items, with more to read', async () => {
    const { f, all, packs } = await packed()
    f.afterPut.beforeGet = () => {
      throw new Error('no answer')
    }
    const input = { sessionId: f.sessionId, direction: 'before', limit: 70 } as const
    const page = await readStoredTranscript(f.store.chatItems, input)
    expect(page.items.map((entry) => entry.id)).toEqual(['key-900', 'key-901'])
    expect(page.hasMore).toBe(true)
    // The next page has nothing to show: it fails, and the reader asks again.
    await expect(
      readStoredTranscript(f.store.chatItems, { ...input, anchor: page.head! }),
    ).rejects.toThrow('conversation pack file could not be read')
    f.afterPut.beforeGet = undefined
    expect(await pagedBack(f, 50)).toEqual(all)
    expect(await f.store.chatPacks.ofSession(f.sessionId)).toEqual(packs)
  })
})
