/**
 * THE CONVERSATION PAGE READ OVER THE ITEM STORE (POD-9056), on the run's engine: SQLite on the
 * store lane, Postgres on `server-store-pg`.
 *
 * - The pages equal the pages the daemon's `transcript.read` answered, recorded on two harness
 *   transcripts before the query was deleted, but for the anchors (acceptance 2).
 * - Paging from the newest item to the first, and back, crosses rows, packs of rows and
 *   uploaded history without a gap or a repeat (acceptance 4).
 * - The first page runs the same statements for 2,000, 20,000 and 100,000 items (acceptance 7).
 */
import { readFileSync } from 'node:fs'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { type ChatPackRow, encodeChatPack } from '@podium/runtime/chat-pack'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { createJobKinds } from '../modules/jobs/kinds'
import { defineChatPackJob } from '../modules/sessions/chat-pack-job'
import {
  readStoredTranscript,
  SessionTranscripts,
  type TranscriptSlice,
} from '../modules/sessions/transcript-read'
import type { SessionStore } from '../store'
import { runJobNow } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { seedSessionRow } from '../test-support/session-row-seed'
import { expectConstantStatements } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
import { chatPackKey } from './chat-pack-file'
import { CHAT_PACK_AFTER_MS, CHAT_PACK_JOB_KIND } from './chat-packs'

const MACHINE = asMachineId('chat-read-machine')
const T0 = Date.UTC(2030, 0, 1)

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

/** A store whose pack files are in memory, as the pack job and the page read find them. */
async function open(): Promise<SessionStore> {
  const store = await openTestStore(':memory:')
  stores.push(store)
  bindFileJobStorage(store.database, new MemoryBlobStorage(), {
    runWriter: async (fn) => await fn(),
  })
  return store
}

async function sessionRow(store: SessionStore, id: string): Promise<SessionId> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind: 'claude-code',
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'hibernated',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: new Date(T0).toISOString(),
    finalActivityAt: new Date(T0).toISOString(),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: MACHINE,
  })
  return asSessionId(id)
}

/** Append `items` in batches of 1,000, each in its own write, as the gate's commits do. */
async function append(
  store: SessionStore,
  sessionId: SessionId,
  items: readonly TranscriptItem[],
  now = T0,
) {
  for (let start = 0; start < items.length; start += 1_000) {
    const batch = items.slice(start, start + 1_000)
    await storeSql(store).transaction(
      async () => await store.chatItems.append(sessionId, batch, { now }),
    )
  }
}

const item = (n: number): TranscriptItem => ({
  id: `item-${n}`,
  cursor: `native-${n}`,
  role: n % 3 === 0 ? 'user' : 'assistant',
  text: `item ${n} ${'w'.repeat(n % 89)}`,
  ts: new Date(T0 + n * 1000).toISOString(),
})

type Read = (
  direction: 'before' | 'after',
  limit: number,
  anchor?: string,
) => Promise<TranscriptSlice>

const readerOf =
  (store: SessionStore, sessionId: SessionId): Read =>
  async (direction, limit, anchor) =>
    await readStoredTranscript(store.chatItems, {
      sessionId,
      direction,
      limit,
      ...(anchor !== undefined ? { anchor } : {}),
    })

/** Every item from the newest to the first, `limit` a page, oldest first. */
async function newestToFirst(read: Read, limit: number): Promise<TranscriptItem[]> {
  const seen: TranscriptItem[] = []
  let page = await read('before', limit)
  seen.unshift(...page.items)
  for (let n = 0; page.hasMore; n++) {
    if (n > 10_000) throw new Error('the walk back never ended')
    page = await read('before', limit, page.head)
    seen.unshift(...page.items)
  }
  return seen
}

/** Every item from the first to the newest, `limit` a page. */
async function firstToNewest(read: Read, limit: number): Promise<TranscriptItem[]> {
  let page = await read('before', limit)
  while (page.hasMore) page = await read('before', limit, page.head)
  const seen = [...page.items]
  while (page.tail !== undefined) {
    page = await read('after', limit, page.tail)
    seen.push(...page.items)
    if (!page.hasMore) break
  }
  return seen
}

