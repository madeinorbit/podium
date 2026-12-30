/**
 * THE COPY OF OLDER ITEMS INTO `chat_items` (POD-9054, `chat.copy-runtime-items`), on the run's
 * engine: SQLite on the store lane, Postgres on `server-store-pg`.
 *
 * A database whose event log holds 50,000 rows is copied in bounded runs. Each session's items
 * take the seqs up to 0, in event order, below the rows the gate wrote (seq 1 on); by key, the
 * place of the first occurrence and the body of the last that is not a reset's; a key the gate
 * stored is left as the gate wrote it. A second copy changes nothing, and a session whose row is
 * gone gets no row.
 */

import type { BlobKey, BlobStore } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
  type TranscriptItem,
  type WorkspaceId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { ledgerFor } from '../ledger-composition'
import { DRIZZLE_MIGRATIONS } from '../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../migrations/pg/manifest.generated'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { createJobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import { CHAT_COPY_RUNTIME_ITEMS } from '../modules/sessions/chat-copy'
import { defineChatCopyJob, planChatCopy } from '../modules/sessions/chat-copy-job'
import { CHAT_PACK, defineChatPackJob } from '../modules/sessions/chat-pack-job'
import type { SessionStore } from '../store'
import { captureLogs } from '../test-support/capture-logs'
import { runJobNow } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { testRecordWritingStores } from '../test-support/record-writing-stores'
import { seedSessionRow } from '../test-support/session-row-seed'
import { storeSql } from '../test-support/store-sql'
import { CHAT_COPY_PROGRESS_KEY } from './chat-items'
import { RUNTIME_EVENT_LOG_KIND } from './runtime-event-kind'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, 0, n)).toISOString()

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
    status: 'live',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: at(0),
    finalActivityAt: at(0),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: asMachineId('chat-copy-machine'),
  })
  return asSessionId(id)
}

const item = (key: string, text: string): TranscriptItem => ({
  id: key,
  cursor: `native:${key}`,
  role: 'assistant',
  text,
  ts: at(1),
})

/** A runtime event's payload, as the gate stored it. */
type Payload =
  | { t: 'item'; item: { kind: 'complete'; item: TranscriptItem } }
  | { t: 'transcript-reset'; items: TranscriptItem[] }
  | { t: 'state'; change: { kind: 'activity' } }

const complete = (entry: TranscriptItem): Payload => ({
  t: 'item',
  item: { kind: 'complete', item: entry },
})

/** Event rows, written 500 to a statement, in order: their ids follow the list. */
async function writeEvents(
  store: SessionStore,
  events: readonly { subject: string; payload: Payload }[],
): Promise<void> {
  const db = storeSql(store)
  for (let start = 0; start < events.length; start += 500) {
    const rows = events.slice(start, start + 500).map(
      (event, index) =>
        sql`(${store.workspaceId}, ${at(start + index)}, ${RUNTIME_EVENT_LOG_KIND}, ${event.subject}, ${JSON.stringify(
          {
            ...event.payload,
            at: at(start + index),
            provenance: 'live',
            cursor: { segmentId: 'copy-segment', components: { seq: start + index + 1 } },
            observerGeneration: 1,
            turnEpoch: 1,
          },
        )})`,
    )
    await db.run(
      sql`INSERT INTO podium_events (workspace_id, ts, kind, subject, payload) VALUES ${sql.join(rows, sql`, `)}`,
    )
  }
}

interface Row {
  item_key: string
  seq: number
  rev: number
  body: string
}

async function rowsOf(store: SessionStore, sessionId: SessionId): Promise<Row[]> {
  const found = await storeSql(store).all<Row>(
    sql`SELECT item_key, seq, rev, CAST(body AS TEXT) AS body FROM chat_items
        WHERE workspace_id = ${store.workspaceId} AND session_id = ${sessionId} ORDER BY seq`,
  )
  return found.map((row) => ({ ...row, seq: Number(row.seq), rev: Number(row.rev) }))
}

