import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itemFingerprint } from '@podium/harness/driver/host'
import type { TranscriptItem } from '@podium/model'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildHistoryPacks, type HistoryPackPlan } from './history-packs'
import { item, sliceSource } from './test-source'

async function packRows(plan: HistoryPackPlan) {
  if (plan.kind !== 'packs') throw new Error(plan.kind)
  const rows: { seq: number; key: string; rev: number; id: string }[] = []
  for (const pack of plan.packs) {
    const bytes = new Uint8Array(await readFile(pack.path))
    expect(chatPackSha256(bytes)).toBe(pack.sha256)
    const decoded = await decodeChatPackWithHeader(bytes)
    expect(decoded.header).toEqual({ first: pack.firstSeq, last: pack.lastSeq, items: pack.items })
    for (const row of decoded.items)
      rows.push({
        seq: row.seq,
        key: row.key,
        rev: row.rev,
        id: row.item.id,
      })
  }
  return rows
}

describe('history packs', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'history-packs-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('3,000 old items before 200 stored ones (lowest seq 1) become -2,999..0, oldest first', async () => {
    const all = Array.from({ length: 3200 }, (_, n) => item(n))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-3000', seq: 1 },
      spoolDir: join(dir, 's'),
      maxItems: 700,
    })
    const rows = await packRows(plan)
    expect(rows).toHaveLength(3000)
    expect(rows[0]).toEqual({ seq: -2999, key: 'item-0', rev: 0, id: 'item-0' })
    expect(rows.at(-1)).toEqual({ seq: 0, key: 'item-2999', rev: 0, id: 'item-2999' })
    for (let at = 1; at < rows.length; at++)
      expect(rows[at]?.seq).toBe((rows[at - 1]?.seq ?? 0) + 1)
    if (plan.kind !== 'packs') throw new Error('packs')
    // Cut from the join down: the newest file is full, the oldest takes the rest.
    expect(plan.packs.map((p) => [p.firstSeq, p.lastSeq])).toEqual([
      [-2999, -2800],
      [-2799, -2100],
      [-2099, -1400],
      [-1399, -700],
      [-699, 0],
    ])
  })

  test('a lowest stored seq of -40 numbers the history from -41 down', async () => {
    const all = Array.from({ length: 50 }, (_, n) => item(n))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-45', seq: -40 },
      spoolDir: join(dir, 's'),
    })
    const rows = await packRows(plan)
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 45 }, (_, n) => -85 + n))
    expect(rows.at(-1)).toMatchObject({ seq: -41, key: 'item-44' })
  })

  test('a join key the source does not hold: cannot-join, nothing spooled', async () => {
    const spoolDir = join(dir, 's')
    const plan = await buildHistoryPacks({
      source: sliceSource(Array.from({ length: 600 }, (_, n) => item(n))),
      join: { key: 'not-there', seq: 1 },
      spoolDir,
    })
    expect(plan).toEqual({ kind: 'cannot-join', reason: 'not-found' })
    await expect(readdir(spoolDir)).rejects.toThrow()
  })

  test('nothing before the join, or an empty source: none', async () => {
    expect(
      await buildHistoryPacks({
        source: sliceSource([item(0), item(1)]),
        join: { key: 'item-0', seq: 1 },
        spoolDir: join(dir, 'a'),
      }),
    ).toEqual({ kind: 'none' })
    expect(
      await buildHistoryPacks({
        source: sliceSource([]),
        join: undefined,
        spoolDir: join(dir, 'b'),
      }),
    ).toEqual({ kind: 'none' })
  })

  test('no stored item: the whole source, ending at 0', async () => {
    const rows = await packRows(
      await buildHistoryPacks({
        source: sliceSource(Array.from({ length: 10 }, (_, n) => item(n))),
        join: undefined,
        spoolDir: join(dir, 's'),
      }),
    )
    expect(rows.map((r) => r.seq)).toEqual([-9, -8, -7, -6, -5, -4, -3, -2, -1, 0])
  })

  test('a key seen newer in the source is uploaded once, at its newest place before the join', async () => {
    // item-3 appears twice before the join; item-8 (stored) also appears before it.
    const all = [
      item(0),
      item(3, { cursor: 'c:3-old' }),
      item(8, { cursor: 'c:8-old' }),
      item(1),
      item(2),
      item(3),
      item(4),
      item(8),
      item(9),
    ]
    const rows = await packRows(
      await buildHistoryPacks({
        source: sliceSource(all),
        join: { key: 'item-4', seq: 5 },
        spoolDir: join(dir, 's'),
      }),
    )
    expect(rows.map((r) => [r.seq, r.key])).toEqual([
      [1, 'item-0'],
      [2, 'item-1'],
      [3, 'item-2'],
      [4, 'item-3'],
    ])
  })

  test('an item with no id is keyed by its cursor; an item with neither is left out', async () => {
    const all = [item(0, { id: '' }), item(1, { id: '', cursor: undefined }), item(2)]
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-2', seq: 1 },
      spoolDir: join(dir, 's'),
    })
    expect((await packRows(plan)).map((r) => r.key)).toEqual(['c:0'])
    if (plan.kind === 'packs') expect(plan.skipped).toBe(1)
  })

  test('the same source and join cut the same files, byte for byte', async () => {
    const all = Array.from({ length: 900 }, (_, n) => item(n))
    const cut = async (spool: string) => {
      const plan = await buildHistoryPacks({
        source: sliceSource(all),
        join: { key: 'item-850', seq: 1 },
        spoolDir: join(dir, spool),
        maxItems: 300,
      })
      if (plan.kind !== 'packs') throw new Error(plan.kind)
      return plan.packs.map((p) => [p.firstSeq, p.lastSeq, p.sha256])
    }
    expect(await cut('one')).toEqual(await cut('two'))
  })

  test('files close at the raw byte budget', async () => {
    const all = Array.from({ length: 40 }, (_, n) => item(n, { text: 'x'.repeat(1000) }))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: undefined,
      spoolDir: join(dir, 's'),
      rawBytes: 10_500,
    })
    if (plan.kind !== 'packs') throw new Error(plan.kind)
    expect(plan.packs.length).toBeGreaterThan(3)
    for (const pack of plan.packs) expect(pack.items).toBeLessThanOrEqual(10)
  })

  test('an item larger than a file can hold: unfit, nothing kept', async () => {
    const spoolDir = join(dir, 's')
    const plan = await buildHistoryPacks({
      source: sliceSource([
        item(0, { text: Array.from({ length: 400 }, () => crypto.randomUUID()).join('') }),
        item(1),
      ]),
      join: undefined,
      spoolDir,
      maxFileBytes: 1000,
    })
    expect(plan).toEqual({ kind: 'unfit', reason: 'item-too-large' })
    await expect(readdir(spoolDir)).rejects.toThrow()
  })

  describe('a codex-shaped source: no id on a message or a thought (POD-9099)', () => {
    const t0 = Date.UTC(2026, 11, 1, 10)
    const ts = (seconds: number) => new Date(t0 + seconds * 1000).toISOString()
    /** A rollout record: keyed by its cursor alone, ten seconds apart. */
    const rec = (n: number, extra: Partial<TranscriptItem> = {}): TranscriptItem =>
      item(n, { id: '', ts: ts(n * 10), ...extra })
    /** The join as the server sends it: the live item's id and seq, its fingerprint and time. */
    const joinOn = (stored: TranscriptItem, seq = 1) => ({
      key: `app-server-${stored.cursor}`,
      seq,
      fingerprint: itemFingerprint(stored),
      ...(stored.ts ? { ts: stored.ts } : {}),
    })

    test('the join found by its text and time uploads everything before that item', async () => {
      const all = Array.from({ length: 700 }, (_, n) => rec(n))
      // The live item was stamped a moment after the rollout's record.
      const stored = { ...rec(600), id: 'live', ts: ts(6002) }
      const source = sliceSource(all)
      const plan = await buildHistoryPacks({
        source,
        join: joinOn(stored, 5),
        spoolDir: join(dir, 's'),
      })
      const rows = await packRows(plan)
      expect(rows).toHaveLength(600)
      expect(rows[0]).toMatchObject({ seq: -595, key: 'c:0' })
      expect(rows.at(-1)).toMatchObject({ seq: 4, key: 'c:599' })
    })

    test('a tool found by its call id at the call record; its output record is not history', async () => {
      const all = [
        rec(0),
        rec(1),
        rec(2, { role: 'tool', text: 'ls', toolUseId: 'call-1' }),
        rec(3, { role: 'tool', text: '', toolUseId: 'call-1', toolResult: 'a b' }),
        rec(4),
      ]
      // The live tool item carried its output; it has no time to weigh, and needs none.
      const stored = {
        ...all[2]!,
        id: 'call-1',
        toolResult: 'a b',
        ts: undefined,
      } as TranscriptItem
      const rows = await packRows(
        await buildHistoryPacks({
          source: sliceSource(all),
          join: joinOn(stored),
          spoolDir: join(dir, 's'),
        }),
      )
      expect(rows.map((r) => [r.seq, r.key])).toEqual([
        [-1, 'c:0'],
        [0, 'c:1'],
      ])
    })

    test('the same text twice within a minute of the join: cannot-join, nothing spooled', async () => {
      const spoolDir = join(dir, 's')
      const all = Array.from({ length: 20 }, (_, n) =>
        rec(n, n === 10 || n === 12 ? { text: 'continue', role: 'user' } : {}),
      )
      const plan = await buildHistoryPacks({
        source: sliceSource(all),
        join: joinOn({ ...all[10]!, ts: ts(110) }),
        spoolDir,
      })
      expect(plan).toEqual({ kind: 'cannot-join', reason: 'ambiguous' })
      await expect(readdir(spoolDir)).rejects.toThrow()
    })

    test('a text join with no stored time: cannot-join', async () => {
      const all = Array.from({ length: 20 }, (_, n) => rec(n))
      const plan = await buildHistoryPacks({
        source: sliceSource(all),
        join: joinOn({ ...all[10]!, ts: undefined } as TranscriptItem),
        spoolDir: join(dir, 's'),
      })
      expect(plan).toEqual({ kind: 'cannot-join', reason: 'no-time' })
    })

    test('the text only further than a minute from the join time: cannot-join', async () => {
      const all = Array.from({ length: 20 }, (_, n) => rec(n))
      const plan = await buildHistoryPacks({
        source: sliceSource(all),
        join: joinOn({ ...all[10]!, ts: ts(100 + 61) }),
        spoolDir: join(dir, 's'),
      })
      expect(plan).toEqual({ kind: 'cannot-join', reason: 'not-found' })
    })

    test('the read by content stops once a page is older than the match window', async () => {
      const all = Array.from({ length: 3000 }, (_, n) => rec(n))
      const source = sliceSource(all)
      const plan = await buildHistoryPacks({
        source,
        join: joinOn({ ...all[2900]!, id: 'live' }),
        spoolDir: join(dir, 's'),
      })
      expect((await packRows(plan)).at(-1)).toMatchObject({ seq: 0, key: 'c:2899' })
      // First read: one page past the join; second read: the whole source.
      expect(source.reads).toBe(1 + Math.ceil(3000 / 256))
    })

    test('a family with ids joins by its key even when the same text sits nearer the time', async () => {
      const all = Array.from({ length: 12 }, (_, n) =>
        item(n, { ts: ts(n * 10), ...(n === 5 || n === 8 ? { text: 'same', role: 'user' } : {}) }),
      )
      // The stored item-5, stamped near item-8's record: the key still decides.
      const rows = await packRows(
        await buildHistoryPacks({
          source: sliceSource(all),
          join: {
            key: 'item-5',
            seq: 1,
            fingerprint: itemFingerprint(all[5]!),
            ts: ts(80),
          },
          spoolDir: join(dir, 's'),
        }),
      )
      expect(rows.map((r) => r.key)).toEqual(['item-0', 'item-1', 'item-2', 'item-3', 'item-4'])
    })
  })
})