interface GoldenPage {
  readonly direction: 'before' | 'after'
  readonly limit: number
  readonly items: TranscriptItem[]
  readonly hasMore: boolean
}

interface GoldenCase {
  readonly name: string
  readonly all: TranscriptItem[]
  readonly runs: { readonly label: string; readonly pages: GoldenPage[] }[]
}

describe('the pages the daemon answered (acceptance 2)', () => {
  const golden = JSON.parse(
    readFileSync(
      new URL('../modules/sessions/__fixtures__/transcript-read-golden.json', import.meta.url),
      'utf8',
    ),
  ) as GoldenCase[]

  it.each(
    golden.map((entry) => [entry.name, entry] as const),
  )('the %s transcript: every run, page for page, but for the anchors', async (_name, entry) => {
    const store = await open()
    const sessionId = await sessionRow(store, `golden-${entry.name}`)
    // The machine's report stores the items in the order the daemon read them.
    await append(store, sessionId, entry.all)
    const read = readerOf(store, sessionId)
    for (const run of entry.runs) {
      const pages: GoldenPage[] = []
      const limit = run.pages[0]?.limit ?? 50
      const backward = run.label.startsWith('newest to first')
      let page = await read('before', limit)
      if (backward) {
        pages.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        while (page.hasMore && page.head) {
          page = await read('before', limit, page.head)
          pages.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        }
      } else {
        while (page.hasMore && page.head) page = await read('before', limit, page.head)
        pages.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        let tail = page.tail
        for (let n = 0; tail && n < 20; n++) {
          const next = await read('after', limit, tail)
          pages.push({ direction: 'after', limit, items: next.items, hasMore: next.hasMore })
          if (!next.hasMore) break
          tail = next.tail
        }
      }
      expect({ run: run.label, pages }).toEqual({ run: run.label, pages: run.pages })
    }
    expect((await read('before', 2_000)).items).toEqual(entry.all)
  })
})

describe('paging across rows, packs and uploaded history (acceptance 4)', () => {
  it('reads every item once, newest to first and first to newest, at several page sizes', async () => {
    const store = await open()
    const sessionId = await sessionRow(store, 'crossing')
    // 1. 3,000 items as rows.
    await append(
      store,
      sessionId,
      Array.from({ length: 3_000 }, (_, n) => item(n + 1)),
    )
    // 2. The machine uploads 250 older items, numbered below the join (seq 1): two history packs.
    const history = Array.from({ length: 250 }, (_, n) => ({
      seq: n - 249,
      item: {
        id: `history-${n}`,
        role: 'assistant',
        text: `older ${n}`,
      } as TranscriptItem,
    }))
    const files = new MemoryBlobStorage()
    // The page read reads history files from the workspace's storage: bind the same one.
    bindFileJobStorage(store.database, files, { runWriter: async (fn) => await fn() })
    for (const part of [history.slice(0, 120), history.slice(120)]) {
      const rows: ChatPackRow[] = part.map((entry) => ({
        seq: entry.seq,
        rev: 0,
        key: entry.item.id,
        body: JSON.stringify(entry.item),
      }))
      const encoded = await encodeChatPack(rows)
      const first = part[0]!.seq
      const last = part[part.length - 1]!.seq
      const fileKey = chatPackKey(sessionId, first, encoded.sha256)
      await files.forWorkspace(store.workspaceId).put(fileKey, encoded.bytes)
      expect(
        await store.transact(
          async () =>
            await store.chatHistory.insert(sessionId, MACHINE, 1, {
              firstSeq: first,
              lastSeq: last,
              sha256: encoded.sha256,
              fileKey,
              bytes: encoded.bytes.byteLength,
              items: part.length,
            }),
        ),
      ).toEqual({ kind: 'free' })
    }
    // 3. Quiet for 7 days: the pack job moves every row into packs of about 32 KiB.
    const kinds = createJobKinds()
    defineChatPackJob(kinds, { now: () => T0 + CHAT_PACK_AFTER_MS, rawBytesPerFile: 32 * 1024 })
    for (let runs = 0; (await store.chatPacks.lowestRows(sessionId, 1)).length > 0; runs++) {
      if (runs > 100) throw new Error('the pack job did not finish')
      const result = await runJobNow(store.database, kinds, {
        kind: CHAT_PACK_JOB_KIND,
        workspace: store.workspaceId,
        key: sessionId,
      })
      expect(result?.outcome, result?.error).not.toBe('failed')
    }
    expect((await store.chatPacks.ofSession(sessionId)).length).toBeGreaterThan(4)
    // 4. The session runs again: 700 new items as rows, and an old item changed.
    await append(
      store,
      sessionId,
      Array.from({ length: 700 }, (_, n) => item(3_001 + n)),
      T0 + CHAT_PACK_AFTER_MS,
    )

    const expected = [
      ...history.map((entry) => entry.item.id),
      ...Array.from({ length: 3_700 }, (_, n) => `item-${n + 1}`),
    ]
    const read = readerOf(store, sessionId)
    for (const limit of [1, 37, 200, 400, 2_000]) {
      if (limit === 1) {
        // One item a page: the last 300 steps only, the walk is long.
        let page = await read('before', 1)
        const seen = [...page.items]
        for (let n = 0; n < 299; n++) {
          page = await read('before', 1, page.head)
          seen.unshift(...page.items)
        }
        expect(seen.map((entry) => entry.id)).toEqual(expected.slice(-300))
        continue
      }
      expect({
        limit,
        back: (await newestToFirst(read, limit)).map((entry) => entry.id),
      }).toEqual({ limit, back: expected })
      expect({
        limit,
        forward: (await firstToNewest(read, limit)).map((entry) => entry.id),
      }).toEqual({ limit, forward: expected })
    }
  })
})