/** What the copy must leave: keys in first-occurrence order, each with its last ordinary body. */
function expected(events: readonly { subject: string; payload: Payload }[], subject: string) {
  const order: string[] = []
  const body = new Map<string, TranscriptItem>()
  for (const { subject: of, payload } of events) {
    if (of !== subject) continue
    const found =
      payload.t === 'item'
        ? [{ entry: payload.item.item, insertOnly: false }]
        : payload.t === 'transcript-reset'
          ? payload.items.map((entry) => ({ entry, insertOnly: true }))
          : []
    for (const { entry, insertOnly } of found) {
      if (!body.has(entry.id)) order.push(entry.id)
      if (!insertOnly || !body.has(entry.id)) body.set(entry.id, entry)
    }
  }
  return { order, body }
}

/** Run the job until it is done; the number of runs it took. */
async function copyAll(store: SessionStore, maxItems: number): Promise<number> {
  const kinds = createJobKinds()
  defineChatCopyJob(kinds, maxItems)
  for (let runs = 1; runs <= 60; runs++) {
    const result = await runJobNow(store.database, kinds, {
      kind: CHAT_COPY_RUNTIME_ITEMS.kind,
      workspace: store.workspaceId,
    })
    expect(result?.outcome).toMatch(/^(done|again)$/)
    if (result?.outcome === 'done') return runs
  }
  throw new Error('the copy did not finish in 60 runs')
}

/** Files whose storage does not answer for the keys in `down`. */
class FlakyBlobStorage extends MemoryBlobStorage {
  readonly down = new Set<string>()
  override forWorkspace(workspaceId: WorkspaceId): BlobStore {
    const blobs = super.forWorkspace(workspaceId)
    const get = blobs.get.bind(blobs)
    blobs.get = async (key, ...rest) => {
      if (this.down.has(key)) throw new Error('the storage does not answer')
      return await get(key, ...rest)
    }
    return blobs
  }
}

/** Three sessions, in the copy's order, each with two older items and one item in a pack file. */
async function packedSessions() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  const files = new FlakyBlobStorage()
  bindFileJobStorage(store.database, files, { runWriter: async (fn) => await fn() })
  const ids: SessionId[] = []
  const now = Date.now()
  const kinds = createJobKinds()
  defineChatPackJob(kinds)
  for (const name of ['copy-bad-a', 'copy-bad-b', 'copy-bad-c']) {
    const id = await sessionRow(store, name)
    ids.push(id)
    await writeEvents(
      store,
      ['o-1', 'o-2', 'packed'].map((key) => ({
        subject: id,
        payload: complete(item(key, `older ${key}`)),
      })),
    )
    await store.chatItems.append(id, [item('packed', 'the gate body')], {
      now: now - 8 * 24 * 60 * 60 * 1000,
    })
    for (let run = 0; run < 2; run++)
      await runJobNow(store.database, kinds, {
        kind: CHAT_PACK.kind,
        workspace: store.workspaceId,
        key: id,
      })
  }
  return { store, files, ids: ids as [SessionId, SessionId, SessionId] }
}

/** The copy as its runner runs it, its backoff skipped: each call is the next attempt. */
async function copyAttempts(store: SessionStore) {
  const kinds = createJobKinds()
  const { kind, lane, retry } = defineChatCopyJob(kinds)
  const { rootDb } = store.database.queries
  await rootDb.run(sql`DELETE FROM jobs WHERE kind = ${kind}`)
  await store.database.jobs.schedule({
    workspace: store.workspaceId,
    kind,
    key: '',
    lane,
    dueAt: 0,
    payloadJson: null,
  })
  const { workspaceStore } = testRecordWritingStores(store.database)
  const runner = new JobRunner({ database: store.database, kinds, lane, workspaceStore })
  return {
    limit: retry.limit,
    run: async () => {
      await rootDb.run(sql`UPDATE jobs SET due_at = 0 WHERE kind = ${kind}`)
      const result = await runner.runNow(kind, store.workspaceId)
      return [result?.attempt, result?.outcome, result?.error] as const
    },
    close: async () => await runner.close(0),
  }
}

/** What a session shows once its older items are copied. */
const COPIED = ['older o-1', 'older o-2', 'the gate body']
const textsOf = async (store: SessionStore, id: SessionId) =>
  (await store.chatItems.newest(id, 100)).items.map((entry) => entry.item.text)

