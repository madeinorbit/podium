/**
 * THE CONVERSATION ITEM STORE (POD-9053), on the run's engine: SQLite on the store lane,
 * Postgres on `server-store-pg`.
 *
 * An append places each item by its key: a new key takes the next rev as its rev and its seq; a
 * changed body keeps its seq and takes the next rev; the same body writes nothing; a key twice
 * in one batch is one item, at the place of the first with the body of the last. A reset is
 * insert-only. The append runs the same statements for any batch size, sets the session's
 * `has_transcript` with its first row, and the session's purge takes its rows.
 */

import {
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { expectConstantStatements } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
import { CHAT_ITEM_KEY_MAX_BYTES, type ChatItemPosition } from './chat-items'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function open(): Promise<SessionStore> {
  const store = await openTestStore(':memory:')
  stores.push(store)
  return store
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 17, 10, 0, second)).toISOString()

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
    machineId: asMachineId('chat-items-machine'),
  })
  return asSessionId(id)
}

const item = (key: string, text: string, extra: Partial<TranscriptItem> = {}): TranscriptItem => ({
  id: key,
  cursor: `native:${key}`,
  role: 'assistant',
  text,
  ts: at(1),
  ...extra,
})

/** One append in its own write transaction, as the gate's commit runs it. */
async function append(
  store: SessionStore,
  sessionId: SessionId,
  batch: readonly TranscriptItem[],
  insertOnly?: boolean,
): Promise<ChatItemPosition[]> {
  return await storeSql(store).transaction(
    async () => await store.chatItems.append(sessionId, batch, { insertOnly }),
  )
}

interface StoredRow {
  item_key: string
  seq: number
  rev: number
  role: string
  ts: string | null
  body: string
  body_bytes: number
}

async function rows(store: SessionStore, sessionId: SessionId): Promise<StoredRow[]> {
  const found = await storeSql(store).all<StoredRow>(
    sql`SELECT item_key, seq, rev, role, ts, CAST(body AS TEXT) AS body, body_bytes
        FROM chat_items WHERE session_id = ${sessionId} ORDER BY seq`,
  )
  return found.map((row) => ({
    ...row,
    seq: Number(row.seq),
    rev: Number(row.rev),
    body_bytes: Number(row.body_bytes),
    ts: row.ts === null ? null : new Date(row.ts).toISOString(),
  }))
}

async function hasTranscript(store: SessionStore, sessionId: SessionId): Promise<boolean> {
  const row = await storeSql(store).get<{ flag: unknown }>(
    sql`SELECT has_transcript AS flag FROM sessions WHERE id = ${sessionId}`,
  )
  return row?.flag === true || row?.flag === 1
}

const placed = (positions: readonly ChatItemPosition[]) =>
  positions.map((p) =>
    p.change === 'refused' ? [p.key, p.change] : [p.key, p.seq, p.rev, p.change],
  )