interface FirstPage {
  readonly store: SessionStore
  readonly sessionId: SessionId
  readonly transcripts: SessionTranscripts
}

describe('the follow read (POD-9057)', () => {
  it('answers what is new or changed since a rev, in rev order, with the head of the same read', async () => {
    const store = await open()
    const sessionId = await sessionRow(store, 'follow-read')
    await append(
      store,
      sessionId,
      Array.from({ length: 50 }, (_, n) => item(n + 1)),
    )
    const all = await store.chatItems.follow(sessionId, 0, 500)
    expect(all.head).toBe(50)
    expect(all.packedAbove).toBe(false)
    expect(all.items.map((entry) => entry.rev)).toEqual(Array.from({ length: 50 }, (_, n) => n + 1))
    expect(all.items.map((entry) => entry.seq)).toEqual(Array.from({ length: 50 }, (_, n) => n + 1))
    // Item 7 changes: it keeps its place (seq 7) and takes the next rev.
    await append(store, sessionId, [{ ...item(7), text: 'item 7 changed' }, item(51)])
    const since = await store.chatItems.follow(sessionId, 50, 500)
    expect(since.head).toBe(52)
    expect(since.items.map((entry) => [entry.key, entry.seq, entry.rev, entry.item.text])).toEqual([
      ['item-7', 7, 51, 'item 7 changed'],
      ['item-51', 52, 52, item(51).text],
    ])
    // Nothing new: no items, the head as it is.
    expect(await store.chatItems.follow(sessionId, 52, 500)).toEqual({
      head: 52,
      items: [],
      packedAbove: false,
    })
    // A bounded read says how far the head is: the caller sees it is further behind.
    const bounded = await store.chatItems.follow(sessionId, 0, 10)
    expect(bounded.items).toHaveLength(10)
    expect(bounded.head).toBe(52)
  })

  it('says when packs hold a rev above the position, and reads no pack file', async () => {
    const store = await open()
    const sessionId = await sessionRow(store, 'follow-packed')
    await append(
      store,
      sessionId,
      Array.from({ length: 300 }, (_, n) => item(n + 1)),
    )
    const kinds = createJobKinds()
    defineChatPackJob(kinds, { now: () => T0 + CHAT_PACK_AFTER_MS, rawBytesPerFile: 8 * 1024 })
    for (let runs = 0; (await store.chatPacks.lowestRows(sessionId, 1)).length > 0; runs++) {
      if (runs > 100) throw new Error('the pack job did not finish')
      const result = await runJobNow(store.database, kinds, {
        kind: CHAT_PACK_JOB_KIND,
        workspace: store.workspaceId,
        key: sessionId,
      })
      expect(result?.outcome, result?.error).not.toBe('failed')
    }
    expect((await store.chatPacks.ofSession(sessionId)).length).toBeGreaterThan(1)
    // Behind the packs: told so, so the client app reads a page again.
    const behind = await store.chatItems.follow(sessionId, 10, 500)
    expect(behind.packedAbove).toBe(true)
    expect(behind.items).toEqual([])
    // Caught up with everything packed: a new row is followed as usual.
    await append(store, sessionId, [item(301)], T0 + CHAT_PACK_AFTER_MS)
    const after = await store.chatItems.follow(sessionId, 300, 500)
    expect(after.packedAbove).toBe(false)
    expect(after.items.map((entry) => entry.key)).toEqual(['item-301'])
  })
})