describe('chat.copy-runtime-items', () => {
  it('copies 50,000 event rows in bounded runs, below the gate rows, and a second copy changes nothing', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const big = await sessionRow(store, 'copy-big')
    const mixed = await sessionRow(store, 'copy-mixed')
    const quiet = await sessionRow(store, 'copy-quiet')

    // copy-big: 40,000 events. Every tenth changes the item before it; every 5,000th is a reset
    // that re-sends two stored keys with other text and brings one new key.
    const events: { subject: string; payload: Payload }[] = []
    let last = ''
    for (let i = 0; i < 40_000; i++) {
      if (i > 0 && i % 5_000 === 0) {
        events.push({
          subject: big,
          payload: {
            t: 'transcript-reset',
            items: [
              item('b-1', 'reset copy'),
              item(last, 'reset copy'),
              item(`r-${i}`, 'reset new'),
            ],
          },
        })
      } else if (i % 10 === 9) {
        events.push({ subject: big, payload: complete(item(last, `changed ${i}`)) })
      } else {
        last = `b-${i}`
        events.push({ subject: big, payload: complete(item(last, `text ${i}`)) })
      }
    }
    // copy-mixed: 3,000 older events (the keys m-0 .. m-2999), and 6,996 events of other kinds.
    for (let i = 0; i < 3_000; i++)
      events.push({ subject: mixed, payload: complete(item(`m-${i}`, `older ${i}`)) })
    for (let i = 0; i < 6_996; i++)
      events.push({ subject: quiet, payload: { t: 'state', change: { kind: 'activity' } } })
    // A session whose row is gone (purged): its events stay in the log.
    events.push({ subject: 'copy-gone', payload: complete(item('g-1', 'gone')) })
    await writeEvents(store, events)

    // The gate's era for copy-mixed: each item written to the log and to chat_items in one
    // commit. `m-0` is an older key that changed after the store began: the gate stored it new.
    const gate = async (entry: TranscriptItem) =>
      await storeSql(store).transaction(async () => {
        await store.events.appendEvent({
          ts: at(60_000),
          kind: RUNTIME_EVENT_LOG_KIND,
          subject: mixed,
          payload: { ...complete(entry), at: at(60_000), provenance: 'live' },
        })
        await store.chatItems.append(mixed, [entry])
      })
    for (const entry of [
      item('n-1', 'new 1'),
      item('m-0', 'changed in the store'),
      item('n-2', 'new 2'),
    ])
      await gate(entry)
    const total = (
      await storeSql(store).get<{ n: number | string }>(
        sql`SELECT count(*) AS n FROM podium_events WHERE workspace_id = ${store.workspaceId}`,
      )
    )?.n
    expect(Number(total)).toBe(50_000)

    const runs = await copyAll(store, 2_000)
    // Bounded: a run reads 2,000 events at most, so 50,000 take many runs.
    expect(runs).toBeGreaterThanOrEqual(20)

    // copy-big: first-occurrence order, last ordinary body, seqs up to 0, every rev distinct.
    const want = expected(events, big)
    const bigRows = await rowsOf(store, big)
    expect(bigRows.map((row) => row.item_key)).toEqual(want.order)
    expect(bigRows.at(-1)?.seq).toBeLessThanOrEqual(0)
    for (const row of bigRows) expect(JSON.parse(row.body)).toEqual(want.body.get(row.item_key))
    expect(new Set(bigRows.map((row) => row.rev)).size).toBe(bigRows.length)
    expect((await store.sessions.getSession(big))?.hasTranscript).toBe(true)

    // copy-mixed: the older items below the gate's rows, in event order; the gate's untouched.
    const mixedRows = await rowsOf(store, mixed)
    expect(mixedRows.map((row) => row.item_key)).toEqual([
      ...Array.from({ length: 2_999 }, (_, i) => `m-${i + 1}`),
      'n-1',
      'm-0',
      'n-2',
    ])
    expect(mixedRows.slice(0, 2_999).every((row) => row.seq <= 0)).toBe(true)
    expect(mixedRows.slice(-3).map((row) => [row.seq, row.rev])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ])
    expect(JSON.parse(mixedRows.at(-2)!.body)).toEqual(item('m-0', 'changed in the store'))
    // The older items took new revs, above the gate's.
    expect(Math.min(...mixedRows.slice(0, 2_999).map((row) => row.rev))).toBe(4)
    // The gate's next item still lands on top.
    await gate(item('n-3', 'after the copy'))
    expect((await rowsOf(store, mixed)).at(-1)).toMatchObject({ item_key: 'n-3', seq: 3_003 })

    // No rows for a session without items, nor for one whose row is gone.
    expect(await rowsOf(store, quiet)).toEqual([])
    expect(await rowsOf(store, asSessionId('copy-gone'))).toEqual([])

    // SAFE TO RUN TWICE: again when done, and again from the start; nothing changes.
    const before = [...(await rowsOf(store, big)), ...(await rowsOf(store, mixed))]
    expect(await copyAll(store, 2_000)).toBe(1)
    await storeSql(store).run(
      sql`DELETE FROM workspace_meta WHERE workspace_id = ${store.workspaceId} AND key = ${CHAT_COPY_PROGRESS_KEY}`,
    )
    await copyAll(store, 2_000)
    expect([...(await rowsOf(store, big)), ...(await rowsOf(store, mixed))]).toEqual(before)
  }, 900_000)

  it('plans the same batch again when the last one did not commit', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const id = await sessionRow(store, 'copy-replan')
    await writeEvents(
      store,
      Array.from({ length: 30 }, (_, i) => ({
        subject: id,
        payload: complete(item(`k-${i}`, `t ${i}`)),
      })),
    )
    const first = await planChatCopy(store, 10)
    const again = await planChatCopy(store, 10)
    expect(again).toEqual(first)
    expect(first.copies[0]?.items.map((older) => older.seq)).toEqual(
      Array.from({ length: 10 }, (_, i) => i - 29),
    )
    expect(first.next).toMatchObject({ session: id, slot: 10, total: 30 })
  })

  /**
   * AS THE BACKGROUND WORKER RUNS IT (POD-9189): the job's store has its change log attached, so
   * a write of a synced row outside a change-log commit is refused. The copy sets the session's
   * `has_transcript`, which the synced session record carries.
   */
  it('copies with the change log attached, and clients learn that the sessions have a transcript', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const ids: SessionId[] = []
    const events: { subject: string; payload: Payload }[] = []
    for (let s = 0; s < 3; s++) {
      const id = await sessionRow(store, `copy-live-${s}`)
      ids.push(id)
      for (let i = 0; i < 4; i++)
        events.push({ subject: id, payload: complete(item(`k-${s}-${i}`, `older ${i}`)) })
    }
    await writeEvents(store, events)
    const options = { now: Date.now, effectExecutors: { get: () => undefined } }
    const jobStores = testRecordWritingStores(store.database, options)
    const { ledger } = ledgerFor(await jobStores.store(store.workspaceId), options)
    const before = await ledger.cursor()
    const kinds = createJobKinds()
    const kind = defineChatCopyJob(kinds, 5)
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      workspaceStore: jobStores.workspaceStore,
    })
    const outcomes: unknown[] = []
    try {
      for (let run = 0; run < 10 && outcomes.at(-1) !== 'done'; run++) {
        await store.database.jobs.schedule({
          workspace: store.workspaceId,
          kind: kind.kind,
          key: '',
          lane: 'worker',
          dueAt: 0,
          payloadJson: null,
        })
        const result = await runner.runNow(kind.kind, store.workspaceId)
        if (result?.error !== undefined) throw new Error(result.error)
        outcomes.push(result?.outcome)
      }
    } finally {
      await runner.close(0)
    }
    expect(outcomes.at(-1)).toBe('done')
    for (const [s, id] of ids.entries()) {
      expect((await rowsOf(store, id)).map((row) => [row.item_key, row.seq])).toEqual(
        [0, 1, 2, 3].map((i) => [`k-${s}-${i}`, i - 3]),
      )
      expect((await store.sessions.getSession(id))?.hasTranscript).toBe(true)
    }
    const { changes } = await ledger.authority.committedAfter(before, 100)
    const told = changes.filter(
      (change) =>
        change.entity === 'session' &&
        (change.value as { transcriptAvailable?: boolean } | undefined)?.transcriptAvailable ===
          true,
    )
    // Each session once, however many runs its items took.
    expect(told.map((change) => change.entityId).sort()).toEqual([...ids].sort())
    await jobStores.close()
  })

  /**
   * STARTED LATE (POD-9189): the gate has stored items for days, in rows and, for a session quiet
   * for a week, in pack files. The event log still carries those items too. The copy adds only
   * what neither holds, below them.
   */
  it('started late, adds no item the gate stored, whether it is a row or packed', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const files = new MemoryBlobStorage()
    bindFileJobStorage(store.database, files, { runWriter: async (fn) => await fn() })
    const quiet = await sessionRow(store, 'copy-late-packed')
    const busy = await sessionRow(store, 'copy-late-rows')
    const older = (subject: string) =>
      ['o-1', 'o-2', 'both'].map((key) => ({
        subject,
        payload: complete(item(key, `older ${key}`)),
      }))
    await writeEvents(store, [...older(quiet), ...older(busy)])
    // The gate's own items: each in the event log and in `chat_items`, `both` changed since.
    const gate = async (id: SessionId, now: number) =>
      await storeSql(store).transaction(async () => {
        for (const entry of [item('both', 'the gate body'), item('g-1', 'gate 1')]) {
          await store.events.appendEvent({
            ts: at(60_000),
            kind: RUNTIME_EVENT_LOG_KIND,
            subject: id,
            payload: { ...complete(entry), at: at(60_000), provenance: 'live' },
          })
          await store.chatItems.append(id, [entry], { now })
        }
      })
    const now = Date.now()
    await gate(quiet, now - 8 * 24 * 60 * 60 * 1000)
    await gate(busy, now)
    const kinds = createJobKinds()
    defineChatPackJob(kinds)
    for (let run = 0; run < 2; run++) {
      await runJobNow(store.database, kinds, {
        kind: CHAT_PACK.kind,
        workspace: store.workspaceId,
        key: quiet,
      })
    }
    expect(await rowsOf(store, quiet)).toEqual([])
    expect(await store.chatPacks.ofSession(quiet)).toHaveLength(1)

    await copyAll(store, 100)
    for (const id of [quiet, busy]) {
      const { items } = await store.chatItems.newest(id, 100)
      expect(items.map((entry) => [entry.key, entry.item.text])).toEqual([
        ['o-1', 'older o-1'],
        ['o-2', 'older o-2'],
        ['both', 'the gate body'],
        ['g-1', 'gate 1'],
      ])
      // The gate's items stand where they stood; the copied ones lie below, with newer revs.
      expect(items.slice(2).map((entry) => [entry.seq, entry.rev])).toEqual([
        [1, 1],
        [2, 2],
      ])
      expect(items.slice(0, 2).every((entry) => entry.seq <= 0 && entry.rev > 2)).toBe(true)
    }
  })

  /**
   * ONE BAD PACK FILE (POD-9189): the copy passes its session by and finishes, with an error that
   * names both. The bad session lies between two good ones; nothing of it is stored twice.
   */
  it.each([
    'missing',
    'changed',
  ] as const)('passes by a session whose pack file is %s, and finishes the others', async (fault) => {
    const { store, files, ids } = await packedSessions()
    const [first, bad, last] = ids
    const pack = (await store.chatPacks.ofSession(bad))[0]!
    const blobs = files.forWorkspace(store.workspaceId as never)
    if (fault === 'missing') await blobs.delete(pack.fileKey as BlobKey)
    else await blobs.put(pack.fileKey as BlobKey, new TextEncoder().encode('another file'))

    const logs = captureLogs()
    try {
      // Two events to a run: the bad session is met in a run of its own and inside another's.
      await copyAll(store, 2)
      const errors = logs.at('error')
      expect(errors.length).toBeGreaterThan(0)
      expect(JSON.stringify(errors)).toContain(bad)
      expect(JSON.stringify(errors)).toContain(pack.fileKey)
    } finally {
      logs.restore()
    }
    for (const id of [first, last]) expect(await textsOf(store, id)).toEqual(COPIED)
    expect(await rowsOf(store, bad)).toEqual([])
    expect(await store.chatPacks.ofSession(bad)).toEqual([pack])
  })

  /** A STORAGE OUTAGE (POD-9189) is retried: it says nothing about the file. */
  it('tries a session again whose storage does not answer, and copies it once it does', async () => {
    const { store, files, ids } = await packedSessions()
    files.down.add((await store.chatPacks.ofSession(ids[1]))[0]!.fileKey)
    const copy = await copyAttempts(store)
    const logs = captureLogs()
    try {
      // The session before it is saved first.
      expect(await copy.run()).toEqual([1, 'again', undefined])
      expect(await textsOf(store, ids[0])).toEqual(COPIED)
      for (const attempt of [1, 2])
        expect(await copy.run()).toEqual([
          attempt,
          'failed',
          expect.stringContaining('could not be read'),
        ])
      files.down.clear()
      expect(await copy.run()).toEqual([3, 'done', undefined])
      expect(logs.at('error')).toEqual([])
    } finally {
      logs.restore()
      await copy.close()
    }
    for (const id of ids) expect(await textsOf(store, id)).toEqual(COPIED)
  })

  it('passes by at its last attempt only the one session whose storage never answered', async () => {
    const { store, files, ids } = await packedSessions()
    const [first, second, third] = ids
    for (const id of [first, second])
      files.down.add((await store.chatPacks.ofSession(id))[0]!.fileKey)
    const copy = await copyAttempts(store)
    const logs = captureLogs()
    try {
      for (let attempt = 1; attempt < copy.limit; attempt++)
        expect((await copy.run()).slice(0, 2)).toEqual([attempt, 'failed'])
      expect(logs.at('error')).toEqual([])
      expect(await copy.run()).toEqual([copy.limit, 'again', undefined])
      expect(JSON.stringify(logs.at('error'))).toContain(first)
      expect(JSON.stringify(logs.at('error'))).not.toContain(second)
      // The next session has attempts of its own.
      expect((await copy.run()).slice(0, 2)).toEqual([1, 'failed'])
      files.down.clear()
      expect(await copy.run()).toEqual([2, 'done', undefined])
    } finally {
      logs.restore()
      await copy.close()
    }
    expect(await rowsOf(store, first)).toEqual([])
    for (const id of [second, third]) expect(await textsOf(store, id)).toEqual(COPIED)
  })

  it('fails, and passes nothing by, in a process composed without its files', async () => {
    const { store, ids } = await packedSessions()
    bindFileJobStorage(store.database, undefined as never, { runWriter: async (fn) => await fn() })
    const copy = await copyAttempts(store)
    try {
      for (let attempt = 1; attempt <= copy.limit; attempt++)
        expect(await copy.run()).toEqual([
          attempt,
          attempt < copy.limit ? 'failed' : 'parked',
          expect.stringContaining('needs its files'),
        ])
    } finally {
      await copy.close()
    }
    expect(await store.chatItems.copyProgress()).toBeUndefined()
    for (const id of ids) expect(await rowsOf(store, id)).toEqual([])
  })

  /** AN INSTALL WHERE IT PARKED (POD-9189): the restart migration makes that row due again. */
  it('is restarted by its migration where it stopped at its retry limit, and only there', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const { jobs, queries } = store.database
    const migration = (testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS).find(
      (entry) => entry.name.endsWith('_chat-copy-restart'),
    )
    const start = migration?.sql.indexOf('INSERT INTO jobs') ?? -1
    expect(start).toBeGreaterThan(0)
    const migrate = async () => await queries.rootDb.run(sql.raw(migration?.sql.slice(start) ?? ''))
    const { kind } = CHAT_COPY_RUNTIME_ITEMS
    const row = async () => await jobs.get(store.workspaceId, kind, '')

    // Done, or a new install: no row, and none is made.
    await queries.rootDb.run(sql`DELETE FROM jobs WHERE kind = ${kind}`)
    await migrate()
    expect(await row()).toBeUndefined()

    // Waiting for its next try: left as it is.
    await jobs.schedule({
      workspace: store.workspaceId,
      kind,
      key: '',
      lane: 'worker',
      dueAt: 0,
      payloadJson: null,
    })
    await queries.rootDb.run(
      sql`UPDATE jobs SET attempt = 3, last_error = 'refused' WHERE kind = ${kind}`,
    )
    const waiting = await row()
    await migrate()
    expect(await row()).toEqual(waiting)

    // Parked, as the build before left it: due in two minutes, with fresh attempts.
    await queries.rootDb.run(
      sql`UPDATE jobs SET attempt = 8, parked_at = 1, due_at = NULL WHERE kind = ${kind}`,
    )
    const before = Date.now()
    await migrate()
    const after = Date.now()
    const restarted = await row()
    expect(restarted).toMatchObject({
      attempt: 0,
      parkedAt: null,
      lastError: null,
      holder: null,
      createdAt: waiting?.createdAt,
      revision: (waiting?.revision ?? 0) + 1,
    })
    expect(restarted?.dueAt).toBeGreaterThanOrEqual(before - 1_000 + 120_000)
    expect(restarted?.dueAt).toBeLessThanOrEqual(after + 1_000 + 120_000)
  })
})