describe('appending conversation items', () => {
  it('places new, changed, unchanged and repeated keys (acceptance 1)', async () => {
    const store = await open()
    const s = await sessionRow(store, 'chat-place')
    expect(await hasTranscript(store, s)).toBe(false)
    expect(await store.chatItems.head(s)).toBe(0)

    const first = await append(store, s, [item('a', 'A'), item('b', 'B'), item('c', 'C')])
    expect(placed(first)).toEqual([
      ['a', 1, 1, 'new'],
      ['b', 2, 2, 'new'],
      ['c', 3, 3, 'new'],
    ])
    expect(await hasTranscript(store, s)).toBe(true)

    // d new, b changed, a unchanged, e new, d again (body of the last, place of the first),
    // c unchanged.
    const second = await append(store, s, [
      item('d', 'D first'),
      item('b', 'B with its result', { role: 'tool', toolResult: 'ok' }),
      item('a', 'A'),
      item('e', 'E'),
      item('d', 'D last'),
      item('c', 'C'),
    ])
    expect(placed(second)).toEqual([
      ['d', 4, 4, 'new'],
      ['b', 2, 5, 'changed'],
      ['a', 1, 1, 'same'],
      // The change in between took rev 5: e's seq is 6, so the seqs have a gap at 5.
      ['e', 6, 6, 'new'],
      ['d', 4, 4, 'new'],
      ['c', 3, 3, 'same'],
    ])
    expect(await store.chatItems.head(s)).toBe(6)
    const stored = await rows(store, s)
    expect(stored.map((row) => [row.item_key, row.seq, row.rev])).toEqual([
      ['a', 1, 1],
      ['b', 2, 5],
      ['c', 3, 3],
      ['d', 4, 4],
      ['e', 6, 6],
    ])
    const d = stored.find((row) => row.item_key === 'd')!
    expect(JSON.parse(d.body)).toMatchObject({ id: 'd', text: 'D last' })
    expect(d.body_bytes).toBe(Buffer.byteLength(d.body, 'utf8'))
    expect(d.ts).toBe(at(1))
    const b = stored.find((row) => row.item_key === 'b')!
    expect(b.role).toBe('tool')
    expect(JSON.parse(b.body)).toMatchObject({ text: 'B with its result', toolResult: 'ok' })

    // Everything the same: nothing written, the head stays.
    const third = await append(store, s, [item('e', 'E'), item('a', 'A')])
    expect(placed(third)).toEqual([
      ['e', 6, 6, 'same'],
      ['a', 1, 1, 'same'],
    ])
    expect(await store.chatItems.head(s)).toBe(6)
  })

  it('keys by id, else by cursor, and refuses an item without a key or with a long one', async () => {
    const store = await open()
    const s = await sessionRow(store, 'chat-keys')
    const long = 'k'.repeat(CHAT_ITEM_KEY_MAX_BYTES + 1)
    const positions = await append(store, s, [
      item('', 'by cursor', { cursor: 'native:by-cursor' }),
      item('', 'no key', { cursor: undefined }),
      item(long, 'too long'),
      item('é'.repeat(CHAT_ITEM_KEY_MAX_BYTES / 2), 'exactly the limit in UTF-8 bytes'),
      { ...item('x', 'harness time'), ts: 'yesterday' },
    ])
    expect(positions.map((p) => p.change)).toEqual(['new', 'refused', 'refused', 'new', 'new'])
    expect(positions[0]).toMatchObject({ key: 'native:by-cursor', seq: 1 })
    expect(positions[1]).toMatchObject({ change: 'refused', reason: 'no-key' })
    expect(positions[2]).toMatchObject({ change: 'refused', reason: 'key-too-long' })
    const stored = await rows(store, s)
    expect(stored.map((row) => row.item_key)).toEqual([
      'native:by-cursor',
      'é'.repeat(CHAT_ITEM_KEY_MAX_BYTES / 2),
      'x',
    ])
    // A time no engine reads as an instant is stored as none.
    expect(stored.at(-1)?.ts).toBeNull()
  })

  it('a reset of 2,000 items over 1,900 stored keys inserts 100 rows and changes none (acceptance 4)', async () => {
    const store = await open()
    const s = await sessionRow(store, 'chat-reset')
    const key = (n: number) => `item-${String(n).padStart(4, '0')}`
    for (let from = 0; from < 1_900; from += 500) {
      await append(
        store,
        s,
        Array.from({ length: Math.min(500, 1_900 - from) }, (_, n) =>
          item(key(from + n), `stored ${from + n}`),
        ),
      )
    }
    const before = await rows(store, s)
    expect(before).toHaveLength(1_900)
    // The reset carries every key, the stored ones with other bodies: none is touched.
    const reset = Array.from({ length: 2_000 }, (_, n) => item(key(n), `reset ${n}`))
    const positions = await append(store, s, reset, true)
    expect(positions.filter((p) => p.change === 'new')).toHaveLength(100)
    expect(positions.filter((p) => p.change === 'same')).toHaveLength(1_900)
    expect(positions.some((p) => p.change === 'changed')).toBe(false)
    const after = await rows(store, s)
    expect(after).toHaveLength(2_000)
    expect(after.slice(0, 1_900)).toEqual(before)
    expect(after.slice(1_900).map((row) => [row.seq, row.rev])).toEqual(
      Array.from({ length: 100 }, (_, n) => [1_901 + n, 1_901 + n]),
    )
  })

  it('runs the same statements for 1, 10 and 32 items (acceptance 2)', async () => {
    let n = 0
    const pin = (sizes: readonly [number, number]) => ({
      name: `append of ${sizes[0]} and ${sizes[1]} items`,
      sizes,
      setup: async (size: number) => {
        const store = await open()
        const s = await sessionRow(store, `chat-count-${n++}`)
        // A session that already holds items: a read, one upsert, no flag.
        await append(store, s, [item('seed', 'seed')])
        // Half new, half changed keys of a stored batch: both arms of the upsert.
        await append(
          store,
          s,
          Array.from({ length: size }, (_, i) => item(`k${i}`, 'old')),
        )
        return { store, s }
      },
      target: (f: { store: SessionStore }) => f.store,
      run: async (f: { store: SessionStore; s: SessionId }, size: number) =>
        await append(
          f.store,
          f.s,
          Array.from({ length: size }, (_, i) =>
            i % 2 === 0 ? item(`k${i}`, 'new body') : item(`fresh${i}`, 'fresh'),
          ),
        ),
      check: (result: unknown, _f: unknown, size: number) => {
        const positions = result as ChatItemPosition[]
        expect(positions).toHaveLength(size)
        expect(positions.every((p) => p.change === 'new' || p.change === 'changed')).toBe(true)
      },
    })
    // The read and the upsert (the transaction's own statements are not counted).
    await expectConstantStatements(pin([1, 10]), 2)
    await expectConstantStatements(pin([10, 32]), 2)
  })

  it("is deleted with its session and is not another session's", async () => {
    const store = await open()
    const s1 = await sessionRow(store, 'chat-purge-1')
    const s2 = await sessionRow(store, 'chat-purge-2')
    await append(store, s1, [item('a', 'one'), item('b', 'one')])
    await append(store, s2, [item('a', 'two')])
    expect(placed(await append(store, s2, [item('b', 'two')]))).toEqual([['b', 2, 2, 'new']])
    await store.sessions.purgeSession(fixtureWriteScope(), s1)
    expect(await rows(store, s1)).toEqual([])
    expect((await rows(store, s2)).map((row) => row.item_key)).toEqual(['a', 'b'])
    expect(await store.chatItems.head(s2)).toBe(2)
  })
})