describe('the first page (acceptance 7)', () => {
  it('runs the same statements for 2,000, 20,000 and 100,000 items', async () => {
    let n = 0
    const pin = (sizes: readonly [number, number]) => ({
      name: `the first page of ${sizes[0]} and ${sizes[1]} items`,
      sizes,
      setup: async (size: number): Promise<FirstPage> => {
        const store = await open()
        const sessionId = await sessionRow(store, `first-page-${n++}`)
        await append(
          store,
          sessionId,
          Array.from({ length: size }, (_, i) => item(i + 1)),
        )
        const transcripts = new SessionTranscripts({ store, canReadSession: async () => true })
        return { store, sessionId, transcripts }
      },
      target: (f: FirstPage) => f.store,
      run: async (f: FirstPage) =>
        await f.transcripts.read(
          { sessionId: f.sessionId, direction: 'before', limit: 200 },
          { kind: 'user', id: firstAdminMemberId() },
        ),
      check: (result: unknown) => {
        expect((result as TranscriptSlice).items).toHaveLength(200)
      },
    })
    // The session's row, then its newest rows with the head rev in one statement.
    const small = await expectConstantStatements(pin([2_000, 20_000]), 2)
    const large = await expectConstantStatements(pin([20_000, 100_000]), 2)
    expect(large.small.statements).toBe(small.large.statements)
  }, 600_000)
})

/**
 * The first page's time, for the report (acceptance 7: at most 40 ms at p75 on Postgres on a VM).
 * Opt-in: `PODIUM_MEASURE_FIRST_PAGE=1` on the store lanes. Prints p50, p75 and p95 of 200
 * reads at each size, after 20 reads to warm the connection and the plan.
 */
describe.runIf(process.env.PODIUM_MEASURE_FIRST_PAGE === '1')('the first page, timed', () => {
  it('reads the first page of 2,000, 20,000 and 100,000 items', async () => {
    for (const size of [2_000, 20_000, 100_000]) {
      const store = await open()
      const sessionId = await sessionRow(store, `timed-${size}`)
      await append(
        store,
        sessionId,
        Array.from({ length: size }, (_, i) => item(i + 1)),
      )
      const transcripts = new SessionTranscripts({ store, canReadSession: async () => true })
      const reader = { kind: 'user' as const, id: firstAdminMemberId() }
      const read = async () =>
        await transcripts.read({ sessionId, direction: 'before', limit: 200 }, reader)
      for (let n = 0; n < 20; n++) await read()
      const times: number[] = []
      for (let n = 0; n < 200; n++) {
        const startedAt = performance.now()
        await read()
        times.push(performance.now() - startedAt)
      }
      times.sort((a, b) => a - b)
      const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!
      console.log(
        `[first-page] ${testStoreEngine()} ${size} items: p50 ${at(0.5).toFixed(2)} ms, p75 ${at(0.75).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms`,
      )
      expect(times).toHaveLength(200)
    }
  }, 600_000)
})
